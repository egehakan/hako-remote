// The AWS agent against a stand-in relay, with real tmux: runs only where tmux is installed.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { startAgent } from "../agent/agent.ts";
import { Tmux } from "../agent/tmux.ts";
import { decodeOutputFrame } from "../shared/frames.ts";
import type { Window } from "../shared/protocol.ts";

const hasTmux = spawnSync("sh", ["-c", "command -v tmux && command -v python3"]).status === 0;
const NOTIFY = fileURLToPath(new URL("../agent/bin/hako-notify", import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(
  what: string,
  check: () => T | undefined | null | false,
  ms = 8_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** The relay's side of one agent connection. */
function fakeRelay() {
  const server = new WebSocketServer({ port: 0 });
  let socket: WebSocket | null = null;
  let next = 0;
  const answers = new Map<string, { ok: boolean; result?: any; error?: any }>();
  const events: { event: string; data: any }[] = [];
  const output = new Map<string, string>();
  server.on("connection", (ws, request) => {
    assert.equal(request.headers.authorization, "Bearer test-key");
    socket = ws;
    ws.on("message", (data, binary) => {
      if (binary) {
        const frame = decodeOutputFrame(new Uint8Array(data as Buffer));
        if (frame)
          output.set(
            frame.sessionId,
            (output.get(frame.sessionId) ?? "") + Buffer.from(frame.payload).toString("utf8"),
          );
        return;
      }
      const frame = JSON.parse(data.toString());
      if (frame.t === "res") answers.set(frame.id, frame);
      if (frame.t === "evt") events.push(frame);
    });
  });
  return {
    url: () => `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
    connected: () => socket !== null && socket.readyState === 1,
    events,
    output,
    drop() {
      socket?.terminate();
      socket = null;
    },
    async call(method: string, params: object = {}): Promise<any> {
      const id = String(++next);
      socket!.send(JSON.stringify({ t: "req", id, method, params }));
      const answer = await until(method, () => answers.get(id), 15_000);
      if (!answer.ok)
        throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
      return answer.result;
    },
    input(sessionId: string, data: string) {
      socket!.send(
        JSON.stringify({ t: "ntf", method: "term.input", params: { session_id: sessionId, data } }),
      );
    },
    close: () => server.close(),
  };
}

test(
  "terminals are tmux sessions that outlive the agent, with input, output, notifications and adoption",
  { skip: !hasTmux && "tmux is not installed here", timeout: 90_000 },
  async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "hako-aws-tmux-")));
    const socketName = `hako-test-${process.pid}`;
    const tmux = (...args: string[]) =>
      spawnSync("tmux", ["-L", socketName, ...args], { encoding: "utf8" });
    mkdirSync(join(home, "code"));
    const relay = fakeRelay();
    await until("the fake relay", () => (relay.url().endsWith(":0") ? false : true));
    const options = {
      relayUrl: relay.url(),
      agentKey: "test-key",
      home,
      tmuxSocket: socketName,
      seeds: [join(home, "code")],
      log: () => {},
    };
    let agent = await startAgent(options);
    try {
      await until("the agent to connect", () => relay.connected());
      const list = async (): Promise<Window> => (await relay.call("workspace.list")).windows[0];
      const folder = (await list()).folders[0];
      assert.equal(folder.directory, join(home, "code"));

      const { tab_id: tabId, session_id: sessionId } = await relay.call("tab.create", {
        folder_id: folder.id,
      });
      assert.equal(tabId, sessionId);
      assert.match(tmux("ls", "-F", "#{session_name}").stdout, new RegExp(`hako-${sessionId}`));
      const tab = (await list()).tabs.find((item) => item.id === tabId)!;
      assert.equal(tab.folder_id, folder.id);
      assert.equal(tab.active, true);

      await assert.rejects(relay.call("tab.create", { directory: "/etc" }), {
        code: "permission_denied",
      });
      await assert.rejects(relay.call("fs.list", { path: "/etc" }), { code: "permission_denied" });

      const subscribed = await relay.call("term.subscribe", { session_id: sessionId });
      assert.equal(subscribed.seq, 0);
      assert.deepEqual(subscribed.program, { mouse: false, alternate: false });
      await sleep(800);
      relay.input(sessionId, "cd sub 2>/dev/null; echo hako-$((6*7))\r");
      await until("the echo", () => relay.output.get(sessionId)?.includes("hako-42"));
      relay.input(sessionId, "mkdir -p deeper && cd deeper\r");
      await sleep(2_500);
      assert.equal(
        (await list()).tabs.find((item) => item.id === tabId)!.panes[0].cwd,
        join(home, "code", "deeper"),
      );

      const resized = await relay.call("term.resize", {
        session_id: sessionId,
        cols: 60,
        rows: 20,
      });
      assert.deepEqual(resized, { cols: 60, rows: 20 });
      assert.ok(
        relay.events.some((event) => event.event === "term.size" && event.data.cols === 60),
      );

      // hako-notify, as Claude Code's Notification hook runs it.
      const notified = spawnSync("python3", [NOTIFY, "waiting"], {
        input: JSON.stringify({
          hook_event_name: "Notification",
          message: "Claude needs your permission to use Bash",
        }),
        env: { ...process.env, HOME: home, HAKO_SESSION_ID: sessionId },
      });
      assert.equal(notified.status, 0);
      const event = await until("the notify event", () =>
        relay.events.find((item) => item.event === "notify"),
      );
      assert.equal(event.data.kind, "agent_waiting");
      assert.equal(event.data.title, "Claude Code needs your permission");
      assert.equal(event.data.session_id, sessionId);
      assert.equal(event.data.tab_id, tabId);
      assert.equal(
        (await list()).tabs.find((item) => item.id === tabId)!.panes[0].agent?.status,
        "waiting",
      );
      // Without an agent to hear it, hako-notify still exits 0 at once.
      const lonely = spawnSync("python3", [NOTIFY, "done"], {
        env: { ...process.env, HOME: join(home, "nowhere"), HAKO_SESSION_ID: sessionId },
        timeout: 2_000,
      });
      assert.equal(lonely.status, 0);

      // A full-screen program that reads the mouse, then the shell again: tmux's own mouse stays on.
      const program = (mouse: boolean) => () =>
        relay.events.find(
          (item) =>
            item.event === "term.program" &&
            item.data.session_id === sessionId &&
            item.data.mouse === mouse &&
            item.data.alternate === mouse,
        );
      relay.input(
        sessionId,
        "printf '\\e[?1000h\\e[?1006h\\e[?1049h'; sleep 2; printf '\\e[?1049l\\e[?1006l\\e[?1000l'\r",
      );
      await until("the program taking the mouse", program(true), 3_000);
      await until("the shell back", program(false), 5_000);

      // A restart of the agent: the session lives on in tmux and comes back with its screen.
      await agent.stop();
      relay.drop();
      relay.output.clear();
      agent = await startAgent(options);
      await until("the agent to reconnect", () => relay.connected());
      assert.ok((await list()).tabs.some((item) => item.id === tabId));
      await relay.call("term.subscribe", { session_id: sessionId });
      await until("the screen after the restart", () =>
        relay.output.get(sessionId)?.includes("hako-42"),
      );

      // A hako-* session started by hand is adopted under a UUID.
      tmux("new-session", "-d", "-s", "hako-by-hand", "-c", join(home, "code"));
      const adopted = await until("adoption", () => {
        const names = tmux("ls", "-F", "#{session_name}").stdout.split("\n");
        return !names.includes("hako-by-hand") && names.length >= 3;
      });
      assert.ok(adopted);
      await sleep(2_000);
      const tabs = (await list()).tabs;
      assert.equal(tabs.length, 2);
      assert.equal(tabs.find((item) => item.id !== tabId)!.folder_id, folder.id);

      await relay.call("tab.close", { tab_id: tabId });
      await until("term.closed", () =>
        relay.events.find(
          (item) => item.event === "term.closed" && item.data.session_id === sessionId,
        ),
      );
      assert.doesNotMatch(tmux("ls", "-F", "#{session_name}").stdout, new RegExp(sessionId));
      assert.equal((await list()).tabs.length, 1);
    } finally {
      await agent.stop();
      relay.close();
      tmux("kill-server");
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test(
  "the agent puts its server options on a tmux server that was already running",
  { skip: !hasTmux && "tmux is not installed here", timeout: 30_000 },
  async () => {
    const socketName = `hako-test-options-${process.pid}`;
    const tmux = (...args: string[]) =>
      spawnSync("tmux", ["-L", socketName, "-f", "/dev/null", ...args], { encoding: "utf8" });
    const server = new Tmux(socketName, "/dev/null", process.env);
    try {
      assert.equal(await server.applyServerOptions(), false, "no server runs yet");
      assert.equal(tmux("new-session", "-d", "-s", "old").status, 0);
      // tmux's own default before 3.5, as a server an older agent started could have it.
      tmux("set-option", "-s", "escape-time", "500");
      assert.equal(await server.applyServerOptions(), true);
      assert.equal(tmux("show-options", "-s", "-v", "escape-time").stdout.trim(), "10");
    } finally {
      tmux("kill-server");
    }
  },
);
