import assert from "node:assert/strict";
import { test } from "node:test";
import { agentKeysFrom, machinesFrom } from "../server/config.ts";
import { NotifyGate } from "../server/notify.ts";
import { Relay, type RelaySocket } from "../server/relay.ts";
import { machineOfKey } from "../server/ws.ts";
import { encodeOutputFrame } from "../shared/frames.ts";
import { type NotifyEvent, notifySubject, readNotify } from "../shared/notify.ts";

type Sent = Record<string, any>;

class FakeSocket implements RelaySocket {
  readonly frames: (string | Uint8Array)[] = [];
  closedWith: number | null = null;

  send(data: string | Uint8Array): void {
    this.frames.push(data);
  }

  close(code: number): void {
    this.closedWith = code;
  }

  get json(): Sent[] {
    return this.frames
      .filter((frame) => typeof frame === "string")
      .map((frame) => JSON.parse(frame));
  }

  get binary(): Uint8Array[] {
    return this.frames.filter((frame) => typeof frame !== "string");
  }

  last(): Sent {
    return this.json.at(-1)!;
  }

  events(name: string): Sent[] {
    return this.json.filter((frame) => frame.t === "evt" && frame.event === name);
  }
}

const KEY_MAC = "m".repeat(24);
const KEY_AWS = "a".repeat(24);

function connectAgent(relay: Relay, machine: string, name: string): FakeSocket {
  const socket = new FakeSocket();
  relay.attachAgent(socket, machine);
  const info = socket.last();
  relay.handleAgentMessage(
    socket,
    JSON.stringify({ t: "res", id: info.id, ok: true, result: { name } }),
  );
  return socket;
}

/** A relay that holds the Mac and AWS, both connected. */
function setup(options = {}) {
  const relay = new Relay({
    machines: [
      { id: "mac", label: "Mac" },
      { id: "aws", label: "AWS" },
    ],
    ...options,
  });
  const mac = connectAgent(relay, "mac", "Studio");
  const aws = connectAgent(relay, "aws", "brandvox-dev");
  const connect = () => {
    const socket = new FakeSocket();
    const id = relay.addClient(socket, "session");
    return { socket, id };
  };
  return { relay, mac, aws, connect };
}

function send(relay: Relay, clientId: string, frame: object) {
  relay.handleClientMessage(clientId, JSON.stringify(frame));
}

function answer(relay: Relay, agent: FakeSocket, forwarded: Sent, result: object = {}) {
  relay.handleAgentMessage(agent, JSON.stringify({ t: "res", id: forwarded.id, ok: true, result }));
}

test("a request goes to the machine it names, without the field, and the answer names it", () => {
  const { relay, mac, aws, connect } = setup();
  const client = connect();
  const macBefore = mac.json.length;
  send(relay, client.id, {
    t: "req",
    id: "1",
    method: "workspace.list",
    params: {},
    machine: "aws",
  });
  assert.equal(mac.json.length, macBefore);
  const forwarded = aws.last();
  assert.deepEqual(forwarded, {
    t: "req",
    id: `${client.id}:1`,
    method: "workspace.list",
    params: {},
  });
  answer(relay, aws, forwarded, { windows: [] });
  assert.deepEqual(client.socket.last(), {
    t: "res",
    id: "1",
    ok: true,
    result: { windows: [] },
    machine: "aws",
  });

  // Without `machine` it is the Mac's, as it always was.
  send(relay, client.id, { t: "req", id: "2", method: "workspace.list" });
  answer(relay, mac, mac.last(), { windows: [{ id: "w" }] });
  assert.equal(client.socket.last().machine, "mac");
});

test("an agent cannot answer a request that was sent to another machine", () => {
  const { relay, mac, aws, connect } = setup();
  const client = connect();
  send(relay, client.id, { t: "req", id: "1", method: "workspace.list", machine: "aws" });
  const before = client.socket.json.length;
  answer(relay, mac, aws.last(), { forged: true });
  assert.equal(client.socket.json.length, before);
  answer(relay, aws, aws.last(), { real: true });
  assert.deepEqual(client.socket.last().result, { real: true });
});

