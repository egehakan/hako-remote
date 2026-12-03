import { BROWSER_FRAME_TYPE, bidOf, readBrowserFrameBid } from "../shared/browser.ts";
import { readOutputFrameSessionId } from "../shared/frames.ts";
import { isPreviewId, isPort, type Preview } from "../shared/previews.ts";
import { StreamHub, type TunnelStream } from "./previews/streams.ts";
import {
  type AgentStatus,
  CLOSE_REPLACED,
  CLOSE_SESSION_ENDED,
  DEFAULT_MACHINE,
  type ErrorCode,
  type EventFrame,
  FEATURE_MACHINES,
  isMachineId,
  type MachineStatus,
  REQUEST_TIMEOUT_MAX_MS,
  REQUEST_TIMEOUT_MIN_MS,
  REQUEST_TIMEOUT_MS,
  type ResponseFrame,
} from "../shared/protocol.ts";

/** The part of a WebSocket the relay needs, so the routing can be tested without a network. */
export type RelaySocket = {
  send(data: string | Uint8Array): void;
  close(code: number, reason: string): void;
  /** Bytes queued and not yet written to the network. */
  bufferedAmount?: () => number;
};

/** What the relay knows about a preview the browser asked for. */
export type PreviewLookup =
  { state: "offline" } | { state: "unknown" } | { state: "found"; preview: Preview };

/** A machine the relay is configured to hold, so it is listed before its agent first connects. */
export type MachineConfig = { id: string; label: string };

export type RelayOptions = {
  requestTimeoutMs?: number;
  /** How long to wait for the agent's `app.info` before announcing it without a name. */
  infoTimeoutMs?: number;
  /**
   * Takes the data of every `notify` event in place of the fan-out to clients, so that whoever
   * decides which notifications go out also decides which ones clients see (`sendEvent`).
   */
  onNotify?: (data: unknown, machine: string) => void;
  log?: (message: string) => void;
  /** How long a byte stream may stay quiet before it is closed (WebSockets excepted). */
  streamIdleMs?: number;
  /** The machines to list in `agents.status`; the Mac alone when left out. */
  machines?: MachineConfig[];
};

type Client = {
  id: string;
  socket: RelaySocket;
  sessionHash: string;
  /** Rewritten ids of this client's requests that the agent has not answered yet. */
  pending: Set<string>;
  /** Terminal sessions this client receives output for, as `<machine>:<session id>`. */
  terminals: Set<string>;
  /** Browser sessions this client opened, which end when it leaves, as `<machine>:<bid>`. */
  browsers: Set<string>;
};

type Pending = {
  client: Client;
  machine: string;
  clientRequestId: string;
  timer: ReturnType<typeof setTimeout>;
  /** Set for `term.subscribe`: the session to start delivering once the agent says yes. */
  subscribeTo: string | null;
  /** True for `browser.open`: the session in the answer belongs to this client. */
  opensBrowser: boolean;
  /** True for `app.info`, whose answer the relay adds its features to. */
  isAppInfo: boolean;
};

type Agent = {
  socket: RelaySocket;
  info: Omit<AgentStatus, "online"> | null;
  announced: boolean;
  infoRequestId: string;
  infoTimer: ReturnType<typeof setTimeout>;
};

