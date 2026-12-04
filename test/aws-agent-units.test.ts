import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  statSync,
  chmodSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentEndpoint, loadConfig, parseEnvFile } from "../agent/config.ts";
import { mergeHooks, removeHooks } from "../agent/hooks.ts";
import {
  isUuid,
  newId,
  previewProtocolId,
  sessionIdOf,
  sessionName,
  isHakoSessionName,
} from "../agent/ids.ts";
import { AgentStatuses, notificationText, parseHookLine } from "../agent/notify.ts";
import {
  directoryUnderHome,
  isUnder,
  machineWording,
  PathRefused,
  resolveUnderHome,
} from "../agent/paths.ts";
import {
  historySnapshot,
  PROGRAM_MAX_WAIT_MS,
  PROGRAM_QUIET_MS,
  type TerminalHost,
  TmuxTerminal,
} from "../agent/terminal.ts";
import { parseProgram, SERVER_OPTIONS, type Tmux } from "../agent/tmux.ts";
import { commandLine } from "../agent/previews.ts";
import { createFsMethods } from "../scripts/mock-files.ts";
import type { NotifyEvent } from "../shared/notify.ts";

function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "hako-aws-test-")));
}

test("session ids are UUIDs, and a tmux name maps back only when it holds one", () => {
  const id = newId();
  assert.ok(isUuid(id));
  assert.equal(sessionName(id), `hako-${id}`);
  assert.equal(sessionIdOf(`hako-${id}`), id);
  assert.equal(sessionIdOf("hako-notes"), null);
  assert.equal(sessionIdOf(`brandvox-${id}`), null);
  assert.equal(sessionIdOf(`hako-${id.toUpperCase()}`), null);
  assert.ok(isHakoSessionName("hako-notes"));
  assert.ok(!isHakoSessionName("hako-"));
  assert.ok(!isHakoSessionName("brandvox"));
});

test("preview ids get aws- in front once, and must still be preview ids", () => {
  assert.equal(previewProtocolId("web"), "aws-web");
  assert.equal(previewProtocolId("aws-web"), "aws-web");
  assert.equal(previewProtocolId("Web"), null);
  assert.equal(previewProtocolId("a--b"), null);
  assert.equal(previewProtocolId("x".repeat(36)), `aws-${"x".repeat(36)}`);
  assert.equal(previewProtocolId("x".repeat(37)), null);
});

