// The state file `~/.hako-agent/state.json`: the one record of this machine's folders and tabs.
// The agent and, over ssh, the Mac's Hako both read and write it, always whole and atomically
// (a temporary file renamed over it), and the agent follows changes made by others.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  type FSWatcher,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { FOLDER_NAME_MAX, TAB_TITLE_MAX } from "../shared/protocol.ts";
import { isUuid, newId } from "./ids.ts";
import { isUnder } from "./paths.ts";

export const STATE_VERSION = 1;

export type StateFolder = {
  id: string;
  name: string;
  path: string;
  color?: string | null;
  icon?: string | null;
  order: number;
};

export type StateTab = {
  /** The terminal's session id too: its tmux session is `hako-<id>`. */
  id: string;
  folder_id?: string | null;
  title?: string | null;
  /** Milliseconds since the Unix epoch. */
  created_at: number;
};

export type AgentState = { version: number; folders: StateFolder[]; tabs: StateTab[] };

export function emptyState(): AgentState {
  return { version: STATE_VERSION, folders: [], tabs: [] };
}

const COLOR = /^#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?$/;

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : [...trimmed].slice(0, max).join("");
}

/**
 * A state as read from the file, keeping what is usable: entries with a malformed id or path are
 * dropped, ids appear once, folders outside `home` are dropped, and a tab whose folder is gone
 * leaves its folder. Folders come back sorted by `order`.
 */
export function normalizeState(raw: unknown, home: string): AgentState {
  const state = emptyState();
  if (typeof raw !== "object" || raw === null) return state;
  const record = raw as Record<string, unknown>;
  const seen = new Set<string>();
  const folders = Array.isArray(record.folders) ? record.folders : [];
  folders.forEach((item: unknown, index) => {
    if (typeof item !== "object" || item === null) return;
    const folder = item as Record<string, unknown>;
    const path = typeof folder.path === "string" ? folder.path.replace(/(.)\/+$/, "$1") : "";
    if (!isUuid(folder.id) || seen.has(folder.id) || !path.startsWith("/")) return;
    if (!isUnder(home, path)) return;
    seen.add(folder.id);
    state.folders.push({
      id: folder.id,
      name: text(folder.name, FOLDER_NAME_MAX) ?? defaultFolderName(path, home),
      path,
      color: typeof folder.color === "string" && COLOR.test(folder.color) ? folder.color : null,
      icon: typeof folder.icon === "string" && folder.icon !== "" ? folder.icon : null,
      order:
        typeof folder.order === "number" && Number.isFinite(folder.order) ? folder.order : index,
    });
  });
  state.folders.sort((a, b) => a.order - b.order);
  const folderIds = new Set(state.folders.map((folder) => folder.id));
  const tabs = Array.isArray(record.tabs) ? record.tabs : [];
  for (const item of tabs) {
    if (typeof item !== "object" || item === null) continue;
    const tab = item as Record<string, unknown>;
    if (!isUuid(tab.id) || seen.has(tab.id)) continue;
    seen.add(tab.id);
    state.tabs.push({
      id: tab.id,
      folder_id:
        typeof tab.folder_id === "string" && folderIds.has(tab.folder_id) ? tab.folder_id : null,
      title: text(tab.title, TAB_TITLE_MAX),
      created_at:
        typeof tab.created_at === "number" && Number.isFinite(tab.created_at) ? tab.created_at : 0,
    });
  }
  return state;
}

export function defaultFolderName(path: string, home: string): string {
  return path === home ? "Home" : basename(path) || "/";
}

/** The folders a first start begins with: those of these directories that exist. */
export function seedState(home: string, candidates: string[]): AgentState {
  const state = emptyState();
  for (const path of candidates) {
    try {
      if (!statSync(path).isDirectory()) continue;
    } catch {
      continue;
    }
    state.folders.push({
      id: newId(),
      name: defaultFolderName(path, home),
      path,
      color: null,
      icon: null,
      order: state.folders.length,
    });
  }
  return state;
}

export function serializeState(state: AgentState): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

