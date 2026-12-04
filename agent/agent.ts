// The AWS agent: the agent side of docs/protocol.md on this machine's real disk, every terminal a
// tmux session that outlives the agent. scripts/mock-agent.ts is where it comes from; the file,
// git and transfer methods are the mock's own, pointed at the home directory.

import { mkdirSync, realpathSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { encodeOutputFrame } from "../shared/frames.ts";
import type { NotifyEvent } from "../shared/notify.ts";
import {
  type AppInfo,
  CLOSE_REPLACED,
  type ErrorCode,
  type Folder,
  FOLDER_NAME_MAX,
  IDLE_TIMEOUT_MS,
  PING_INTERVAL_MS,
  PROTOCOL_VERSION,
  type Tab,
  TAB_TITLE_MAX,
  type TerminalTheme,
  type Window,
} from "../shared/protocol.ts";
import { createFsMethods, FsFailure } from "../scripts/mock-files.ts";
import { createGitMethods, GitFailure } from "../scripts/mock-git.ts";
import { createOperationMethods, LimitFailure } from "../scripts/mock-operations.ts";
import { createTransferMethods } from "../scripts/mock-transfers.ts";
import { isHakoSessionName, newId, sessionIdOf, sessionName } from "./ids.ts";
import { AgentStatuses, listenForHooks } from "./notify.ts";
import { directoryUnderHome, isUnder, machineWording, PathRefused } from "./paths.ts";
import { createPreviews, PreviewFailure } from "./previews.ts";
import { type AgentState, defaultFolderName, StateStore } from "./state.ts";
import { DEFAULT_COLS, DEFAULT_ROWS, TmuxTerminal } from "./terminal.ts";
import { type SessionInfo, Tmux } from "./tmux.ts";

export type AgentOptions = {
  relayUrl: string;
  agentKey: string;
  /** What `app.info` calls this machine; the host name when null. */
  name?: string | null;
  /** The directory everything is served from; the user's home directory by default. */
  home?: string;
  /** `~/.hako-agent` by default. */
  dataDir?: string;
  /** The tmux server's socket name (`tmux -L`); `hako` by default. */
  tmuxSocket?: string;
  /** Folders a first start begins with. */
  seeds?: string[];
  log?: (line: string) => void;
};

/** How often tmux is asked what runs where. */
const SYNC_MS = 1_500;
const WORKSPACE_CHANGED_MIN_INTERVAL_MS = 500;
/** A tab someone else put in the state file gets this long for its tmux session to appear. */
const TAB_GRACE_MS = 60_000;
const NOTIFY_KEPT_MS = 60_000;
const WINDOW_ID = "aws";
const SHELLS = new Set(["zsh", "bash", "sh", "fish", "dash", "-zsh", "-bash"]);

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PTY_HELPER = join(HERE, "..", "scripts", "pty-helper.py");
const TMUX_CONFIG = join(HERE, "tmux.conf");

const THEME: TerminalTheme = {
  terminal: {
    background: "#101116",
    foreground: "#D8D4CB",
    cursor: "#F6C984",
    selection: "#3A3226",
    ansi: [
      "#1B1E26",
      "#E0685A",
      "#8DBF9B",
      "#E8B45E",
      "#6C9BD1",
      "#B48EAD",
      "#6FB5B5",
      "#C9C5BB",
      "#565B69",
      "#F08A7D",
      "#A9D5B5",
      "#F6C984",
      "#8FB7E3",
      "#CBA6C6",
      "#8FCFCF",
      "#F2EEE6",
    ],
  },
  font_family: "Hack",
  font_size: 13,
};

class RpcFailure extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type Method = (params: Record<string, unknown>) => unknown;

/** The environment of the tmux server and of git: the agent's own, without its secrets. */
export function cleanEnvironment(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("HAKO_") || key === "TMUX" || key === "TMUX_PANE") delete clean[key];
  }
  for (const key of [
    "INVOCATION_ID",
    "JOURNAL_STREAM",
    "NOTIFY_SOCKET",
    "SYSTEMD_EXEC_PID",
    "MANAGERPID",
  ]) {
    delete clean[key];
  }
  clean.HOME ??= home;
  clean.LANG ??= "C.UTF-8";
  clean.SHELL = clean.SHELL ?? userInfo().shell ?? "/bin/sh";
  const local = join(homedir(), ".local", "bin");
  const path = (clean.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":");
  if (!path.includes(local)) clean.PATH = [local, ...path].join(":");
  return clean;
}

