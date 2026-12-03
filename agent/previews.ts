// Previews on the AWS machine: dev servers the owner's tools start through request files, as the
// preview skill asks Hako on the Mac (`$HAKO_DATA_DIR/previews/requests/*.json`, answered in
// `$HAKO_DATA_DIR/previews/state.json`). Each runs in a tab of its own, a tmux session like any
// other, and the phone opens it through byte streams. Protocol ids carry `aws-` in front, so the
// relay's addresses stay unique; the state file keeps the ids the requests named.

import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import {
  decodeStreamFrame,
  encodeStreamFrame,
  isPort,
  isStreamId,
  type Preview,
  type PreviewPort,
  previewPorts,
  ReceiveWindow,
  SendWindow,
  STREAM_CHUNK_BYTES,
} from "../shared/previews.ts";
import { previewProtocolId } from "./ids.ts";
import { isUnder } from "./paths.ts";

const TICK_MS = 500;
const READY_TIMEOUT_MS = 180_000;
const ATTACH_TIMEOUT_MS = 10_000;
const HEALTH_INTERVAL_MS = 5_000;
const HEALTH_GRACE_MS = 15_000;
const STOP_TIMEOUT_MS = 15_000;
/** A new shell is given this long before the command is typed into it. */
const SHELL_START_MS = 800;
const CHANGED_MIN_INTERVAL_MS = 500;
const MAX_REJECTED = 10;

export class PreviewFailure extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export type PreviewHost = {
  home: string;
  sendText(frame: object): void;
  sendBinary(data: Uint8Array): void;
  /** Opens a tab titled `title` with a shell in `directory`; resolves to its session id. */
  openTab(title: string, directory: string): Promise<string>;
  tabExists(sessionId: string): boolean;
  typeLine(sessionId: string, line: string): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  closeTab(sessionId: string): Promise<void>;
};

type Stored = Preview & { request_id: string; ready_path: string; env: Record<string, string> };

type Phase =
  | { name: "launching"; at: number }
  | { name: "starting"; deadline: number }
  | { name: "running"; lastAnswer: number }
  | { name: "stopping"; deadline: number; thenRestart: boolean }
  | { name: "idle"; revive: boolean };

type Entry = { stored: Stored; phase: Phase; checking: boolean; nextCheck: number };

type Rejected = { file: string; id: string | null; message: string; at: number };

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Whether an HTTP server answers on a port of this machine, with any status at all. */
export function answers(port: number, path: string): Promise<boolean> {
  const ask = (host: string) =>
    new Promise<boolean>((resolve) => {
      const request = http.get(
        { host, port, path, timeout: 1_000, headers: { "user-agent": "Hako" } },
        (response) => {
          response.resume();
          resolve(true);
        },
      );
      request.on("timeout", () => request.destroy());
      request.on("error", () => resolve(false));
    });
  return ask("127.0.0.1").then((ok) => ok || ask("::1"));
}

const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * The line typed into a preview's tab: into its directory, with its variables, then the command.
 * The spaces inside the parentheses matter: the preview skill's commands start with `(` themselves,
 * and `((` is an arithmetic expression to bash and zsh.
 */
export function commandLine(
  directory: string,
  command: string,
  env: Record<string, string>,
): string {
  const exports = Object.entries(env)
    .map(([key, value]) => `${key}=${quoted(value)}`)
    .join(" ");
  return `cd ${quoted(directory)} && ( ${exports ? `export ${exports}; ` : ""}${command} )`;
}

function gitRoot(directory: string): string | null {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: directory,
    encoding: "utf8",
    timeout: 3_000,
  });
  return result.status === 0 ? result.stdout.trim() || null : null;
}

function ports(main: number, label: unknown, others: unknown): PreviewPort[] {
  const list: PreviewPort[] = [
    { port: main, label: typeof label === "string" && label ? label : "web" },
  ];
  for (const other of Array.isArray(others) ? others : []) {
    const port = typeof other === "number" ? other : (other as { port?: unknown })?.port;
    const name =
      typeof other === "object" && other !== null ? (other as { label?: unknown }).label : null;
    if (!isPort(port)) throw new Error("A port must be between 1 and 65535");
    if (!list.some((item) => item.port === port)) {
      list.push({ port, label: typeof name === "string" && name ? name : String(port) });
    }
  }
  return list;
}