/** Everything the relay keeps for one machine, whose agent may come and go. */
type Machine = {
  id: string;
  label: string;
  agent: Agent | null;
  /** When the machine was last announced or dropped; null before its agent first connected. */
  since: number | null;
  subscribers: Map<string, Set<Client>>;
  /** The client each browser session belongs to, by bid: the one whose `browser.open` made it. */
  browserOwners: Map<number, Client>;
  /** Sessions the agent was already told to close because nobody owns them. */
  orphanBrowsers: Set<number>;
  /**
   * What came for a session nobody owns yet while a `browser.open` is unanswered: an agent may
   * send a session's first picture or state before its answer to `browser.open`.
   */
  heldForOpen: Map<number, (string | Uint8Array)[]>;
  /** Sessions the agent was already told to stop streaming because nobody is subscribed. */
  orphansReported: Set<string>;
  /** The relay's own requests to this agent that wait for an answer, by id. */
  ownRequests: Map<
    string,
    {
      resolve: (frame: Record<string, unknown> | null) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  /** The agent's previews, as `preview.list` last answered; null before it has. */
  previews: Map<string, Preview> | null;
  previewsLoadedAt: number;
  previewsLoading: Promise<void> | null;
  previewsTimer: ReturnType<typeof setTimeout> | null;
  /** The byte streams to this agent's previews. */
  streams: StreamHub;
};

const RELAY_PREFIX = "relay";
/** The most frames and events kept for one session while its `browser.open` is unanswered. */
const MAX_HELD_FOR_OPEN = 64;
/** How long the relay waits for the agent's answer to a request of its own (`preview.list`). */
const OWN_REQUEST_TIMEOUT_MS = 5_000;
/** A preview that is not in the list is asked about again at most this often. */
const PREVIEW_REFRESH_MIN_MS = 2_000;
const PREVIEWS_CHANGED_DELAY_MS = 100;
const MAX_REQUEST_ID_LENGTH = 128;
const INFO_TIMEOUT_MS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFrame(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function sessionIdOf(params: unknown): string | null {
  if (!isRecord(params)) return null;
  return typeof params.session_id === "string" && params.session_id.length > 0
    ? params.session_id
    : null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, 200) : undefined;
}

/** `<machine>:<key>`: machine ids have no colon, so the first one ends the machine. */
function machineKey(machine: string, key: string | number): string {
  return `${machine}:${key}`;
}

function splitMachineKey(value: string): [string, string] {
  const colon = value.indexOf(":");
  return [value.slice(0, colon), value.slice(colon + 1)];
}

/** How a machine is named in an error message: "The Mac", or its label. */
function nameOf(machine: Machine): string {
  return machine.id === DEFAULT_MACHINE ? "The Mac" : machine.label;
}

/**
 * How long one request waits for its answer: what the client asked for, kept within the limits, or
 * the default when it asked for nothing a relay can use.
 */
export function requestTimeout(asked: unknown, fallback: number): number {
  if (typeof asked !== "number" || !Number.isFinite(asked)) return fallback;
  return Math.min(Math.max(Math.floor(asked), REQUEST_TIMEOUT_MIN_MS), REQUEST_TIMEOUT_MAX_MS);
}

/** Rewrites a client's request id so ids from different connections cannot collide at the agent. */
export function rewriteRequestId(connectionId: string, clientRequestId: string): string {
  return `${connectionId}:${clientRequestId}`;
}

/** The label of a machine nobody configured one for. */
export function defaultLabel(id: string): string {
  return id === DEFAULT_MACHINE ? "Mac" : id;
}

/**
 * Passes frames between the agents, one per machine, and any number of clients. Apart from the
 * terminal subscription methods and the opening and closing of browser sessions, which it has to
 * track to route their output, it forwards method names and payloads without reading them. How
 * long it waits for an answer is the client's to say, request by request, never the method's.
 */
export class Relay {
  private readonly requestTimeoutMs: number;
  private readonly infoTimeoutMs: number;
  private readonly streamIdleMs: number | undefined;
  private readonly log: (message: string) => void;
  private readonly onNotify: ((data: unknown, machine: string) => void) | null;
  private readonly clients = new Map<string, Client>();
  private readonly pending = new Map<string, Pending>();
  private readonly machines = new Map<string, Machine>();
  /** Which machine each preview id was last listed by. */
  private readonly previewMachines = new Map<string, string>();
  private nextClientNumber = 1;
  private nextRelayRequestNumber = 1;

  constructor(options: RelayOptions = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.infoTimeoutMs = options.infoTimeoutMs ?? INFO_TIMEOUT_MS;
    this.streamIdleMs = options.streamIdleMs;
    this.log = options.log ?? (() => {});
    this.onNotify = options.onNotify ?? null;
    this.machine(DEFAULT_MACHINE);
    for (const { id, label } of options.machines ?? []) this.machine(id).label = label;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** The Mac's byte streams; each machine has its own. */
  get streams(): StreamHub {
    return this.machine(DEFAULT_MACHINE).streams;
  }

  /** The Mac's status, as the legacy `agent.status` describes it. */
  status(): AgentStatus {
    const agent = this.machine(DEFAULT_MACHINE).agent;
    if (!agent?.announced) return { online: false };
    return { online: true, ...agent.info };
  }

  /** Every machine, the Mac first and then in the order they were configured or connected. */
  machineStatuses(): MachineStatus[] {
    return [...this.machines.values()].map((machine) => {
      const agent = machine.agent;
      const online = agent?.announced === true;
      return {
        id: machine.id,
        label: machine.label,
        online,
        since: machine.since,
        ...(online ? agent.info : {}),
      };
    });
  }

  /** Stops every machine's byte streams. */
  dispose(): void {
    for (const machine of this.machines.values()) machine.streams.dispose();
  }

  // Agent side

  attachAgent(socket: RelaySocket, machineId: string = DEFAULT_MACHINE): void {
    const machine = this.machine(machineId);
    const previous = machine.agent;
    if (previous) {
      this.log(`agent of ${machine.id} replaced by a new connection`);
      this.dropAgent(machine, previous);
      previous.socket.close(CLOSE_REPLACED, "replaced");
    }
    const infoRequestId = this.nextRelayRequestId();
    const agent: Agent = {
      socket,
      info: null,
      announced: false,
      infoRequestId,
      infoTimer: setTimeout(() => this.announce(machine, agent), this.infoTimeoutMs),
    };
    agent.infoTimer.unref();
    machine.agent = agent;
    this.log(`agent of ${machine.id} connected`);
    this.sendTo(socket, { t: "req", id: infoRequestId, method: "app.info", params: {} });
  }

  detachAgent(socket: RelaySocket): void {
    const machine = this.machineOfSocket(socket);
    if (!machine?.agent) return;
    this.log(`agent of ${machine.id} disconnected`);
    this.dropAgent(machine, machine.agent);
  }

  handleAgentMessage(socket: RelaySocket, data: string | Uint8Array): void {
    const machine = this.machineOfSocket(socket);
    const agent = machine?.agent;
    if (!machine || !agent) return;
    if (typeof data !== "string") {
      if (machine.streams.handleBinary(data)) return;
      if (data[0] === BROWSER_FRAME_TYPE) this.routeBrowserFrame(machine, data);
      else this.routeOutput(machine, data);
      return;
    }
    const frame = parseFrame(data);
    if (!frame) return;
    if (machine.streams.handleText(frame)) return;
    switch (frame.t) {
      case "res":
        this.handleAgentResponse(machine, agent, frame);
        break;
      case "evt":
        this.handleAgentEvent(machine, frame);
        break;
      case "ping":
        this.sendTo(socket, { t: "pong" });
        break;
      default:
        break;
    }
  }

  // Client side

  addClient(socket: RelaySocket, sessionHash: string): string {
    const id = `c${(this.nextClientNumber++).toString(36)}`;
    this.clients.set(id, {
      id,
      socket,
      sessionHash,
      pending: new Set(),
      terminals: new Set(),
      browsers: new Set(),
    });
    this.sendTo(socket, this.machinesEvent());
    this.sendTo(socket, this.statusEvent());
    return id;
  }

  removeClient(id: string): void {
    const client = this.clients.get(id);
    if (!client) return;
    this.clients.delete(id);
    for (const rewritten of client.pending) {
      const pending = this.pending.get(rewritten);
      if (pending) clearTimeout(pending.timer);
      this.pending.delete(rewritten);
    }
    for (const key of client.terminals) {
      const [machineId, sessionId] = splitMachineKey(key);
      const machine = this.machines.get(machineId);
      if (machine && this.unsubscribe(machine, client, sessionId)) {
        this.tellAgentToStop(machine, sessionId);
      }
    }
    // A browser that nobody watches any more is closed with its tabs.
    for (const key of client.browsers) {
      const [machineId, bid] = splitMachineKey(key);
      const machine = this.machines.get(machineId);
      if (!machine) continue;
      machine.browserOwners.delete(Number(bid));
      this.closeBrowser(machine, Number(bid));
    }
    client.browsers.clear();
  }

  /** Sends an event of the relay's own to every client. */
  sendEvent(event: string, data: unknown): void {
    this.broadcast({ t: "evt", event, data });
  }

  /** Closes every client connection that belongs to one of the given sessions. */
  closeSessions(sessionHashes: Iterable<string>): void {
    const ended = new Set(sessionHashes);
    for (const client of [...this.clients.values()]) {
      if (!ended.has(client.sessionHash)) continue;
      this.removeClient(client.id);
      client.socket.close(CLOSE_SESSION_ENDED, "session ended");
    }
  }

  handleClientMessage(id: string, data: string | Uint8Array): void {
    const client = this.clients.get(id);
    // Clients never send binary frames; those come from the agent only.
    if (!client || typeof data !== "string") return;
    const frame = parseFrame(data);
    if (!frame) return;
    switch (frame.t) {
      case "req":
        this.handleClientRequest(client, frame);
        break;
      case "ntf": {
        const agent = this.knownMachine(frame.machine)?.agent;
        if (typeof frame.method === "string" && agent) {
          this.sendTo(agent.socket, { t: "ntf", method: frame.method, params: frame.params });
        }
        break;
      }
      case "ping":
        this.sendTo(client.socket, { t: "pong" });
        break;
      default:
        break;
    }
  }

  private handleClientRequest(client: Client, frame: Record<string, unknown>): void {
    const requestId = frame.id;
    if (typeof requestId !== "string" || requestId.length === 0) return;
    if (requestId.length > MAX_REQUEST_ID_LENGTH || typeof frame.method !== "string") {
      this.fail(
        client,
        requestId.slice(0, MAX_REQUEST_ID_LENGTH),
        "bad_request",
        "Malformed request",
      );
      return;
    }
    const rewritten = rewriteRequestId(client.id, requestId);
    if (this.pending.has(rewritten)) {
      this.fail(client, requestId, "bad_request", "A request with this id is still in flight");
      return;
    }
    const asked = frame.machine === undefined ? DEFAULT_MACHINE : frame.machine;
    const machine = this.knownMachine(asked);
    const agent = machine?.agent;
    if (!machine || !agent) {
      const label = machine ? nameOf(machine) : "That machine";
      this.fail(client, requestId, "agent_offline", `${label} is not connected`, {
        machine: isMachineId(asked) ? asked : String(asked).slice(0, 40),
      });
      return;
    }

    let subscribeTo: string | null = null;
    if (frame.method === "browser.close") {
      const bid = bidOf(frame.params);
      if (bid !== null && machine.browserOwners.get(bid) === client) {
        machine.browserOwners.delete(bid);
        client.browsers.delete(machineKey(machine.id, bid));
      }
    } else if (frame.method === "term.subscribe") {
      subscribeTo = sessionIdOf(frame.params);
      if (subscribeTo !== null) machine.orphansReported.delete(subscribeTo);
    } else if (frame.method === "term.unsubscribe") {
      const sessionId = sessionIdOf(frame.params);
      if (sessionId !== null && !this.unsubscribe(machine, client, sessionId)) {
        // Other clients still watch this session, so the agent keeps streaming.
        this.sendTo(client.socket, {
          t: "res",
          id: requestId,
          ok: true,
          result: {},
          machine: machine.id,
        });
        return;
      }
    }

    const timer = setTimeout(
      () => {
        this.pending.delete(rewritten);
        client.pending.delete(rewritten);
        this.fail(client, requestId, "timeout", `${nameOf(machine)} did not answer in time`);
      },
      requestTimeout(frame.timeout_ms, this.requestTimeoutMs),
    );
    timer.unref();
    this.pending.set(rewritten, {
      client,
      machine: machine.id,
      clientRequestId: requestId,
      timer,
      subscribeTo,
      opensBrowser: frame.method === "browser.open",
      isAppInfo: frame.method === "app.info",
    });
    client.pending.add(rewritten);
    this.sendTo(agent.socket, {
      t: "req",
      id: rewritten,
      method: frame.method,
      params: frame.params ?? {},
    });
  }

  private handleAgentResponse(
    machine: Machine,
    agent: Agent,
    frame: Record<string, unknown>,
  ): void {
    if (typeof frame.id !== "string") return;
    const own = machine.ownRequests.get(frame.id);
    if (own) {
      clearTimeout(own.timer);
      machine.ownRequests.delete(frame.id);
      own.resolve(frame);
      return;
    }
    if (frame.id === agent.infoRequestId) {
      if (frame.ok === true && isRecord(frame.result)) {
        agent.info = {
          name: optionalString(frame.result.name),
          version: optionalString(frame.result.version),
          hostname: optionalString(frame.result.hostname),
        };
      }
      this.announce(machine, agent);
      return;
    }
    const pending = this.pending.get(frame.id);
    // An agent answers only what was sent to it: an id another machine owns is not its to answer.
    if (!pending || pending.machine !== machine.id) return;
    clearTimeout(pending.timer);
    this.pending.delete(frame.id);
    pending.client.pending.delete(frame.id);

    if (pending.subscribeTo !== null && frame.ok === true) {
      this.subscribe(machine, pending.client, pending.subscribeTo);
    }
    if (pending.opensBrowser && frame.ok === true) {
      const bid = bidOf(frame.result);
      if (bid !== null && this.clients.has(pending.client.id)) {
        machine.browserOwners.set(bid, pending.client);
        pending.client.browsers.add(machineKey(machine.id, bid));
        machine.orphanBrowsers.delete(bid);
      }
    }
    const answer: Record<string, unknown> = {
      ...frame,
      id: pending.clientRequestId,
      machine: machine.id,
    };
    if (pending.isAppInfo && frame.ok === true && isRecord(frame.result)) {
      answer.result = { ...frame.result, features: [FEATURE_MACHINES] };
    }
    this.sendTo(pending.client.socket, answer);
    if (pending.opensBrowser) {
      this.releaseHeld(machine, frame.ok === true ? bidOf(frame.result) : null);
    }
  }

  private handleAgentEvent(machine: Machine, frame: Record<string, unknown>): void {
    if (typeof frame.event !== "string") return;
    if (frame.event === "previews.changed") this.previewsChanged(machine);
    if (frame.event === "notify" && this.onNotify) {
      try {
        this.onNotify(frame.data, machine.id);
      } catch (error) {
        this.log(`notify failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    const event: EventFrame = {
      t: "evt",
      event: frame.event,
      data: frame.data ?? {},
      machine: machine.id,
    };
    if (frame.event.startsWith("browser.")) {
      this.routeBrowserEvent(machine, frame.event, event);
      return;
    }
    const sessionId = frame.event.startsWith("term.") ? sessionIdOf(frame.data) : null;
    if (sessionId === null) {
      this.broadcast(event);
      return;
    }
    const watchers = machine.subscribers.get(sessionId);
    if (!watchers) return;
    const text = JSON.stringify(event);
    for (const client of watchers) this.sendRaw(client.socket, text);
    if (frame.event === "term.closed") {
      for (const client of watchers) client.terminals.delete(machineKey(machine.id, sessionId));
      machine.subscribers.delete(sessionId);
    }
  }

  private routeOutput(machine: Machine, frame: Uint8Array): void {
    const sessionId = readOutputFrameSessionId(frame);
    if (sessionId === null) return;
    const watchers = machine.subscribers.get(sessionId);
    if (watchers) {
      for (const client of watchers) this.sendRaw(client.socket, frame);
      return;
    }
    // A subscription can outlive its client (it left, or its request timed out, before the agent
    // answered). Stop the stream once instead of receiving output nobody reads.
    if (!machine.orphansReported.has(sessionId) && !this.hasPendingSubscribe(machine, sessionId)) {
      machine.orphansReported.add(sessionId);
      this.tellAgentToStop(machine, sessionId);
    }
  }

  /** A browser session's events go to the client that owns it, and to nobody else. */
  private routeBrowserEvent(machine: Machine, name: string, event: EventFrame): void {
    const bid = bidOf(event.data);
    if (bid === null) return;
    const owner = machine.browserOwners.get(bid);
    if (owner) this.sendTo(owner.socket, event);
    else this.hold(machine, bid, JSON.stringify(event));
    if (name === "browser.closed" && owner) {
      machine.browserOwners.delete(bid);
      owner.browsers.delete(machineKey(machine.id, bid));
    }
  }

  /**
   * A picture of a browser session goes to its owner only. One that nobody owns (its client left,
   * or gave up waiting for `browser.open`) closes the session, once.
   */
  private routeBrowserFrame(machine: Machine, frame: Uint8Array): void {
    const bid = readBrowserFrameBid(frame);
    if (bid === null) return;
    const owner = machine.browserOwners.get(bid);
    if (owner) {
      this.sendRaw(owner.socket, frame);
      return;
    }
    if (this.hold(machine, bid, frame)) return;
    if (!machine.orphanBrowsers.has(bid)) {
      machine.orphanBrowsers.add(bid);
      this.closeBrowser(machine, bid);
    }
  }

  private hasPendingBrowserOpen(machine: Machine): boolean {
    for (const pending of this.pending.values()) {
      if (pending.opensBrowser && pending.machine === machine.id) return true;
    }
    return false;
  }

  /** Keeps what came for an unowned session while a `browser.open` waits. False when none does. */
  private hold(machine: Machine, bid: number, data: string | Uint8Array): boolean {
    if (!this.hasPendingBrowserOpen(machine)) return false;
    const held = machine.heldForOpen.get(bid) ?? [];
    if (held.length < MAX_HELD_FOR_OPEN) held.push(data);
    machine.heldForOpen.set(bid, held);
    return true;
  }

  /**
   * After an answer to `browser.open` has gone to its client: what was held for the session it
   * opened follows it there. Held items of other sessions wait for their own answer while another
   * open is unanswered, and are dropped (closing their sessions) once none is.
   */
  private releaseHeld(machine: Machine, opened: number | null): void {
    if (opened !== null) {
      const owner = machine.browserOwners.get(opened);
      for (const data of machine.heldForOpen.get(opened) ?? []) {
        if (owner) this.sendRaw(owner.socket, data);
      }
      machine.heldForOpen.delete(opened);
    }
    if (this.hasPendingBrowserOpen(machine)) return;
    for (const bid of machine.heldForOpen.keys()) {
      if (!machine.browserOwners.has(bid) && !machine.orphanBrowsers.has(bid)) {
        machine.orphanBrowsers.add(bid);
        this.closeBrowser(machine, bid);
      }
    }
    machine.heldForOpen.clear();
  }

  /** Asks the agent to close a browser session; its answer is not waited for. */
  private closeBrowser(machine: Machine, bid: number): void {
    if (!machine.agent) return;
    this.sendTo(machine.agent.socket, {
      t: "req",
      id: this.nextRelayRequestId(),
      method: "browser.close",
      params: { bid },
    });
  }

  private hasPendingSubscribe(machine: Machine, sessionId: string): boolean {
    for (const pending of this.pending.values()) {
      if (pending.subscribeTo === sessionId && pending.machine === machine.id) return true;
    }
    return false;
  }

  private subscribe(machine: Machine, client: Client, sessionId: string): void {
    if (!this.clients.has(client.id)) return;
    let watchers = machine.subscribers.get(sessionId);
    if (!watchers) {
      watchers = new Set();
      machine.subscribers.set(sessionId, watchers);
    }
    watchers.add(client);
    client.terminals.add(machineKey(machine.id, sessionId));
  }

  /** Removes one subscription. Returns true when nobody watches the session afterwards. */
  private unsubscribe(machine: Machine, client: Client, sessionId: string): boolean {
    client.terminals.delete(machineKey(machine.id, sessionId));
    const watchers = machine.subscribers.get(sessionId);
    if (!watchers) return true;
    watchers.delete(client);
    if (watchers.size > 0) return false;
    machine.subscribers.delete(sessionId);
    return true;
  }

  private tellAgentToStop(machine: Machine, sessionId: string): void {
    if (!machine.agent) return;
    this.sendTo(machine.agent.socket, {
      t: "req",
      id: this.nextRelayRequestId(),
      method: "term.unsubscribe",
      params: { session_id: sessionId },
    });
  }

  private announce(machine: Machine, agent: Agent): void {
    clearTimeout(agent.infoTimer);
    if (machine.agent !== agent || agent.announced) return;
    agent.announced = true;
    machine.since = Date.now();
    this.broadcastStatus(machine);
    void this.loadPreviews(machine);
  }

  // Previews

  /**
   * What is known about a preview: whether its machine is there, and if so the preview as its list
   * says. A preview no list has is asked about once more, as it may be brand new.
   */
  async lookupPreview(id: string): Promise<PreviewLookup> {
    const known = this.findPreview(id);
    if (known) return { state: "found", preview: known };
    const online = [...this.machines.values()].filter((machine) => machine.agent !== null);
    if (online.length === 0) return { state: "offline" };
    await Promise.all(
      online
        .filter(
          (machine) =>
            machine.previews === null ||
            Date.now() - machine.previewsLoadedAt >= PREVIEW_REFRESH_MIN_MS,
        )
        .map((machine) => this.loadPreviews(machine)),
    );
    const found = this.findPreview(id);
    if (found) return { state: "found", preview: found };
    // Nobody lists it: offline when the machine its name points at is away.
    return this.guessPreviewMachine(id).agent ? { state: "unknown" } : { state: "offline" };
  }

  /** Opens a byte stream to one port of a preview, through the agent of its machine. */
  openStream(previewId: string, port: number): Promise<TunnelStream> {
    const listed = this.previewMachines.get(previewId);
    const machine =
      (listed === undefined ? undefined : this.machines.get(listed)) ??
      this.guessPreviewMachine(previewId);
    return machine.streams.open(previewId, port);
  }

  private findPreview(id: string): Preview | null {
    const listed = this.previewMachines.get(id);
    if (listed === undefined) return null;
    const machine = this.machines.get(listed);
    if (!machine?.agent) return null;
    return machine.previews?.get(id) ?? null;
  }

  /** The machine a preview id names by its prefix (`aws-…`), or else the Mac. */
  private guessPreviewMachine(id: string): Machine {
    for (const machine of this.machines.values()) {
      if (machine.id !== DEFAULT_MACHINE && id.startsWith(`${machine.id}-`)) return machine;
    }
    return this.machine(DEFAULT_MACHINE);
  }

  private previewsChanged(machine: Machine): void {
    if (machine.previewsTimer !== null) return;
    machine.previewsTimer = setTimeout(() => {
      machine.previewsTimer = null;
      void this.loadPreviews(machine, true);
    }, PREVIEWS_CHANGED_DELAY_MS);
    machine.previewsTimer.unref();
  }

  /** Asks one agent for its previews. An app without previews has none. */
  private loadPreviews(machine: Machine, force = false): Promise<void> {
    if (machine.previewsLoading && !force) return machine.previewsLoading;
    const loading = this.ownRequest(machine, "preview.list", {}).then((frame) => {
      if (frame === null) return;
      machine.previewsLoadedAt = Date.now();
      const list =
        frame.ok === true && isRecord(frame.result) && Array.isArray(frame.result.previews)
          ? frame.result.previews
          : [];
      const previews = new Map<string, Preview>();
      for (const item of list) {
        if (isRecord(item) && isPreviewId(item.id) && isPort(item.port)) {
          previews.set(item.id, item as unknown as Preview);
        }
      }
      this.forgetPreviewsOf(machine);
      machine.previews = previews;
      for (const id of previews.keys()) this.previewMachines.set(id, machine.id);
    });
    machine.previewsLoading = loading;
    void loading.finally(() => {
      if (machine.previewsLoading === loading) machine.previewsLoading = null;
    });
    return loading;
  }

  private forgetPreviewsOf(machine: Machine): void {
    for (const id of machine.previews?.keys() ?? []) {
      if (this.previewMachines.get(id) === machine.id) this.previewMachines.delete(id);
    }
    machine.previews = null;
  }

  /** A request of the relay's own. Resolves with the answer, or null without one. */
  private ownRequest(
    machine: Machine,
    method: string,
    params: object,
  ): Promise<Record<string, unknown> | null> {
    const agent = machine.agent;
    if (!agent) return Promise.resolve(null);
    const id = this.nextRelayRequestId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        machine.ownRequests.delete(id);
        resolve(null);
      }, OWN_REQUEST_TIMEOUT_MS);
      timer.unref();
      machine.ownRequests.set(id, { resolve, timer });
      this.sendTo(agent.socket, { t: "req", id, method, params });
    });
  }

  private dropAgent(machine: Machine, agent: Agent): void {
    clearTimeout(agent.infoTimer);
    const wasAnnounced = agent.announced;
    machine.agent = null;
    const gone = `${nameOf(machine)} disconnected`;
    machine.streams.dropAll(gone);
    for (const own of machine.ownRequests.values()) {
      clearTimeout(own.timer);
      own.resolve(null);
    }
    machine.ownRequests.clear();
    this.forgetPreviewsOf(machine);
    machine.previewsLoadedAt = 0;
    for (const [rewritten, pending] of this.pending) {
      if (pending.machine !== machine.id) continue;
      clearTimeout(pending.timer);
      pending.client.pending.delete(rewritten);
      this.pending.delete(rewritten);
      this.fail(pending.client, pending.clientRequestId, "agent_offline", gone, {
        machine: machine.id,
      });
    }
    const prefix = machineKey(machine.id, "");
    for (const client of this.clients.values()) {
      for (const key of [...client.terminals])
        if (key.startsWith(prefix)) client.terminals.delete(key);
      for (const key of [...client.browsers])
        if (key.startsWith(prefix)) client.browsers.delete(key);
    }
    machine.subscribers.clear();
    // The machine's browser sessions end with its connection.
    machine.browserOwners.clear();
    machine.orphanBrowsers.clear();
    machine.heldForOpen.clear();
    machine.orphansReported.clear();
    if (wasAnnounced) {
      machine.since = Date.now();
      this.broadcastStatus(machine);
    }
  }

  /** The machine of an id the relay knows of, or null; a missing id is the Mac. */
  private knownMachine(id: unknown): Machine | null {
    if (id === undefined) return this.machine(DEFAULT_MACHINE);
    return typeof id === "string" ? (this.machines.get(id) ?? null) : null;
  }

  private machineOfSocket(socket: RelaySocket): Machine | null {
    for (const machine of this.machines.values()) {
      if (machine.agent?.socket === socket) return machine;
    }
    return null;
  }

  /** The machine with this id, made on first use. */
  private machine(id: string): Machine {
    let machine = this.machines.get(id);
    if (!machine) {
      const made: Machine = {
        id,
        label: defaultLabel(id),
        agent: null,
        since: null,
        subscribers: new Map(),
        browserOwners: new Map(),
        orphanBrowsers: new Set(),
        heldForOpen: new Map(),
        orphansReported: new Set(),
        ownRequests: new Map(),
        previews: null,
        previewsLoadedAt: 0,
        previewsLoading: null,
        previewsTimer: null,
        streams: new StreamHub({
          transport: () => {
            const socket = made.agent?.socket;
            if (!socket) return null;
            return {
              send: (data) => socket.send(data),
              bufferedAmount: () => socket.bufferedAmount?.() ?? 0,
            };
          },
          idleMs: this.streamIdleMs,
          log: this.log,
        }),
      };
      machine = made;
      this.machines.set(id, machine);
    }
    return machine;
  }

  private broadcastStatus(machine: Machine): void {
    this.broadcast(this.machinesEvent());
    if (machine.id === DEFAULT_MACHINE) this.broadcast(this.statusEvent());
  }

  private statusEvent(): EventFrame {
    return { t: "evt", event: "agent.status", data: this.status() };
  }

  private machinesEvent(): EventFrame {
    return { t: "evt", event: "agents.status", data: { machines: this.machineStatuses() } };
  }

  private nextRelayRequestId(): string {
    return rewriteRequestId(RELAY_PREFIX, String(this.nextRelayRequestNumber++));
  }

  private fail(
    client: Client,
    requestId: string,
    code: ErrorCode,
    message: string,
    extra: { machine?: string } = {},
  ): void {
    const frame: ResponseFrame = {
      t: "res",
      id: requestId,
      ok: false,
      error: { code, message, ...extra },
    };
    this.sendTo(client.socket, frame);
  }

  private broadcast(frame: EventFrame): void {
    const text = JSON.stringify(frame);
    for (const client of this.clients.values()) this.sendRaw(client.socket, text);
  }

  private sendTo(socket: RelaySocket, frame: object): void {
    this.sendRaw(socket, JSON.stringify(frame));
  }

  private sendRaw(socket: RelaySocket, data: string | Uint8Array): void {
    try {
      socket.send(data);
    } catch (error) {
      this.log(`send failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
