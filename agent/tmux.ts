// The agent's tmux server (`tmux -L hako`, configured by agent/tmux.conf): every command it runs.

import { spawn, spawnSync } from "node:child_process";
import type { TermProgram } from "../shared/protocol.ts";

/** One session as `listSessions` sees it, with its active pane. */
export type SessionInfo = {
  name: string;
  /** Seconds since the Unix epoch. */
  created: number;
  cwd: string;
  command: string;
  title: string;
  pid: number;
  cols: number;
  rows: number;
  program: TermProgram;
};

export type Run = { code: number; stdout: string; stderr: string };

/** tmux prints control characters escaped, all but the tab. */
const SEPARATOR = "\t";
/**
 * What the program in the active pane asked for. The client's stream cannot show it: tmux keeps the
 * mouse on (`mouse on`) and leaves the client on the normal screen.
 */
const PROGRAM_FORMAT = "#{mouse_any_flag} #{alternate_on}";
const SESSION_FORMAT = [
  "#{session_name}",
  "#{session_created}",
  "#{pane_current_path}",
  "#{pane_current_command}",
  "#{pane_pid}",
  "#{window_width}",
  "#{window_height}",
  "#{window_active}#{pane_active}",
  PROGRAM_FORMAT,
  // Last, since a program may put a tab in its title.
  "#{pane_title}",
].join(SEPARATOR);
const TITLE_FIELD = 9;

/**
 * Server options the agent holds its tmux server to. tmux.conf sets the same for a new server; a
 * server an older agent started gets them from `applyServerOptions`.
 */
export const SERVER_OPTIONS: readonly (readonly [name: string, value: string])[] = [
  // How long tmux waits after an Esc for the rest of a sequence. The default 500 ms holds back a
  // lone Esc, and the client sends Option+Backspace and Option+arrows as Esc and one byte at once.
  ["escape-time", "10"],
];

/** `PROGRAM_FORMAT` as tmux printed it, or null when it is not that. */
export function parseProgram(text: string): TermProgram | null {
  const match = /^([01]) ([01])$/.exec(text.trim());
  return match ? { mouse: match[1] === "1", alternate: match[2] === "1" } : null;
}

export class Tmux {
  readonly socket: string;
  readonly config: string;
  readonly env: NodeJS.ProcessEnv;

  constructor(socket: string, config: string, env: NodeJS.ProcessEnv) {
    this.socket = socket;
    this.config = config;
    this.env = env;
  }

  /** The command line that reaches this server, for a child process to start. */
  argv(args: string[]): string[] {
    return ["tmux", "-u", "-L", this.socket, "-f", this.config, ...args];
  }

  run(args: string[]): Promise<Run> {
    return new Promise((resolve) => {
      const [command, ...rest] = this.argv(args);
      const child = spawn(command, rest, { env: this.env, stdio: ["ignore", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
      child.on("error", (error) => resolve({ code: 127, stdout: "", stderr: error.message }));
      child.on("close", (code) =>
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
        }),
      );
    });
  }

  runSync(args: string[]): Run {
    const [command, ...rest] = this.argv(args);
    const result = spawnSync(command, rest, { env: this.env, encoding: "utf8", timeout: 5_000 });
    return {
      code: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? result.error?.message ?? "",
    };
  }

  /** Sets `SERVER_OPTIONS` on the running server. False when none runs. */
  async applyServerOptions(): Promise<boolean> {
    for (const [name, value] of SERVER_OPTIONS) {
      if ((await this.run(["set-option", "-s", name, value])).code !== 0) return false;
    }
    return true;
  }

  /** Every session of the server, or none when it is not running. */
  async listSessions(): Promise<SessionInfo[]> {
    const result = await this.run(["list-panes", "-a", "-F", SESSION_FORMAT]);
    if (result.code !== 0) return [];
    const sessions = new Map<string, SessionInfo>();
    for (const line of result.stdout.split("\n")) {
      const fields = line.split(SEPARATOR);
      if (fields.length <= TITLE_FIELD) continue;
      const [name, created, cwd, command, pid, cols, rows, active, program] = fields;
      const title = fields.slice(TITLE_FIELD).join(SEPARATOR);
      // A session someone split into several panes is shown by its active pane.
      if (sessions.has(name) && active !== "11") continue;
      sessions.set(name, {
        name,
        created: Number(created),
        cwd,
        command,
        title,
        pid: Number(pid),
        cols: Number(cols),
        rows: Number(rows),
        program: parseProgram(program) ?? { mouse: false, alternate: false },
      });
    }
    return [...sessions.values()];
  }

  /** A detached session running the login shell in `directory`, with variables of its own. */
  async newSession(
    name: string,
    directory: string,
    variables: Record<string, string>,
    cols: number,
    rows: number,
  ): Promise<void> {
    const env = Object.entries(variables).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
    const args = ["new-session", "-d", "-s", name, "-c", directory, "-x", `${cols}`];
    const result = await this.run([...args, "-y", `${rows}`, ...env]);
    if (result.code !== 0) throw new Error(result.stderr.trim() || "tmux new-session failed");
  }

  async killSession(name: string): Promise<void> {
    await this.run(["kill-session", "-t", `=${name}`]);
  }

  async renameSession(from: string, to: string): Promise<boolean> {
    return (await this.run(["rename-session", "-t", `=${from}`, to])).code === 0;
  }

  async setEnvironment(name: string, key: string, value: string): Promise<void> {
    await this.run(["set-environment", "-t", `=${name}`, key, value]);
  }

  /**
   * Window size, history length and the program's modes of a session, read at once (it is part of
   * a subscribe).
   */
  paneStateSync(
    name: string,
  ): { cols: number; rows: number; history: number; program: TermProgram } | null {
    const result = this.runSync([
      "display-message",
      "-p",
      "-t",
      `=${name}:`,
      `#{window_width} #{window_height} #{history_size} ${PROGRAM_FORMAT}`,
    ]);
    if (result.code !== 0) return null;
    const fields = result.stdout.trim().split(" ");
    const [cols, rows, history] = fields.slice(0, 3).map(Number);
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return null;
    const program = parseProgram(fields.slice(3).join(" ")) ?? { mouse: false, alternate: false };
    return { cols, rows, history: history || 0, program };
  }

  /** What the program in a session's active pane asked for, or null when the session is gone. */
  async program(name: string): Promise<TermProgram | null> {
    const result = await this.run(["display-message", "-p", "-t", `=${name}:`, PROGRAM_FORMAT]);
    return result.code === 0 ? parseProgram(result.stdout) : null;
  }

  /** The last `lines` lines of history above the screen, with colours, wrapped lines joined. */
  historySync(name: string, lines: number): string {
    if (lines <= 0) return "";
    const result = this.runSync([
      "capture-pane",
      "-p",
      "-e",
      "-J",
      "-t",
      `=${name}:`,
      "-S",
      `-${lines}`,
      "-E",
      "-1",
    ]);
    return result.code === 0 ? result.stdout : "";
  }

  /** Types bytes into a session's active pane without a client attached. */
  async sendBytes(name: string, data: string): Promise<void> {
    const hex = [...Buffer.from(data, "utf8")].map((byte) => byte.toString(16).padStart(2, "0"));
    if (hex.length === 0) return;
    await this.run(["send-keys", "-t", `=${name}:`, "-H", ...hex]);
  }

  async sendText(name: string, text: string): Promise<void> {
    await this.run(["send-keys", "-t", `=${name}:`, "-l", "--", text]);
  }

  async sendKey(name: string, key: string): Promise<void> {
    await this.run(["send-keys", "-t", `=${name}:`, key]);
  }
}
