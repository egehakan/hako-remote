// Notifications of the AWS agent. tmux keeps a terminal's own notification sequences to itself, so
// Claude Code's hooks on this machine run `hako-notify`, which writes one line of JSON to the
// agent's unix socket; the agent turns it into the protocol's `notify` event and the pane's status.

import { chmodSync, rmSync } from "node:fs";
import net from "node:net";
import { NOTIFY_BODY_MAX, NOTIFY_TITLE_MAX, type NotifyEvent } from "../shared/notify.ts";
import type { Pane } from "../shared/protocol.ts";
import { isUuid } from "./ids.ts";

export type HookKind = "waiting" | "done" | "working";
export type HookMessage = { kind: HookKind; sessionId: string; message: string | null };

const KIND_WORDS: Record<string, HookKind> = {
  waiting: "waiting",
  agent_waiting: "waiting",
  done: "done",
  agent_done: "done",
  working: "working",
};

/** A line `hako-notify` wrote, or null when it is not one. */
export function parseHookLine(line: string): HookMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const kind = typeof record.kind === "string" ? KIND_WORDS[record.kind] : undefined;
  if (!kind || !isUuid(record.session_id)) return null;
  const message =
    typeof record.message === "string" && record.message.trim() !== ""
      ? record.message.trim()
      : null;
  return { kind, sessionId: record.session_id, message };
}

function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/** Title and body for a person, worded as the desktop app words them. */
export function notificationText(
  kind: "waiting" | "done",
  message: string | null,
  where: string,
): { title: string; body: string } {
  let title: string;
  if (kind === "done") title = "Claude Code has finished";
  else if (message !== null && /permission/i.test(message))
    title = "Claude Code needs your permission";
  else if (message !== null && message.endsWith("?")) title = "Claude Code has a question";
  else title = "Claude Code is waiting for you";
  const body = [message, where].filter((line) => line !== null && line !== "").join("\n");
  return { title: cut(title, NOTIFY_TITLE_MAX), body: cut(body, NOTIFY_BODY_MAX) };
}

type Agent = NonNullable<Pane["agent"]>;

export type NotifyHost = {
  /** The tab of a session and the line saying where it is, or null for a session not listed. */
  describe(sessionId: string): { tabId: string; where: string } | null;
  sendNotify(event: NotifyEvent): void;
  workspaceChanged(): void;
};

/** What each terminal's coding agent last reported, and the events that go with it. */
export class AgentStatuses {
  private readonly statuses = new Map<string, Agent>();
  private readonly host: NotifyHost;

  constructor(host: NotifyHost) {
    this.host = host;
  }

  get(sessionId: string): Agent | null {
    return this.statuses.get(sessionId) ?? null;
  }

  /** Forgets a terminal's status, when its agent has gone or the terminal has. */
  clear(sessionId: string): boolean {
    return this.statuses.delete(sessionId);
  }

  handle(hook: HookMessage): void {
    const before = this.statuses.get(hook.sessionId);
    const status =
      hook.kind === "working" ? "working" : hook.kind === "waiting" ? "waiting" : "done";
    const repeat = before?.status === status && before.message === hook.message;
    this.statuses.set(hook.sessionId, { name: "Claude Code", status, message: hook.message });
    if (!repeat) this.host.workspaceChanged();
    // Waiting is announced again only for a new question; working is a status alone.
    if (hook.kind === "working" || (repeat && hook.kind === "waiting")) return;
    const described = this.host.describe(hook.sessionId);
    const { title, body } = notificationText(hook.kind, hook.message, described?.where ?? "");
    this.host.sendNotify({
      kind: hook.kind === "waiting" ? "agent_waiting" : "agent_done",
      title,
      body,
      session_id: hook.sessionId,
      tab_id: described?.tabId ?? null,
    });
  }
}

/** Listens on `socket` (made private to this user) for lines from `hako-notify`. */
export function listenForHooks(socket: string, onHook: (hook: HookMessage) => void): net.Server {
  rmSync(socket, { force: true });
  const server = net.createServer((connection) => {
    let pending = "";
    connection.setEncoding("utf8");
    connection.setTimeout(5_000, () => connection.destroy());
    connection.on("data", (chunk: string) => {
      pending += chunk;
      if (pending.length > 16_384) {
        connection.destroy();
        return;
      }
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const hook = parseHookLine(line);
        if (hook) onHook(hook);
      }
    });
    connection.on("end", () => {
      const hook = pending.trim() === "" ? null : parseHookLine(pending);
      if (hook) onHook(hook);
      connection.end();
    });
    connection.on("error", () => {});
  });
  server.listen(socket, () => chmodSync(socket, 0o600));
  server.on("error", (error) => console.error(`notify socket: ${error.message}`));
  return server;
}