test("the path guard takes paths under home only, links followed", () => {
  const home = scratch();
  const outside = scratch();
  try {
    mkdirSync(join(home, "code"));
    writeFileSync(join(home, "code", "a.txt"), "a");
    symlinkSync(outside, join(home, "escape"));
    symlinkSync(join(home, "code"), join(home, "inside"));
    assert.equal(resolveUnderHome(home, home), home);
    assert.equal(resolveUnderHome(home, join(home, "inside")), join(home, "code"));
    assert.equal(directoryUnderHome(home, join(home, "code")), join(home, "code"));
    const refused = (path: unknown, code: string) =>
      assert.throws(
        () => directoryUnderHome(home, path),
        (error: unknown) => error instanceof PathRefused && error.code === code,
      );
    refused(join(home, "escape"), "permission_denied");
    refused(outside, "permission_denied");
    refused("/etc", "permission_denied");
    refused(`${home}-other`, "permission_denied");
    refused(`${home}/code/../..`, "bad_request");
    refused("~/code", "bad_request");
    refused(join(home, "nothing"), "not_found");
    refused(join(home, "code", "a.txt"), "not_a_directory");
    assert.ok(isUnder("/home/u", "/home/u/x") && !isUnder("/home/u", "/home/ux"));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("the shared file methods, pointed at home, refuse what is outside it in this machine's words", () => {
  const home = scratch();
  try {
    const fs = createFsMethods(home, () => []);
    writeFileSync(join(home, "a.txt"), "hello");
    assert.equal(
      (fs["fs.read"]({ path: join(home, "a.txt") }) as { content: string }).content,
      "hello",
    );
    let message = "";
    try {
      fs["fs.list"]({ path: "/etc" });
    } catch (error) {
      message = machineWording((error as Error).message, home);
      assert.equal((error as { code: string }).code, "permission_denied");
    }
    assert.equal(
      message,
      `/etc is outside ${home}; this machine's agent serves only the home directory.`,
    );
    assert.equal(
      machineWording("a.txt changed on the Mac since it was read", home),
      "a.txt changed on this machine since it was read",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the config file gives the agent endpoint and the key, and is made private", () => {
  assert.deepEqual(parseEnvFile("# c\nexport A=1\nB='two words'\nC=\"x=y\"\n\nbad\n"), {
    A: "1",
    B: "two words",
    C: "x=y",
  });
  assert.equal(agentEndpoint("wss://hako.example.com"), "wss://hako.example.com/ws/agent");
  assert.equal(agentEndpoint("ws://localhost:8791/"), "ws://localhost:8791/ws/agent");
  assert.equal(agentEndpoint("ws://localhost:8791/ws/agent"), "ws://localhost:8791/ws/agent");
  assert.throws(() => agentEndpoint("https://hako.example.com"));
  const dir = scratch();
  try {
    const file = join(dir, "env");
    writeFileSync(file, "HAKO_RELAY_URL=wss://r.example\nHAKO_AGENT_KEY=k-123\n");
    chmodSync(file, 0o644);
    const config = loadConfig(file);
    assert.deepEqual(config, {
      relayUrl: "wss://r.example/ws/agent",
      agentKey: "k-123",
      name: null,
    });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    writeFileSync(file, "HAKO_RELAY_URL=wss://r.example\n");
    assert.throws(() => loadConfig(file), /HAKO_AGENT_KEY is not set/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hooks are merged beside the owner's, once, and removed cleanly", () => {
  const own = {
    model: "opus",
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "check.sh" }] }],
    },
  };
  const once = mergeHooks(own, "/h/.hako-agent/bin/hako-notify");
  const twice = mergeHooks(once, "/h/.hako-agent/bin/hako-notify");
  assert.deepEqual(twice, once);
  assert.equal(once.model, "opus");
  assert.deepEqual(once.hooks!.PreToolUse, own.hooks.PreToolUse);
  assert.deepEqual(once.hooks!.Stop, [
    { hooks: [{ type: "command", command: "say done" }] },
    { hooks: [{ type: "command", command: "/h/.hako-agent/bin/hako-notify done", timeout: 5 }] },
  ]);
  assert.equal(
    once.hooks!.Notification[0].hooks![0].command,
    "/h/.hako-agent/bin/hako-notify waiting",
  );
  const moved = mergeHooks(once, "/new/hako-notify");
  assert.equal(moved.hooks!.Stop.length, 2);
  assert.equal(moved.hooks!.Stop[1].hooks![0].command, "/new/hako-notify done");
  assert.deepEqual(removeHooks(once), own);
  assert.deepEqual(removeHooks(mergeHooks({}, "/x/hako-notify")), {});
});

test("hook lines become statuses and notifications, a waiting one repeated only for a new question", () => {
  const id = newId();
  assert.deepEqual(
    parseHookLine(
      JSON.stringify({
        kind: "waiting",
        session_id: id,
        message: " Claude needs your permission to use Bash ",
      }),
    ),
    {
      kind: "waiting",
      sessionId: id,
      message: "Claude needs your permission to use Bash",
    },
  );
  assert.equal(parseHookLine(JSON.stringify({ kind: "waiting", session_id: "sess-1" })), null);
  assert.equal(parseHookLine(JSON.stringify({ kind: "shout", session_id: id })), null);
  assert.equal(parseHookLine("not json"), null);
  assert.equal(
    notificationText("waiting", "Claude needs your permission to use Bash", "t in f").title,
    "Claude Code needs your permission",
  );
  assert.equal(notificationText("waiting", "Which one?", "").title, "Claude Code has a question");
  assert.deepEqual(notificationText("done", null, "zsh in app"), {
    title: "Claude Code has finished",
    body: "zsh in app",
  });
  assert.equal([...notificationText("done", "x".repeat(400), "w").body].length, 300);

  const sent: NotifyEvent[] = [];
  let changes = 0;
  const statuses = new AgentStatuses({
    describe: () => ({ tabId: id, where: "zsh in app" }),
    sendNotify: (event) => sent.push(event),
    workspaceChanged: () => changes++,
  });
  statuses.handle({ kind: "working", sessionId: id, message: null });
  statuses.handle({ kind: "waiting", sessionId: id, message: "Allow?" });
  statuses.handle({ kind: "waiting", sessionId: id, message: "Allow?" });
  statuses.handle({ kind: "waiting", sessionId: id, message: "Other?" });
  statuses.handle({ kind: "done", sessionId: id, message: null });
  assert.deepEqual(
    sent.map((event) => [event.kind, event.title, event.body, event.tab_id]),
    [
      ["agent_waiting", "Claude Code has a question", "Allow?\nzsh in app", id],
      ["agent_waiting", "Claude Code has a question", "Other?\nzsh in app", id],
      ["agent_done", "Claude Code has finished", "zsh in app", id],
    ],
  );
  assert.equal(changes, 4);
  assert.deepEqual(statuses.get(id), { name: "Claude Code", status: "done", message: null });
});

test("a snapshot puts history in the scrollback and leaves the screen blank for tmux", () => {
  assert.equal(historySnapshot("", 24), "");
  const snapshot = historySnapshot("one  \n\x1b[31mtwo\n", 3);
  assert.equal(snapshot, "one\r\n\x1b[31mtwo\x1b[0m\r\n\r\n\r\n\r\n\x1b[H\x1b[2J");
  assert.equal(
    commandLine("/h/it's", "pnpm dev", { PORT: "5173", A: "a b" }),
    "cd '/h/it'\\''s' && ( export PORT='5173' A='a b'; pnpm dev )",
  );
  assert.equal(
    commandLine("/h", "(set -o pipefail; pnpm dev 2>&1 | tee log)", {}),
    "cd '/h' && ( (set -o pipefail; pnpm dev 2>&1 | tee log) )",
  );
});

test("tmux's mouse_any_flag and alternate_on become the program's modes", () => {
  assert.deepEqual(parseProgram("0 0\n"), { mouse: false, alternate: false });
  assert.deepEqual(parseProgram("1 0"), { mouse: true, alternate: false });
  assert.deepEqual(parseProgram("1 1\n"), { mouse: true, alternate: true });
  assert.equal(parseProgram(""), null);
  assert.equal(parseProgram("#{mouse_any_flag} 0"), null);
});

test("the program's modes are read once output goes quiet, and told only when they change", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setImmediate", "Date"] });
  // The client the subscribe attaches: a process that waits until it is stopped.
  const dir = scratch();
  const client = join(dir, "client.py");
  writeFileSync(client, "import sys\nsys.stdin.read()\n");
  const flush = async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  };
  let program = { mouse: false, alternate: false };
  let reads = 0;
  const events: { event: string; data: any }[] = [];
  const tmux = {
    paneStateSync: () => ({ cols: 80, rows: 24, history: 0, program: { ...program } }),
    historySync: () => "",
    argv: () => [],
    program: async () => {
      reads += 1;
      return { ...program };
    },
  } as unknown as Tmux;
  const host: TerminalHost = {
    tmux,
    ptyHelper: client,
    clientEnv: {},
    sendOutput: () => {},
    sendEvent: (event, data) => events.push({ event, data }),
    sessionGone: () => {},
  };
  const terminal = new TmuxTerminal("11111111-2222-4333-8444-555555555555", host);
  const output = (text: string) =>
    (terminal as unknown as { emit(bytes: Uint8Array): void }).emit(Buffer.from(text));

  assert.deepEqual(terminal.subscribe()?.program, { mouse: false, alternate: false });

  // A burst is read once, after it.
  output("a");
  t.mock.timers.tick(PROGRAM_QUIET_MS - 20);
  output("b");
  t.mock.timers.tick(PROGRAM_QUIET_MS - 20);
  assert.equal(reads, 0);
  t.mock.timers.tick(20);
  await flush();
  assert.equal(reads, 1);
  assert.deepEqual(events, []);

  // vim starts: one event.
  program = { mouse: true, alternate: true };
  output("vim");
  t.mock.timers.tick(PROGRAM_QUIET_MS);
  await flush();
  assert.deepEqual(events, [
    {
      event: "term.program",
      data: { session_id: "11111111-2222-4333-8444-555555555555", mouse: true, alternate: true },
    },
  ]);

  // Output that never stops is still read now and then.
  reads = 0;
  for (let elapsed = 0; elapsed <= PROGRAM_MAX_WAIT_MS; elapsed += 50) {
    output(".");
    t.mock.timers.tick(50);
    await flush();
  }
  assert.equal(reads, 1);

  // The same modes from the periodic sync say nothing; nothing is told after the last one left.
  terminal.noteProgram({ mouse: true, alternate: true });
  assert.equal(events.length, 1);
  terminal.stopStreaming();
  terminal.noteProgram({ mouse: false, alternate: false });
  assert.equal(events.length, 1);
  t.mock.timers.tick(PROGRAM_MAX_WAIT_MS);
  rmSync(dir, { recursive: true, force: true });
});

test("tmux.conf gives a new server the options the agent puts on a running one", () => {
  const conf = readFileSync(new URL("../agent/tmux.conf", import.meta.url), "utf8");
  const set = new Map(
    [...conf.matchAll(/^set -s (\S+) (\S+)$/gm)].map((match) => [match[1], match[2]]),
  );
  assert.deepEqual(Object.fromEntries(set), Object.fromEntries(SERVER_OPTIONS));
  assert.equal(set.get("escape-time"), "10");
});
