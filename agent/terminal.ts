// One terminal of the AWS agent: a tmux session `hako-<uuid>`, attached through a pseudo-terminal
// only while a client watches it. Each subscription attaches afresh, so the stream after the
// snapshot starts with tmux drawing the whole screen and setting every mode it uses: the snapshot
// itself only has to carry the history above the screen.

import { type ChildProcess, spawn } from "node:child_process";
import type { TermProgram, TermSubscribeResult } from "../shared/protocol.ts";
import { sessionName } from "./ids.ts";
import type { Tmux } from "./tmux.ts";

export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 32;
/** The history a snapshot carries, as the desktop app's does. */
export const SNAPSHOT_HISTORY_LINES = 2_000;
/** How long a client stays attached after the last subscriber left, for one that comes back. */
const DETACH_DELAY_MS = 200;
const REATTACH_DELAY_MS = 500;
/**
 * A program switches the mouse or the alternate screen as it draws, so tmux is asked again once
 * output has been quiet this long, and at least this often while it keeps coming.
 */
export const PROGRAM_QUIET_MS = 120;
export const PROGRAM_MAX_WAIT_MS = 1_000;

export type TerminalHost = {
  tmux: Tmux;
  /** The pty helper (scripts/pty-helper.py). */
  ptyHelper: string;
  /** The environment the attaching tmux client runs in. */
  clientEnv: NodeJS.ProcessEnv;
  sendOutput(sessionId: string, seq: number, bytes: Uint8Array): void;
  sendEvent(event: string, data: object): void;
  /** The tmux session is gone, which the terminal noticed by itself. */
  sessionGone(sessionId: string): void;
};

type Size = { cols: number; rows: number };

/**
 * The bytes that put history into a fresh emulator's scrollback: each line, then enough line
 * breaks to scroll the last of them off the screen, which leaves the screen blank for tmux.
 */
export function historySnapshot(history: string, rows: number): string {
  if (history === "") return "";
  const lines = history.replace(/\n$/, "").split("\n");
  const body = lines.map((line) => line.replace(/ +$/, "")).join("\r\n");
  return `${body}\x1b[0m\r\n${"\r\n".repeat(rows)}\x1b[H\x1b[2J`;
}

export class TmuxTerminal {
  readonly id: string;
  readonly name: string;
  streaming = false;
  private seq = 0;
  private client: ChildProcess | null = null;
  private size: Size = { cols: DEFAULT_COLS, rows: DEFAULT_ROWS };
  /** The size to go back to when the phone gives it back. */
  private base: Size | null = null;
  private detachTimer: ReturnType<typeof setTimeout> | null = null;
  private failedAttaches = 0;
  /** What subscribers were last told the program asked for. */
  private program: TermProgram | null = null;
  private programTimer: ReturnType<typeof setTimeout> | null = null;
  private programDeadline = 0;
  private readingProgram = false;
  private readProgramAgain = false;
  private readonly host: TerminalHost;

  constructor(id: string, host: TerminalHost) {
    this.id = id;
    this.name = sessionName(id);
    this.host = host;
  }

  subscribe(): TermSubscribeResult | null {
    const state = this.host.tmux.paneStateSync(this.name);
    if (state === null) return null;
    if (this.base === null || !this.streaming) {
      this.base = { cols: state.cols, rows: state.rows };
      this.size = { ...this.base };
    }
    const history = this.host.tmux.historySync(
      this.name,
      Math.min(state.history, SNAPSHOT_HISTORY_LINES),
    );
    const snapshot = historySnapshot(history, this.size.rows);
    if (this.streaming) this.noteProgram(state.program);
    else this.program = state.program;
    this.streaming = true;
    this.detach();
    const result: TermSubscribeResult = {
      cols: this.size.cols,
      rows: this.size.rows,
      seq: this.seq,
      snapshot: Buffer.from(snapshot, "utf8").toString("base64"),
      program: { ...state.program },
    };
    // After the answer has gone: its output must not overtake it.
    setImmediate(() => {
      if (this.streaming && this.client === null) this.attach();
    });
    return result;
  }

  input(data: string): void {
    if (this.client?.stdin?.writable) this.client.stdin.write(data);
    else void this.host.tmux.sendBytes(this.name, data);
  }

  resize(cols: number, rows: number): Size {
    if (!this.streaming) return { ...this.size };
    this.applySize({ cols, rows });
    return { cols, rows };
  }