test("an unknown or offline machine fails at once with agent_offline naming it", () => {
  const { relay, aws, connect } = setup();
  const client = connect();
  send(relay, client.id, { t: "req", id: "1", method: "workspace.list", machine: "gpu" });
  assert.equal(client.socket.last().error.code, "agent_offline");
  assert.equal(client.socket.last().error.machine, "gpu");

  relay.detachAgent(aws);
  send(relay, client.id, { t: "req", id: "2", method: "workspace.list", machine: "aws" });
  assert.deepEqual(client.socket.last().error, {
    code: "agent_offline",
    message: "AWS is not connected",
    machine: "aws",
  });
});

test("a second agent of a machine replaces only that machine's agent", () => {
  const { relay, mac, aws, connect } = setup();
  const client = connect();
  send(relay, client.id, { t: "req", id: "1", method: "workspace.list" });
  const second = connectAgent(relay, "aws", "brandvox-dev");
  assert.equal(aws.closedWith, 4001);
  assert.equal(mac.closedWith, null);
  // The Mac's request is still waiting for the Mac.
  answer(
    relay,
    mac,
    mac.json.find((frame) => frame.method === "workspace.list")!,
    { ok: 1 },
  );
  assert.equal(client.socket.last().id, "1");
  assert.equal(client.socket.last().ok, true);
  // The legacy status never moved, since the Mac stayed.
  assert.equal(
    client.socket.events("agent.status").every((frame) => frame.data.online),
    true,
  );
  assert.equal(second.closedWith, null);
});

test("one machine dropping fails only its own requests and leaves the other's", () => {
  const { relay, mac, aws, connect } = setup();
  const client = connect();
  send(relay, client.id, { t: "req", id: "m", method: "git.repos" });
  send(relay, client.id, { t: "req", id: "a", method: "git.repos", machine: "aws" });
  relay.detachAgent(aws);
  const failed = client.socket.json.filter((frame) => frame.t === "res");
  assert.deepEqual(
    failed.map((frame) => [frame.id, frame.error.code, frame.error.machine]),
    [["a", "agent_offline", "aws"]],
  );
  answer(relay, mac, mac.last(), { repos: [] });
  assert.deepEqual(client.socket.last().result, { repos: [] });
});

test("agents.status lists every machine; agent.status keeps describing the Mac alone", () => {
  const { relay, aws, connect } = setup();
  const client = connect();
  const [machines, legacy] = client.socket.json;
  assert.equal(machines.event, "agents.status");
  assert.deepEqual(
    machines.data.machines.map((machine: Sent) => [machine.id, machine.label, machine.online]),
    [
      ["mac", "Mac", true],
      ["aws", "AWS", true],
    ],
  );
  assert.equal(typeof machines.data.machines[1].since, "number");
  assert.deepEqual(legacy, {
    t: "evt",
    event: "agent.status",
    data: { online: true, name: "Studio" },
  });

  const before = client.socket.events("agent.status").length;
  relay.detachAgent(aws);
  assert.equal(client.socket.events("agent.status").length, before);
  const latest = client.socket.events("agents.status").at(-1)!;
  assert.deepEqual(
    latest.data.machines.map((machine: Sent) => [machine.id, machine.online]),
    [
      ["mac", true],
      ["aws", false],
    ],
  );
});

test("a configured machine that never connected is listed offline with no since", () => {
  const relay = new Relay({
    machines: [
      { id: "mac", label: "Mac" },
      { id: "aws", label: "AWS" },
    ],
  });
  const socket = new FakeSocket();
  relay.addClient(socket, "s");
  assert.deepEqual(socket.json[0].data.machines, [
    { id: "mac", label: "Mac", online: false, since: null },
    { id: "aws", label: "AWS", online: false, since: null },
  ]);
});

test("an old client that never names a machine sees the Mac exactly as before", () => {
  const { relay, mac, aws, connect } = setup();
  const client = connect();
  send(relay, client.id, { t: "req", id: "1", method: "workspace.list" });
  assert.equal(aws.json.filter((frame) => frame.method === "workspace.list").length, 0);
  answer(relay, mac, mac.last(), { windows: [] });
  const { machine, ...rest } = client.socket.last();
  assert.deepEqual(rest, { t: "res", id: "1", ok: true, result: { windows: [] } });
  assert.equal(machine, "mac");

  relay.handleClientMessage(
    client.id,
    JSON.stringify({ t: "ntf", method: "term.input", params: { session_id: "s", data: "x" } }),
  );
  assert.deepEqual(mac.last(), {
    t: "ntf",
    method: "term.input",
    params: { session_id: "s", data: "x" },
  });
});

