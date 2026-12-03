// The agent's tmux server (`tmux -L hako`, configured by agent/tmux.conf): every command it runs.

import { spawn, spawnSync } from "node:child_process";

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
};

export type Run = { code: number; stdout: string; stderr: string };

/** tmux prints control characters escaped, all but the tab. */
const SEPARATOR = "\t";
const SESSION_FORMAT = [
  "#{session_name}",
  "#{session_created}",
  "#{pane_current_path}",
  "#{pane_current_command}",
  "#{pane_pid}",
  "#{window_width}",
  "#{window_height}",
  "#{window_active}#{pane_active}",
  // Last, since a program may put a tab in its title.
  "#{pane_title}",
].join(SEPARATOR);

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

  /** Every session of the server, or none when it is not running. */
  async listSessions(): Promise<SessionInfo[]> {
    const result = await this.run(["list-panes", "-a", "-F", SESSION_FORMAT]);
    if (result.code !== 0) return [];
    const sessions = new Map<string, SessionInfo>();
    for (const line of result.stdout.split("\n")) {
      const fields = line.split(SEPARATOR);
      if (fields.length < 9) continue;
      const [name, created, cwd, command, pid, cols, rows, active] = fields;
      const title = fields.slice(8).join(SEPARATOR);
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

  /** Window size and history length of a session, read at once (it is part of a subscribe). */
  paneStateSync(name: string): { cols: number; rows: number; history: number } | null {
    const result = this.runSync([
      "display-message",
      "-p",
      "-t",
      `=${name}:`,
      "#{window_width} #{window_height} #{history_size}",
    ]);
    if (result.code !== 0) return null;
    const [cols, rows, history] = result.stdout.trim().split(" ").map(Number);
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return null;
    return { cols, rows, history: history || 0 };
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