function urlPath(value: unknown): string {
  if (value === undefined || value === null) return "/";
  if (typeof value !== "string" || !value.startsWith("/") || /[\\\u0000-\u001f]/.test(value)) {
    throw new Error("url_path must be a path starting with /");
  }
  return value;
}

export function createPreviews(host: PreviewHost, dataDir: string) {
  const directory = join(dataDir, "previews");
  const requestsDir = join(directory, "requests");
  const stateFile = join(directory, "state.json");
  mkdirSync(requestsDir, { recursive: true, mode: 0o700 });
  const entries = new Map<string, Entry>();
  let rejected: Rejected[] = [];
  let changeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastChangeAt = 0;

  const writeState = () => {
    const state = {
      previews: [...entries.values()].map(({ stored }) => ({ ...stored, id: stored.request_id })),
      updated: Date.now(),
      rejected,
    };
    const temporary = join(directory, `.state.json.${process.pid}.tmp`);
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(temporary, stateFile);
  };

  const changed = () => {
    writeState();
    if (changeTimer) return;
    const wait = Math.max(0, lastChangeAt + CHANGED_MIN_INTERVAL_MS - Date.now());
    changeTimer = setTimeout(() => {
      changeTimer = null;
      lastChangeAt = Date.now();
      host.sendText({ t: "evt", event: "previews.changed", data: {} });
    }, wait);
  };

  const setStatus = (entry: Entry, status: Preview["status"], message: string | null) => {
    const preview = entry.stored;
    if (preview.status === status && preview.message === message) return;
    preview.status = status;
    preview.message = message;
    changed();
    if (status === "running") {
      host.sendText({
        t: "evt",
        event: "notify",
        data: {
          kind: "preview_ready",
          title: `Preview ready: ${preview.name}`.slice(0, 100),
          body: preview.directory.slice(0, 300),
          session_id: preview.session_id,
          tab_id: preview.tab_id,
          preview_id: preview.id,
        },
      });
    }
  };

  const reject = (file: string, id: string | null, message: string) => {
    rejected = [...rejected, { file, id, message, at: Date.now() }].slice(-MAX_REJECTED);
    console.log(`preview request ${file} rejected: ${message}`);
    writeState();
  };

  const launch = async (entry: Entry) => {
    const stored = entry.stored;
    if (stored.command === null) {
      entry.phase = { name: "starting", deadline: Date.now() + ATTACH_TIMEOUT_MS };
      setStatus(entry, "starting", null);
      return;
    }
    entry.phase = { name: "launching", at: Date.now() };
    stored.started = Date.now();
    setStatus(entry, "starting", null);
    let fresh = false;
    if (stored.session_id === null || !host.tabExists(stored.session_id)) {
      stored.session_id = await host.openTab(`Preview: ${stored.name}`, stored.directory);
      stored.tab_id = stored.session_id;
      fresh = true;
      changed();
    }
    if (fresh) await new Promise((resolve) => setTimeout(resolve, SHELL_START_MS));
    await host.typeLine(
      stored.session_id,
      commandLine(stored.directory, stored.command, stored.env),
    );
    entry.phase = { name: "starting", deadline: Date.now() + READY_TIMEOUT_MS };
  };

  const stop = async (entry: Entry, thenRestart: boolean) => {
    const stored = entry.stored;
    const active = entry.phase.name !== "idle";
    if (
      stored.command !== null &&
      stored.session_id !== null &&
      host.tabExists(stored.session_id) &&
      active
    ) {
      await host.interrupt(stored.session_id);
      entry.phase = { name: "stopping", deadline: Date.now() + STOP_TIMEOUT_MS, thenRestart };
    } else if (thenRestart) {
      await launch(entry);
    } else {
      entry.phase = { name: "idle", revive: false };
      setStatus(entry, "stopped", "Stopped from Hako");
    }
  };

  const start = async (file: string, request: Record<string, unknown>) => {
    const requestId = typeof request.id === "string" ? request.id : "";
    const id = previewProtocolId(requestId);
    if (id === null)
      throw new Error(`"${requestId}" cannot be a preview id (1 to 36 of a-z, 0-9 and -)`);
    const attach = request.action === "attach";
    const dir =
      typeof request.directory === "string" ? request.directory.replace(/(.)\/+$/, "$1") : "";
    if (!dir.startsWith("/") || !isUnder(host.home, dir)) {
      throw new Error(`The directory must be an absolute path under ${host.home}`);
    }
    try {
      if (!statSync(dir).isDirectory()) throw new Error();
    } catch {
      throw new Error(`${dir} is not a directory`);
    }
    if (!attach && (typeof request.command !== "string" || request.command.trim() === "")) {
      throw new Error("A start request needs a command");
    }
    if (!isPort(request.port)) throw new Error("The port must be between 1 and 65535");
    const env: Record<string, string> = {};
    if (!attach && typeof request.env === "object" && request.env !== null) {
      for (const [key, value] of Object.entries(request.env)) {
        if (!ENV_NAME.test(key) || typeof value !== "string")
          throw new Error(`Bad variable ${key}`);
        env[key] = value;
      }
    }
    const old = entries.get(id);
    const stored: Stored = {
      id,
      request_id: requestId,
      name:
        typeof request.name === "string" && request.name.trim() ? request.name.trim() : requestId,
      directory: dir,
      repo: typeof request.repo === "string" ? request.repo : gitRoot(dir),
      port: request.port,
      ports: ports(request.port, request.label, request.ports),
      command: attach ? null : String(request.command),
      tab_id: old?.stored.tab_id ?? null,
      session_id: old?.stored.session_id ?? null,
      status: "starting",
      message: null,
      started: Date.now(),
      url_path: urlPath(request.url_path),
      ready_path: attach ? "/" : urlPath(request.ready_path),
      env,
    };
    if (old && old.phase.name !== "idle" && old.stored.command !== null && old.stored.session_id) {
      await host.interrupt(old.stored.session_id);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    const entry: Entry = {
      stored,
      phase: { name: "idle", revive: false },
      checking: false,
      nextCheck: 0,
    };
    entries.set(id, entry);
    console.log(
      `preview ${id}: ${stored.command ?? "attached"} on port ${stored.port} (from ${file})`,
    );
    await launch(entry);
  };

  const handleRequest = async (file: string, request: Record<string, unknown>) => {
    const action = request.action;
    if (action === "start" || action === "attach") return start(file, request);
    const id = typeof request.id === "string" ? previewProtocolId(request.id) : null;
    const entry = id === null ? undefined : entries.get(id);
    if (!entry) throw new Error(`No preview called ${String(request.id)}`);
    if (action === "stop") return stop(entry, false);
    if (action === "restart") return stop(entry, true);
    if (action === "remove") return remove(entry);
    throw new Error(`Unknown action ${String(action)}`);
  };

  const remove = async (entry: Entry) => {
    const { stored } = entry;
    entries.delete(stored.id);
    if (stored.session_id !== null && host.tabExists(stored.session_id)) {
      if (stored.command !== null) await host.interrupt(stored.session_id);
      await host.closeTab(stored.session_id);
    }
    changed();
  };

  const takeRequests = async () => {
    let names: string[];
    try {
      names = readdirSync(requestsDir).filter(
        (name) => !name.startsWith(".") && name.endsWith(".json"),
      );
    } catch {
      return;
    }
    const files = names
      .map((name) => {
        try {
          return { name, at: statSync(join(requestsDir, name)).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((item) => item !== null)
      .sort((a, b) => a.at - b.at);
    for (const { name } of files) {
      const path = join(requestsDir, name);
      let request: Record<string, unknown> | null = null;
      try {
        request = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      } catch (error) {
        reject(name, null, `The request cannot be read: ${(error as Error).message}`);
      }
      rmSync(path, { force: true });
      if (request === null) continue;
      try {
        await handleRequest(name, request);
      } catch (error) {
        reject(name, typeof request.id === "string" ? request.id : null, (error as Error).message);
      }
    }
  };

  const check = async (entry: Entry, now: number) => {
    const { stored, phase } = entry;
    if (phase.name === "launching") return;
    if (phase.name === "idle" && !phase.revive) return;
    if (entry.checking || now < entry.nextCheck) return;
    entry.checking = true;
    const ok = await answers(stored.port, stored.ready_path);
    entry.checking = false;
    if (entries.get(stored.id) !== entry || entry.phase !== phase) return;
    const at = Date.now();
    switch (phase.name) {
      case "starting":
        entry.nextCheck = at + TICK_MS;
        if (ok) {
          entry.phase = { name: "running", lastAnswer: at };
          setStatus(entry, "running", null);
        } else if (at > phase.deadline) {
          entry.phase = { name: "idle", revive: true };
          setStatus(
            entry,
            "failed",
            stored.command === null
              ? "Nothing answered on that port"
              : "The server did not answer within 3 minutes",
          );
        }
        return;
      case "running":
        entry.nextCheck = at + HEALTH_INTERVAL_MS;
        if (ok) phase.lastAnswer = at;
        else if (at - phase.lastAnswer > HEALTH_GRACE_MS) {
          entry.phase = { name: "idle", revive: true };
          setStatus(entry, "stopped", "The server stopped answering");
        }
        return;
      case "stopping":
        entry.nextCheck = at + 1_000;
        if (!ok) {
          if (phase.thenRestart) await launch(entry);
          else {
            entry.phase = { name: "idle", revive: false };
            setStatus(entry, "stopped", "Stopped from Hako");
          }
        } else if (at > phase.deadline) {
          entry.phase = { name: "running", lastAnswer: at };
          setStatus(entry, "running", null);
        }
        return;
      case "idle":
        entry.nextCheck = at + HEALTH_INTERVAL_MS;
        if (ok) {
          entry.phase = { name: "running", lastAnswer: at };
          setStatus(entry, "running", null);
        }
        return;
    }
  };

  // Previews kept from the last run; their tabs live on in tmux, so they may well still answer.
  try {
    const kept = JSON.parse(readFileSync(stateFile, "utf8")) as {
      previews?: Stored[];
      rejected?: Rejected[];
    };
    rejected = Array.isArray(kept.rejected) ? kept.rejected.slice(-MAX_REJECTED) : [];
    for (const stored of kept.previews ?? []) {
      const id = previewProtocolId(String(stored.request_id ?? stored.id));
      if (id === null || !isPort(stored.port)) continue;
      const restored: Stored = {
        ...stored,
        id,
        request_id: stored.request_id ?? String(stored.id),
      };
      const revive = restored.status !== "stopped" || restored.message !== "Stopped from Hako";
      entries.set(id, {
        stored: restored,
        phase: { name: "idle", revive },
        checking: false,
        nextCheck: 0,
      });
    }
  } catch {
    // No previews yet.
  }

  let busy = false;
  const ticker = setInterval(() => {
    if (busy) return;
    busy = true;
    void takeRequests()
      .catch((error: unknown) => console.error(`preview requests: ${(error as Error).message}`))
      .finally(() => {
        busy = false;
      });
    const now = Date.now();
    for (const entry of entries.values()) {
      // A tab closed under a preview ends what ran in it.
      const { stored } = entry;
      if (
        stored.session_id !== null &&
        stored.command !== null &&
        !host.tabExists(stored.session_id)
      ) {
        stored.session_id = null;
        stored.tab_id = null;
        changed();
      }
      void check(entry, now);
    }
  }, TICK_MS);
  ticker.unref();

  const find = (params: Record<string, unknown>): Entry => {
    const found = typeof params.id === "string" ? entries.get(params.id) : undefined;
    if (!found) throw new PreviewFailure("not_found", "No such preview");
    return found;
  };

  const methods: Record<string, (params: Record<string, unknown>) => unknown> = {
    "preview.list": () => ({
      previews: [...entries.values()]
        .map(({ stored }) => {
          const { request_id: _request, ready_path: _ready, env: _env, ...preview } = stored;
          return preview as Preview;
        })
        .toSorted((a, b) => b.started - a.started),
    }),
    "preview.stop": async (params) => {
      void stop(find(params), false);
      return {};
    },
    "preview.restart": async (params) => {
      await stop(find(params), true);
      return {};
    },
    "preview.remove": async (params) => {
      await remove(find(params));
      return {};
    },
  };

  // Byte streams, as the mock agent carries them (scripts/mock-previews.ts).

  type Stream = {
    sid: number;
    socket: net.Socket | null;
    window: SendWindow;
    received: ReceiveWindow;
    queued: Buffer[];
    sentClose: boolean;
    receivedClose: boolean;
    ended: boolean;
    closed: boolean;
  };
  const streams = new Map<number, Stream>();

  const send = (stream: Stream) => {
    while (stream.queued.length > 0 && stream.window.room > 0) {
      const head = stream.queued[0];
      const size = Math.min(head.length, stream.window.room, STREAM_CHUNK_BYTES);
      host.sendBinary(encodeStreamFrame(stream.sid, head.subarray(0, size)));
      stream.window.sent(size);
      if (size === head.length) stream.queued.shift();
      else stream.queued[0] = head.subarray(size);
    }
    if (stream.queued.length === 0) {
      stream.socket?.resume();
      if ((stream.ended || stream.closed) && !stream.sentClose) {
        stream.sentClose = true;
        host.sendText({ t: "sclose", sid: stream.sid });
        if (stream.receivedClose) forget(stream);
      }
      if (stream.closed && streams.get(stream.sid) === stream) {
        if (stream.receivedClose) forget(stream);
        else fail(stream, "failed", "The dev server closed the connection");
      }
    } else {
      stream.socket?.pause();
    }
  };

  const forget = (stream: Stream) => {
    streams.delete(stream.sid);
    stream.socket?.destroy();
  };

  const fail = (stream: Stream, code: string, message: string) => {
    if (streams.get(stream.sid) !== stream) return;
    host.sendText({ t: "sclose", sid: stream.sid, error: { code, message } });
    forget(stream);
  };

  const connect = (stream: Stream, port: number, hosts: string[]) => {
    const socket = net.connect({ port, host: hosts[0], allowHalfOpen: true });
    socket.once("connect", () => {
      if (streams.get(stream.sid) !== stream) {
        socket.destroy();
        return;
      }
      stream.socket = socket;
      host.sendText({ t: "sopened", sid: stream.sid });
      socket.on("data", (chunk: Buffer) => {
        stream.queued.push(chunk);
        send(stream);
      });
      socket.on("end", () => {
        stream.ended = true;
        send(stream);
      });
      socket.on("close", () => {
        if (streams.get(stream.sid) !== stream) return;
        stream.closed = true;
        send(stream);
      });
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (stream.socket === null && hosts.length > 1 && error.code === "ECONNREFUSED") {
        connect(stream, port, hosts.slice(1));
        return;
      }
      fail(stream, "failed", error.message);
    });
  };

  const handleStreamText = (frame: Record<string, unknown>): boolean => {
    if (frame.t !== "sopen" && frame.t !== "sclose" && frame.t !== "sack") return false;
    if (!isStreamId(frame.sid)) return true;
    const sid = frame.sid;
    if (frame.t === "sopen") {
      const entry = typeof frame.preview === "string" ? entries.get(frame.preview) : undefined;
      const port = typeof frame.port === "number" ? frame.port : entry?.stored.port;
      const usable =
        entry !== undefined &&
        (entry.stored.status === "running" || entry.stored.status === "starting") &&
        port !== undefined &&
        previewPorts(entry.stored).includes(port);
      if (!usable) {
        host.sendText({
          t: "sclose",
          sid,
          error: { code: "not_found", message: "No such preview, or it is stopped" },
        });
        return true;
      }
      const stream: Stream = {
        sid,
        socket: null,
        window: new SendWindow(),
        received: new ReceiveWindow(),
        queued: [],
        sentClose: false,
        receivedClose: false,
        ended: false,
        closed: false,
      };
      streams.set(sid, stream);
      connect(stream, port, ["127.0.0.1", "::1"]);
      return true;
    }
    const stream = streams.get(sid);
    if (!stream) return true;
    if (frame.t === "sack") {
      if (!stream.window.acked(Number(frame.bytes)))
        fail(stream, "failed", "Acknowledged more than was sent");
      else send(stream);
      return true;
    }
    if (frame.error) {
      forget(stream);
      return true;
    }
    stream.receivedClose = true;
    stream.socket?.end();
    if (stream.sentClose) forget(stream);
    return true;
  };

  const handleBinary = (bytes: Uint8Array): void => {
    const frame = decodeStreamFrame(bytes);
    if (!frame) return;
    const stream = streams.get(frame.sid);
    if (!stream || !stream.socket || stream.receivedClose) return;
    if (!stream.received.received(frame.payload.length)) {
      fail(stream, "failed", "Sent more than the window allows");
      return;
    }
    const size = frame.payload.length;
    const socket = stream.socket;
    socket.write(frame.payload, () => {
      const ack = stream.received.passedOn(size, socket.writableLength === 0);
      if (ack > 0 && streams.get(stream.sid) === stream)
        host.sendText({ t: "sack", sid: stream.sid, bytes: ack });
    });
  };

  return {
    methods,
    handleStreamText,
    handleBinary,
    requestsDir,
    dropStreams(): void {
      for (const stream of [...streams.values()]) forget(stream);
    },
    /** The dev servers keep running in their tmux tabs; only this agent's side ends. */
    dispose(): void {
      clearInterval(ticker);
      for (const stream of [...streams.values()]) forget(stream);
    },
  };
}