test("notifications to the agent go to the machine they name, without the field", () => {
  const { relay, mac, aws, connect } = setup();
  const client = connect();
  const macBefore = mac.json.length;
  send(relay, client.id, {
    t: "ntf",
    method: "term.input",
    params: { session_id: "s", data: "ls\r" },
    machine: "aws",
  });
  assert.equal(mac.json.length, macBefore);
  assert.deepEqual(aws.last(), {
    t: "ntf",
    method: "term.input",
    params: { session_id: "s", data: "ls\r" },
  });
  // A notification for a machine nobody knows is dropped.
  send(relay, client.id, { t: "ntf", method: "term.input", params: {}, machine: "gpu" });
  assert.equal(mac.json.length, macBefore);
});

test("events are stamped with the machine they came from", () => {
  const { relay, mac, aws, connect } = setup();
  const client = connect();
  relay.handleAgentMessage(aws, JSON.stringify({ t: "evt", event: "workspace.changed" }));
  assert.deepEqual(client.socket.last(), {
    t: "evt",
    event: "workspace.changed",
    data: {},
    machine: "aws",
  });
  relay.handleAgentMessage(
    mac,
    JSON.stringify({ t: "evt", event: "git.changed", data: { repo: null }, machine: "aws" }),
  );
  assert.equal(client.socket.last().machine, "mac");
});

test("app.info answers carry the relay's machines feature", () => {
  const { relay, aws, connect } = setup();
  const client = connect();
  send(relay, client.id, { t: "req", id: "1", method: "app.info", machine: "aws" });
  answer(relay, aws, aws.last(), { name: "box", version: "1", hostname: "box", protocol: 1 });
  assert.deepEqual(client.socket.last().result.features, ["machines"]);
  assert.equal(client.socket.last().result.protocol, 1);
});

test("terminal subscriptions are kept per machine, even for the same session id", () => {
  const { relay, mac, aws, connect } = setup();
  const a = connect();
  const b = connect();
  send(relay, a.id, {
    t: "req",
    id: "s",
    method: "term.subscribe",
    params: { session_id: "same" },
    machine: "aws",
  });
  answer(relay, aws, aws.last(), { cols: 80, rows: 24, seq: 0, snapshot: "" });
  send(relay, b.id, {
    t: "req",
    id: "s",
    method: "term.subscribe",
    params: { session_id: "same" },
  });
  answer(relay, mac, mac.last(), { cols: 80, rows: 24, seq: 0, snapshot: "" });

  const fromAws = encodeOutputFrame("same", 0, new Uint8Array([97]));
  const fromMac = encodeOutputFrame("same", 0, new Uint8Array([109]));
  relay.handleAgentMessage(aws, fromAws);
  relay.handleAgentMessage(mac, fromMac);
  assert.deepEqual(a.socket.binary, [fromAws]);
  assert.deepEqual(b.socket.binary, [fromMac]);

  relay.handleAgentMessage(
    aws,
    JSON.stringify({
      t: "evt",
      event: "term.size",
      data: { session_id: "same", cols: 1, rows: 1 },
    }),
  );
  assert.equal(a.socket.last().event, "term.size");
  assert.equal(a.socket.last().machine, "aws");
  assert.notEqual(b.socket.last().event, "term.size");

  // Leaving stops each machine's stream at that machine only.
  relay.removeClient(a.id);
  assert.deepEqual(aws.last().method, "term.unsubscribe");
  assert.notEqual(mac.last().method, "term.unsubscribe");
});

test("browser sessions are owned per machine", () => {
  const { relay, mac, aws, connect } = setup();
  const a = connect();
  const b = connect();
  send(relay, a.id, { t: "req", id: "o", method: "browser.open", params: {}, machine: "aws" });
  answer(relay, aws, aws.last(), { bid: 1, tabs: [] });
  send(relay, b.id, { t: "req", id: "o", method: "browser.open", params: {} });
  answer(relay, mac, mac.last(), { bid: 1, tabs: [] });
  relay.handleAgentMessage(
    aws,
    JSON.stringify({ t: "evt", event: "browser.state", data: { bid: 1, url: "aws" } }),
  );
  assert.equal(a.socket.last().data.url, "aws");
  assert.notEqual(b.socket.last().event, "browser.state");

  relay.removeClient(a.id);
  assert.deepEqual([aws.last().method, aws.last().params], ["browser.close", { bid: 1 }]);
  assert.notEqual(mac.last().method, "browser.close");
});