/** Writes the whole file through a temporary sibling renamed over it. */
export function writeStateFile(file: string, state: AgentState): string {
  const text = serializeState(state);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = join(
    dirname(file),
    `.${basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    const fd = openSync(temporary, "w", 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return text;
}

/** The file read and normalised; null when there is none, and an error when it cannot be used. */
export function readStateFile(file: string, home: string): AgentState | null {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  return normalizeState(JSON.parse(text), home);
}

const POLL_MS = 2_000;
const SETTLE_MS = 50;
const LOCK_WAIT_SECONDS = 10;

let warnedNoFlock = false;

/**
 * Runs `work` while holding an exclusive `flock` on `lockFile`, the same lock the shell's
 * `flock` command takes (util-linux), so a writer on the other side of ssh waits for it and the
 * other way round. Where there is no `flock` command (a Mac running the tests) it runs unlocked.
 */
export function withFileLock<T>(lockFile: string, work: () => T | Promise<T>): Promise<T> {
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
  return new Promise<T>((resolve, reject) => {
    const holder = spawn(
      "flock",
      ["-w", `${LOCK_WAIT_SECONDS}`, lockFile, "sh", "-c", "echo locked; read _"],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    let started = false;
    const release = () => holder.stdin?.end();
    holder.stdin?.on("error", () => {});
    holder.on("error", (error: NodeJS.ErrnoException) => {
      if (started) return;
      started = true;
      if (error.code !== "ENOENT") {
        reject(error);
        return;
      }
      if (!warnedNoFlock)
        console.error("flock is not installed: the state file is written unlocked");
      warnedNoFlock = true;
      Promise.resolve().then(work).then(resolve, reject);
    });
    holder.on("exit", (code) => {
      if (!started) {
        started = true;
        reject(
          new Error(`could not lock ${lockFile} within ${LOCK_WAIT_SECONDS} s (flock ${code})`),
        );
      }
    });
    holder.stdout?.once("data", () => {
      if (started) return;
      started = true;
      Promise.resolve()
        .then(work)
        .then(
          (value) => {
            holder.once("exit", () => resolve(value));
            release();
          },
          (error: unknown) => {
            holder.once("exit", () => reject(error));
            release();
          },
        );
    });
  });
}

/** Holds the state, writes it, and hears about writes by anyone else. */
export class StateStore {
  readonly file: string;
  readonly lockFile: string;
  readonly home: string;
  state: AgentState = emptyState();
  private lastText = "";
  private watcher: FSWatcher | null = null;
  private poller: ReturnType<typeof setInterval> | null = null;
  private settle: ReturnType<typeof setTimeout> | null = null;
  /** Updates of this process, one after another. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(file: string, home: string, lockFile = join(dirname(file), "state.lock")) {
    this.file = file;
    this.home = home;
    this.lockFile = lockFile;
  }

  /**
   * Reads the file, or seeds it on a first start. A file that cannot be parsed is kept beside it
   * as `state.json.broken-<time>` and replaced by a seeded one, so the agent always starts.
   */
  load(seeds: string[]): Promise<{ seeded: boolean; broken: string | null }> {
    return this.locked(() => {
      let broken: string | null = null;
      try {
        const read = readStateFile(this.file, this.home);
        if (read) {
          this.state = read;
          this.lastText = readFileSync(this.file, "utf8");
          return { seeded: false, broken };
        }
      } catch {
        broken = `${this.file}.broken-${Date.now()}`;
        renameSync(this.file, broken);
      }
      this.state = seedState(this.home, seeds);
      this.lastText = writeStateFile(this.file, this.state);
      return { seeded: true, broken };
    });
  }

  /**
   * Changes the state and writes it, under the lock: the file is read again first, so a write
   * someone else made a moment ago is changed rather than overwritten. Resolves to what `change`
   * returned.
   */
  update<T>(change: (state: AgentState) => T): Promise<T> {
    return this.locked(() => {
      this.reread();
      const result = change(this.state);
      this.state = normalizeState(this.state, this.home);
      this.lastText = writeStateFile(this.file, this.state);
      return result;
    });
  }

  /** Calls `onChange` after someone else rewrote the file, with the state already replaced. */
  watch(onChange: () => void): void {
    const check = () => {
      if (this.reread()) onChange();
    };
    const soon = () => {
      if (this.settle) clearTimeout(this.settle);
      this.settle = setTimeout(check, SETTLE_MS);
    };
    try {
      this.watcher = watch(dirname(this.file), (_event, name) => {
        if (name === null || name === basename(this.file)) soon();
      });
      this.watcher.on("error", () => {});
    } catch {
      // Polling alone still sees every change.
    }
    this.poller = setInterval(check, POLL_MS);
    this.poller.unref();
  }

  close(): void {
    this.watcher?.close();
    if (this.poller) clearInterval(this.poller);
    if (this.settle) clearTimeout(this.settle);
  }

  /** Takes in the file when it differs from what this process last saw; true when it did. */
  private reread(): boolean {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch {
      return false;
    }
    if (text === this.lastText) return false;
    try {
      this.state = normalizeState(JSON.parse(text), this.home);
    } catch {
      // Half a write by a writer that does not rename: the next change brings the rest.
      return false;
    }
    this.lastText = text;
    return true;
  }

  private locked<T>(work: () => T): Promise<T> {
    const next = this.queue.then(() => withFileLock(this.lockFile, work));
    this.queue = next.catch(() => {});
    return next;
  }
}