function newName(value: unknown, field: string, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string")
    throw new RpcFailure("bad_request", `${field} must be a string or null`);
  const trimmed = value.trim();
  if (trimmed === "" || [...trimmed].length > max) {
    throw new RpcFailure("bad_request", `${field} must be 1 to ${max} characters`);
  }
  return trimmed;
}

function dimension(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 2 || value > 1000) {
    throw new RpcFailure("bad_request", `${name} must be a whole number between 2 and 1000`);
  }
  return value;
}

/** The deepest folder holding `path`. */
function folderFor(state: AgentState, path: string | undefined): string | null {
  if (!path) return null;
  const holding = state.folders.filter((folder) => isUnder(folder.path, path));
  holding.sort((a, b) => b.path.length - a.path.length);
  return holding[0]?.id ?? null;
}

export async function startAgent(options: AgentOptions) {
  const log = options.log ?? ((line: string) => console.log(line));
  const HOME = realpathSync(options.home ?? homedir());
  const dataDir = options.dataDir ?? join(HOME, ".hako-agent");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // Zipped folders wait there to be downloaded, which the path guard allows only under home.
  if (!isUnder(HOME, realpathSync(dataDir))) {
    throw new Error(`the data directory ${dataDir} must be inside ${HOME}`);
  }
  const env = cleanEnvironment(process.env, HOME);
  const tmux = new Tmux(options.tmuxSocket ?? "hako", TMUX_CONFIG, env);
  if (await tmux.applyServerOptions()) log("applied the server options to the running tmux server");
  const clientEnv = { ...env, TERM: "xterm-256color", COLORTERM: "truecolor" };
  const sessionVariables = (id: string) => ({
    HAKO_SESSION_ID: id,
    HAKO_PREVIEWS: "1",
    HAKO_DATA_DIR: dataDir,
  });

  let connection: WebSocket | null = null;
  const connected = () => connection?.readyState === WebSocket.OPEN;
  const send = (frame: object) => {
    if (connected()) connection!.send(JSON.stringify(frame));
  };
  const sendEvent = (event: string, data: object) => send({ t: "evt", event, data });
  const sendBinary = (data: Uint8Array) => {
    if (connected()) connection!.send(data);
  };

  // State and sessions

  const store = new StateStore(join(dataDir, "state.json"), HOME);
  const seeds = options.seeds ?? [
    join(HOME, "projects", "brandvox-dev"),
    join(HOME, "projects", "brandvox-dev", "brandvox-app"),
    join(HOME, "projects", "hako"),
    join(HOME, "projects", "hako-remote"),
  ];
  const loaded = await store.load(seeds);
  if (loaded.broken) log(`the state file could not be read; it is kept as ${loaded.broken}`);
  if (loaded.seeded) log(`started a new state file with ${store.state.folders.length} folders`);

  const terminals = new Map<string, TmuxTerminal>();
  let sessions = new Map<string, SessionInfo>();
  let activeTabId: string | null = null;
  const creating = new Set<string>();

  const statuses = new AgentStatuses({
    describe: (sessionId) => {
      const tab = buildWindow().tabs.find((item) => item.id === sessionId);
      if (!tab) return null;
      const folder = store.state.folders.find((item) => item.id === tab.folder_id);
      return { tabId: tab.id, where: folder ? `${tab.title} in ${folder.name}` : tab.title };
    },
    sendNotify: (event) => sendNotify(event),
    workspaceChanged: () => workspaceChanged(),
  });

  /** Notifications made while the relay was away, newest per session, sent on reconnecting. */
  const held = new Map<string, { event: NotifyEvent; at: number }>();
  function sendNotify(event: NotifyEvent): void {
    if (connected()) sendEvent("notify", event);
    else if (event.session_id) held.set(event.session_id, { event, at: Date.now() });
    log(`notify: ${event.kind} for ${event.session_id}: ${event.title}`);
  }

  function automaticTitle(info: SessionInfo | undefined): string {
    if (!info) return "zsh";
    const title = info.title.trim();
    if (title !== "" && title !== hostname() && !title.startsWith(`${hostname()}:`)) return title;
    return info.command || "zsh";
  }

  function buildWindow(): Window {
    const folders: Folder[] = store.state.folders.map((folder) => ({
      id: folder.id,
      name: folder.name,
      directory: folder.path,
      color: folder.color ?? null,
      icon: folder.icon ?? null,
    }));
    const tabs: Tab[] = store.state.tabs
      .filter((tab) => sessions.has(tab.id))
      .map((tab) => {
        const info = sessions.get(tab.id);
        const automatic = automaticTitle(info);
        return {
          id: tab.id,
          title: tab.title ?? automatic,
          active: false,
          folder_id: tab.folder_id ?? null,
          panes: [
            {
              id: `pane-${tab.id}`,
              kind: "terminal",
              title: automatic,
              focused: true,
              session_id: tab.id,
              cwd: info?.cwd || null,
              agent: statuses.get(tab.id),
            },
          ],
        };
      });
    const active = tabs.find((tab) => tab.id === activeTabId) ?? tabs[tabs.length - 1];
    if (active) active.active = true;
    return { id: WINDOW_ID, active: true, folders, tabs };
  }
  const windows = () => [buildWindow()];

  let lastShown = "";
  let lastChangeSentAt = 0;
  let changeTimer: ReturnType<typeof setTimeout> | null = null;
  function workspaceChanged(): void {
    if (changeTimer) return;
    const wait = Math.max(0, lastChangeSentAt + WORKSPACE_CHANGED_MIN_INTERVAL_MS - Date.now());
    changeTimer = setTimeout(() => {
      changeTimer = null;
      lastChangeSentAt = Date.now();
      lastShown = JSON.stringify(windows());
      sendEvent("workspace.changed", {});
    }, wait);
  }

  const terminalHost = {
    tmux,
    ptyHelper: PTY_HELPER,
    clientEnv,
    sendOutput: (id: string, seq: number, bytes: Uint8Array) =>
      sendBinary(encodeOutputFrame(id, seq, bytes)),
    sendEvent,
    sessionGone: () => void sync(),
  };

  function terminalOf(id: string): TmuxTerminal {
    let terminal = terminals.get(id);
    if (!terminal) {
      terminal = new TmuxTerminal(id, terminalHost);
      terminals.set(id, terminal);
    }
    return terminal;
  }

  let syncing: Promise<void> | null = null;
  let syncAgain = false;
  /** Brings the state, the terminals and the workspace in line with what tmux runs. */
  function sync(): Promise<void> {
    if (syncing) {
      syncAgain = true;
      return syncing;
    }
    syncing = (async () => {
      do {
        syncAgain = false;
        await syncOnce();
      } while (syncAgain);
    })().finally(() => {
      syncing = null;
    });
    return syncing;
  }

  async function syncOnce(): Promise<void> {
    const listed = await tmux.listSessions();
    const live = new Map<string, SessionInfo>();
    for (const info of listed) {
      const id = sessionIdOf(info.name);
      if (id !== null) {
        live.set(id, info);
      } else if (isHakoSessionName(info.name)) {
        // A `hako-*` session started by hand: it gets a UUID of its own and becomes a tab.
        const adopted = newId();
        if (await tmux.renameSession(info.name, sessionName(adopted))) {
          await tmux.setEnvironment(sessionName(adopted), "HAKO_SESSION_ID", adopted);
          log(`adopted the tmux session ${info.name} as ${sessionName(adopted)}`);
          live.set(adopted, { ...info, name: sessionName(adopted) });
        }
      }
    }
    const now = Date.now();
    const known = new Set(store.state.tabs.map((tab) => tab.id));
    const unknown = [...live.keys()].filter((id) => !known.has(id) && !creating.has(id));
    const missing = store.state.tabs.filter((tab) => !live.has(tab.id) && !creating.has(tab.id));
    const late = missing.filter((tab) => now - tab.created_at < TAB_GRACE_MS);
    const dead = missing.filter((tab) => now - tab.created_at >= TAB_GRACE_MS);
    // A tab written into the state by someone else whose session is not there yet gets one.
    for (const tab of late) {
      const folder = store.state.folders.find((item) => item.id === tab.folder_id);
      creating.add(tab.id);
      try {
        await tmux.newSession(
          sessionName(tab.id),
          folder?.path ?? HOME,
          sessionVariables(tab.id),
          DEFAULT_COLS,
          DEFAULT_ROWS,
        );
        const info = (await tmux.listSessions()).find((item) => item.name === sessionName(tab.id));
        if (info) live.set(tab.id, info);
      } catch (error) {
        log(`could not start the session of tab ${tab.id}: ${(error as Error).message}`);
      } finally {
        creating.delete(tab.id);
      }
    }
    if (unknown.length > 0 || dead.length > 0) {
      await store.update((state) => {
        const gone = new Set(dead.map((tab) => tab.id));
        state.tabs = state.tabs.filter((tab) => !gone.has(tab.id));
        for (const id of unknown) {
          if (state.tabs.some((tab) => tab.id === id)) continue;
          const info = live.get(id)!;
          state.tabs.push({
            id,
            folder_id: folderFor(state, info.cwd),
            title: null,
            created_at: info.created * 1000,
          });
        }
      });
      for (const id of unknown) log(`adopted the tmux session ${sessionName(id)}`);
    }
    sessions = live;
    for (const [id, terminal] of terminals) {
      if (live.has(id)) continue;
      terminal.ended();
      terminals.delete(id);
      statuses.clear(id);
    }
    // Behind the reads that follow output, for a program that changes its modes without drawing.
    for (const [id, info] of live) terminalOf(id).noteProgram(info.program);
    // An agent that has quit leaves its shell behind, and its status goes with it.
    for (const [id, info] of live) {
      if (SHELLS.has(info.command) && statuses.get(id)?.status !== "working" && statuses.get(id)) {
        statuses.clear(id);
      }
    }
    if (JSON.stringify(windows()) !== lastShown) workspaceChanged();
  }

  // Methods

  async function createTab(directory: string, folderId: string | null): Promise<string> {
    const id = newId();
    creating.add(id);
    try {
      await tmux.newSession(
        sessionName(id),
        directory,
        sessionVariables(id),
        DEFAULT_COLS,
        DEFAULT_ROWS,
      );
      await store.update((state) => {
        const tab = { id, folder_id: folderId, title: null, created_at: Date.now() };
        const last =
          folderId === null ? -1 : state.tabs.findLastIndex((item) => item.folder_id === folderId);
        state.tabs.splice(last === -1 ? state.tabs.length : last + 1, 0, tab);
      });
    } finally {
      creating.delete(id);
    }
    activeTabId = id;
    await sync();
    return id;
  }

  async function closeTab(id: string): Promise<void> {
    await tmux.killSession(sessionName(id));
    await store.update((state) => {
      state.tabs = state.tabs.filter((tab) => tab.id !== id);
    });
    await sync();
  }

  function findTab(tabId: unknown) {
    const tab = store.state.tabs.find((item) => item.id === tabId && sessions.has(item.id));
    if (!tab) throw new RpcFailure("not_found", "No such tab");
    return tab;
  }

  function terminalFor(params: Record<string, unknown>): TmuxTerminal {
    const id = String(params.session_id ?? "");
    const terminal = sessions.has(id) ? terminals.get(id) : undefined;
    if (!terminal) throw new RpcFailure("not_found", "No such terminal session");
    return terminal;
  }

  const methods: Record<string, Method> = {
    "app.info": (): AppInfo => ({
      name: options.name ?? hostname(),
      version: process.env.HAKO_AGENT_VERSION ?? "aws-agent",
      hostname: hostname(),
      protocol: PROTOCOL_VERSION,
    }),

    "workspace.list": () => ({ windows: windows() }),

    "tab.create": async (params) => {
      let directory = HOME;
      let folderId: string | null = null;
      if (typeof params.folder_id === "string") {
        const folder = store.state.folders.find((item) => item.id === params.folder_id);
        if (!folder) throw new RpcFailure("not_found", "No such folder");
        folderId = folder.id;
        directory = folder.path;
      } else if (typeof params.directory === "string") {
        directory = directoryUnderHome(HOME, params.directory);
      }
      const id = await createTab(directory, folderId);
      return { tab_id: id, session_id: id };
    },

    "tab.activate": (params) => {
      activeTabId = findTab(params.tab_id).id;
      workspaceChanged();
      return {};
    },

    "tab.close": async (params) => {
      await closeTab(findTab(params.tab_id).id);
      return {};
    },

    "tab.rename": async (params) => {
      if (params.tab_id === "?" || typeof params.tab_id !== "string") {
        throw new RpcFailure("bad_request", "tab_id must be the id of a tab");
      }
      const title = newName(params.title ?? null, "title", TAB_TITLE_MAX);
      const id = findTab(params.tab_id).id;
      await store.update((state) => {
        const tab = state.tabs.find((item) => item.id === id);
        if (tab) tab.title = title;
      });
      workspaceChanged();
      return {};
    },

    "folder.create": async (params) => {
      const directory = params.directory;
      directoryUnderHome(HOME, directory);
      const path = directory as string;
      const id = await store.update((state) => {
        const existing = state.folders.find((folder) => folder.path === path);
        if (existing) return existing.id;
        const order = Math.max(-1, ...state.folders.map((folder) => folder.order)) + 1;
        const folder = {
          id: newId(),
          name: defaultFolderName(path, HOME),
          path,
          color: null,
          icon: null,
          order,
        };
        state.folders.push(folder);
        return folder.id;
      });
      workspaceChanged();
      return { folder_id: id };
    },

    "folder.rename": async (params) => {
      if (typeof params.folder_id !== "string") {
        throw new RpcFailure("bad_request", "folder_id must be the id of a folder");
      }
      const name = newName(params.name ?? null, "name", FOLDER_NAME_MAX);
      const found = store.state.folders.find((folder) => folder.id === params.folder_id);
      if (!found) throw new RpcFailure("not_found", "No such folder");
      await store.update((state) => {
        const folder = state.folders.find((item) => item.id === found.id);
        if (folder) folder.name = name ?? defaultFolderName(folder.path, HOME);
      });
      workspaceChanged();
      return {};
    },

    "term.subscribe": (params) => {
      const result = terminalFor(params).subscribe();
      if (result === null) throw new RpcFailure("not_found", "No such terminal session");
      return result;
    },

    "term.unsubscribe": (params) => {
      terminals.get(String(params.session_id ?? ""))?.stopStreaming();
      return {};
    },

    "term.resize": (params) =>
      terminalFor(params).resize(dimension(params.cols, "cols"), dimension(params.rows, "rows")),

    "term.release_size": (params) => {
      terminalFor(params).releaseSize();
      return {};
    },

    "theme.get": () => THEME,
  };

  const transfers = createTransferMethods(HOME, {
    uploadsRoot: join(dataDir, "uploads"),
    log,
  });
  const operations = createOperationMethods(HOME, {
    folderDirectories: () => store.state.folders.map((folder) => folder.path),
    trash: join(dataDir, "Trash"),
    archives: join(dataDir, "archives"),
  });
  const fsMethods: Record<string, Method> = {
    ...createFsMethods(HOME, windows),
    ...transfers.methods,
    ...operations.methods,
  };
  const gitMethods = createGitMethods(HOME, windows, {
    empty: false,
    networkDelayMs: 0,
    onChanged: (repo) => sendEvent("git.changed", { repo }),
    history: true,
    switchDelayMs: 0,
    merge: true,
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", LC_ALL: "C" },
  });

  const previews = createPreviews(
    {
      home: HOME,
      sendText: send,
      sendBinary,
      openTab: async (title, directory) => {
        const id = await createTab(directory, folderFor(store.state, directory));
        await store.update((state) => {
          const tab = state.tabs.find((item) => item.id === id);
          if (tab) tab.title = title.slice(0, TAB_TITLE_MAX);
        });
        workspaceChanged();
        return id;
      },
      tabExists: (id) => sessions.has(id),
      typeLine: async (id, line) => {
        await tmux.sendText(sessionName(id), line);
        await tmux.sendKey(sessionName(id), "Enter");
      },
      interrupt: (id) => tmux.sendKey(sessionName(id), "C-c"),
      closeTab,
    },
    dataDir,
  );

  // Frames

  function handleFrame(text: string): void {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    const params = (
      typeof frame.params === "object" && frame.params !== null ? frame.params : {}
    ) as Record<string, unknown>;
    if (frame.t === "ntf") {
      if (frame.method === "term.input" && typeof params.data === "string") {
        const id = String(params.session_id ?? "");
        if (sessions.has(id)) terminals.get(id)?.input(params.data);
      }
      return;
    }
    if (previews.handleStreamText(frame)) return;
    if (frame.t !== "req" || typeof frame.id !== "string" || typeof frame.method !== "string")
      return;
    const id = frame.id;
    const method =
      methods[frame.method] ??
      fsMethods[frame.method] ??
      gitMethods[frame.method] ??
      previews.methods[frame.method];
    if (!method) {
      send({
        t: "res",
        id,
        ok: false,
        error: { code: "not_supported", message: `This machine's agent has no ${frame.method}` },
      });
      return;
    }
    const fail = (error: unknown) => {
      const known =
        error instanceof RpcFailure ||
        error instanceof FsFailure ||
        error instanceof GitFailure ||
        error instanceof PreviewFailure ||
        error instanceof PathRefused;
      const message = machineWording(error instanceof Error ? error.message : "Failed", HOME);
      const limit = error instanceof LimitFailure ? { limit: error.limit } : {};
      send({
        t: "res",
        id,
        ok: false,
        error: { code: known ? error.code : "failed", message, ...limit },
      });
    };
    try {
      const result = method(params);
      // An answer that is ready goes in the same turn: a terminal's first output must not
      // overtake the answer to its `term.subscribe`.
      if (result instanceof Promise)
        result.then((value) => send({ t: "res", id, ok: true, result: value }), fail);
      else send({ t: "res", id, ok: true, result });
    } catch (error) {
      fail(error);
    }
  }

  // Connection

  let backoffMs = 1000;
  let stopping = false;
  let retry: ReturnType<typeof setTimeout> | null = null;

  function connect(): void {
    const ws = new WebSocket(options.relayUrl, {
      headers: { Authorization: `Bearer ${options.agentKey}` },
    });
    let lastSeen = Date.now();
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    const seen = () => {
      lastSeen = Date.now();
    };
    ws.on("open", () => {
      connection = ws;
      backoffMs = 1000;
      log(`connected to ${options.relayUrl}`);
      heartbeat = setInterval(() => {
        if (Date.now() - lastSeen > IDLE_TIMEOUT_MS) ws.terminate();
        else ws.ping();
      }, PING_INTERVAL_MS);
      for (const [sessionId, { event, at }] of held) {
        if (Date.now() - at <= NOTIFY_KEPT_MS) sendEvent("notify", event);
        held.delete(sessionId);
      }
    });
    ws.on("ping", seen);
    ws.on("pong", seen);
    ws.on("message", (data, isBinary) => {
      seen();
      if (!isBinary) handleFrame(data.toString());
      else previews.handleBinary(new Uint8Array(data as Buffer));
    });
    ws.on("unexpected-response", (_request, response) => {
      log(`the relay refused the connection: HTTP ${response.statusCode}`);
      ws.terminate();
    });
    ws.on("error", (error) => log(`connection error: ${error.message}`));
    ws.on("close", (code) => {
      if (heartbeat) clearInterval(heartbeat);
      if (connection === ws) connection = null;
      // Nobody is subscribed any more, which also gives every terminal its own size back.
      for (const terminal of terminals.values()) terminal.stopStreaming();
      previews.dropStreams();
      if (stopping) return;
      const wait = code === CLOSE_REPLACED ? 30_000 : backoffMs;
      log(`disconnected (code ${code}), retrying in ${wait / 1000}s`);
      retry = setTimeout(connect, wait);
      backoffMs = Math.min(backoffMs * 2, 30_000);
    });
  }

  const hookServer = listenForHooks(join(dataDir, "notify.sock"), (hook) => statuses.handle(hook));
  store.watch(() => void sync());
  await sync();
  const syncTimer = setInterval(() => void sync(), SYNC_MS);
  log(
    `serving ${HOME}; ${store.state.folders.length} folders, ${sessions.size} terminals from tmux`,
  );
  connect();

  return {
    home: HOME,
    dataDir,
    tmux,
    /** Lets go of everything; the tmux sessions, and the previews running in them, carry on. */
    async stop(): Promise<void> {
      stopping = true;
      if (retry) clearTimeout(retry);
      clearInterval(syncTimer);
      if (changeTimer) clearTimeout(changeTimer);
      for (const terminal of terminals.values()) terminal.abandon();
      transfers.dispose();
      previews.dispose();
      store.close();
      hookServer.close();
      await syncing;
      connection?.close(1000);
    },
  };
}