test("previews are looked up on the machine that lists them, and by prefix when unlisted", async () => {
  const { relay, mac, aws } = setup();
  const list = (agent: FakeSocket, previews: object[]) => {
    const asked = agent.json.filter((frame) => frame.method === "preview.list").at(-1)!;
    answer(relay, agent, asked, { previews });
  };
  const preview = (id: string) => ({ id, port: 3000, status: "running" });
  list(mac, [preview("web")]);
  list(aws, [preview("aws-api")]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await relay.lookupPreview("web"), { state: "found", preview: preview("web") });
  assert.deepEqual(await relay.lookupPreview("aws-api"), {
    state: "found",
    preview: preview("aws-api"),
  });

  relay.detachAgent(aws);
  assert.deepEqual(await relay.lookupPreview("aws-api"), { state: "offline" });
  // The Mac still answers for its own.
  assert.equal((await relay.lookupPreview("web")).state, "found");
});

test("a notify event names its machine, and subjects of other machines are kept apart", () => {
  const delivered: NotifyEvent[] = [];
  const gate = new NotifyGate({ deliver: (notification) => delivered.push(notification) });
  const { relay, mac, aws } = setup({
    onNotify: (data: unknown, machine: string) => gate.accept(data, machine),
  });
  const data = { kind: "agent_done", title: "Done", body: "", session_id: "s1", tab_id: "t1" };
  relay.handleAgentMessage(mac, JSON.stringify({ t: "evt", event: "notify", data }));
  // The same session id on another machine is another subject, so it is not collapsed.
  relay.handleAgentMessage(
    aws,
    JSON.stringify({ t: "evt", event: "notify", data: { ...data, machine: "mac" } }),
  );
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0].machine, undefined);
  assert.equal(delivered[1].machine, "aws");
  assert.equal(notifySubject(delivered[0]), "s1");
  assert.equal(notifySubject(delivered[1]), "aws:s1");
  gate.close();
});

test("readNotify keeps the machine a relay event names, and the relay's over the agent's", () => {
  const data = { kind: "agent_waiting", title: "Waiting", session_id: "s", tab_id: null };
  assert.equal(readNotify({ ...data, machine: "aws" })?.machine, "aws");
  assert.equal(readNotify({ ...data, machine: "aws" }, "mac")?.machine, undefined);
  assert.equal(readNotify(data, "aws")?.machine, "aws");
  assert.equal(readNotify({ ...data, machine: "Not An Id" })?.machine, undefined);
});

test("agent keys: per-machine keys, the legacy key is the Mac's, and no key twice", () => {
  const keys = agentKeysFrom({ HAKO_AGENT_KEY: KEY_MAC, HAKO_AGENT_KEYS: `aws=${KEY_AWS}` });
  assert.deepEqual(keys, [
    { machine: "mac", key: KEY_MAC },
    { machine: "aws", key: KEY_AWS },
  ]);
  assert.equal(machineOfKey(keys, KEY_MAC), "mac");
  assert.equal(machineOfKey(keys, KEY_AWS), "aws");
  assert.equal(machineOfKey(keys, "x".repeat(24)), null);

  assert.deepEqual(agentKeysFrom({ HAKO_AGENT_KEY: KEY_MAC }), [{ machine: "mac", key: KEY_MAC }]);
  assert.throws(() => agentKeysFrom({}), /HAKO_AGENT_KEY/);
  assert.throws(() => agentKeysFrom({ HAKO_AGENT_KEYS: "aws=short" }), /24/);
  assert.throws(
    () => agentKeysFrom({ HAKO_AGENT_KEY: KEY_MAC, HAKO_AGENT_KEYS: `aws=${KEY_MAC}` }),
    /once/,
  );
  assert.throws(() => agentKeysFrom({ HAKO_AGENT_KEYS: `AWS=${KEY_AWS}` }), /machine/);
});

test("machine labels come from HAKO_MACHINE_LABELS, the Mac is always listed first", () => {
  const keys = agentKeysFrom({ HAKO_AGENT_KEYS: `aws=${KEY_AWS},gpu=${"g".repeat(24)}` });
  assert.deepEqual(machinesFrom({ HAKO_MACHINE_LABELS: "aws=AWS" }, keys), [
    { id: "mac", label: "Mac" },
    { id: "aws", label: "AWS" },
    { id: "gpu", label: "gpu" },
  ]);
});