  releaseSize(): void {
    if (this.base) this.applySize(this.base);
  }

  /** The last subscriber left: the terminal gets its own size back, and the client detaches. */
  stopStreaming(): void {
    if (!this.streaming) return;
    this.releaseSize();
    this.streaming = false;
    if (this.detachTimer) clearTimeout(this.detachTimer);
    this.detachTimer = setTimeout(() => {
      this.detachTimer = null;
      if (!this.streaming) this.detach();
    }, DETACH_DELAY_MS);
  }

  /** What the program asked for, read by someone else: subscribers hear when it changed. */
  noteProgram(program: TermProgram): void {
    if (!this.streaming) return;
    const last = this.program;
    if (last?.mouse === program.mouse && last.alternate === program.alternate) return;
    this.program = { ...program };
    this.host.sendEvent("term.program", { session_id: this.id, ...program });
  }

  /** The session ended: subscribers are told, and nothing is attached any more. */
  ended(): void {
    this.detach();
    if (this.streaming) this.host.sendEvent("term.closed", { session_id: this.id });
    this.streaming = false;
  }

  /** Lets go of the session without a word, which keeps running in tmux. */
  abandon(): void {
    this.detach();
    this.streaming = false;
  }

  private applySize(size: Size): void {
    if (size.cols === this.size.cols && size.rows === this.size.rows) return;
    this.size = { ...size };
    (this.client?.stdio[3] as NodeJS.WritableStream | null | undefined)?.write(
      `${size.cols} ${size.rows}\n`,
    );
    this.host.sendEvent("term.size", { session_id: this.id, ...size });
  }

  private emit(bytes: Uint8Array): void {
    const start = this.seq;
    this.seq += bytes.length;
    if (!this.streaming) return;
    this.host.sendOutput(this.id, start, bytes);
    this.queueProgramRead();
  }

  private queueProgramRead(): void {
    const now = Date.now();
    if (this.programTimer === null) this.programDeadline = now + PROGRAM_MAX_WAIT_MS;
    else clearTimeout(this.programTimer);
    const wait = Math.max(0, Math.min(PROGRAM_QUIET_MS, this.programDeadline - now));
    this.programTimer = setTimeout(() => {
      this.programTimer = null;
      void this.readProgram();
    }, wait);
  }

  private async readProgram(): Promise<void> {
    if (this.readingProgram) {
      this.readProgramAgain = true;
      return;
    }
    this.readingProgram = true;
    try {
      const program = await this.host.tmux.program(this.name);
      if (program) this.noteProgram(program);
    } finally {
      this.readingProgram = false;
    }
    if (this.readProgramAgain) {
      this.readProgramAgain = false;
      void this.readProgram();
    }
  }

  private attach(): void {
    const { cols, rows } = this.size;
    const tmux = this.host.tmux.argv(["attach-session", "-t", `=${this.name}`]);
    const child = spawn("python3", [this.host.ptyHelper, `${cols}`, `${rows}`, ...tmux], {
      env: this.host.clientEnv,
      stdio: ["pipe", "pipe", "ignore", "pipe"],
    });
    this.client = child;
    const attachedAt = Date.now();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.client === child) this.emit(new Uint8Array(chunk));
    });
    child.stdin?.on("error", () => {});
    (child.stdio[3] as NodeJS.WritableStream | null)?.on("error", () => {});
    child.on("error", (error) => console.error(`could not attach ${this.name}: ${error.message}`));
    child.on("exit", () => {
      if (this.client !== child) return;
      this.client = null;
      if (!this.streaming) return;
      // The client went away while someone watches: the session ended, or tmux let go of it.
      this.failedAttaches = Date.now() - attachedAt < 2_000 ? this.failedAttaches + 1 : 0;
      if (this.host.tmux.paneStateSync(this.name) === null) {
        this.host.sessionGone(this.id);
      } else if (this.failedAttaches < 5) {
        setTimeout(() => {
          if (this.streaming && this.client === null) this.attach();
        }, REATTACH_DELAY_MS);
      }
    });
  }

  private detach(): void {
    if (this.programTimer) {
      clearTimeout(this.programTimer);
      this.programTimer = null;
    }
    if (this.detachTimer) {
      clearTimeout(this.detachTimer);
      this.detachTimer = null;
    }
    const child = this.client;
    this.client = null;
    if (child && child.exitCode === null) child.kill("SIGTERM");
  }
}
