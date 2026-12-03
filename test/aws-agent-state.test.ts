import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { newId } from "../agent/ids.ts";
import {
  normalizeState,
  seedState,
  StateStore,
  withFileLock,
  writeStateFile,
} from "../agent/state.ts";

function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "hako-aws-state-")));
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hasFlock = spawnSync("sh", ["-c", "command -v flock"]).status === 0;

test("a state is cleaned as it is read: bad ids, doubles and paths outside home go", () => {
  const home = "/home/u";
  const folder = newId();
  const tab = newId();
  const state = normalizeState(
    {
      version: 1,
      folders: [
        {
          id: folder,
          name: " app ",
          path: "/home/u/app/",
          color: "#AABBCC",
          icon: "material:folder-src",
          order: 2,
        },
        { id: newId(), path: "/home/u/first", order: 1, color: "red" },
        { id: folder, name: "double", path: "/home/u/x", order: 3 },
        { id: "folder-1", name: "not a uuid", path: "/home/u/y", order: 4 },
        { id: newId(), name: "outside", path: "/etc", order: 5 },
      ],
      tabs: [
        { id: tab, folder_id: folder, title: "  dev  ", created_at: 5 },
        { id: newId(), folder_id: newId(), created_at: 6 },
        { id: tab, created_at: 7 },
        { id: "sess-1", created_at: 8 },
      ],
    },
    home,
  );
  assert.deepEqual(
    state.folders.map((item) => [item.name, item.path, item.color, item.order]),
    [
      ["first", "/home/u/first", null, 1],
      ["app", "/home/u/app", "#AABBCC", 2],
    ],
  );
  assert.equal(state.tabs.length, 2);
  assert.deepEqual(state.tabs[0], { id: tab, folder_id: folder, title: "dev", created_at: 5 });
  assert.equal(state.tabs[1].folder_id, null);
  assert.deepEqual(normalizeState("nonsense", home), { version: 1, folders: [], tabs: [] });
});

test("seeds are the directories that exist, in order, named after their last part", () => {
  const home = scratch();
  try {
    mkdirSync(join(home, "projects", "app"), { recursive: true });
    const state = seedState(home, [
      join(home, "projects"),
      join(home, "missing"),
      join(home, "projects", "app"),
      home,
    ]);
    assert.deepEqual(
      state.folders.map((item) => [item.name, item.order]),
      [
        ["projects", 0],
        ["app", 1],
        ["Home", 2],
      ],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the file is written whole through a renamed temporary file, private to the user", () => {
  const dir = scratch();
  try {
    const file = join(dir, "state.json");
    writeStateFile(file, { version: 1, folders: [], tabs: [] });
    assert.deepEqual(readdirSync(dir), ["state.json"]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { version: 1, folders: [], tabs: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the store seeds a first start, keeps a broken file aside, and hears other writers", async () => {
  const home = scratch();
  const file = join(home, ".hako-agent", "state.json");
  mkdirSync(join(home, "code"));
  try {
    const store = new StateStore(file, home);
    assert.deepEqual(await store.load([join(home, "code")]), { seeded: true, broken: null });
    assert.equal(store.state.folders[0].path, join(home, "code"));

    let heard = 0;
    store.watch(() => heard++);
    const tab = newId();
    await store.update((state) => {
      state.tabs.push({ id: tab, folder_id: state.folders[0].id, title: null, created_at: 1 });
    });
    await sleep(300);
    assert.equal(heard, 0, "its own write is not news");

    const other = JSON.parse(readFileSync(file, "utf8"));
    other.tabs.push({ id: newId(), created_at: 2 });
    writeFileSync(`${file}.tmp`, JSON.stringify(other));
    spawnSync("mv", [`${file}.tmp`, file]);
    for (let i = 0; i < 40 && heard === 0; i++) await sleep(100);
    assert.equal(heard, 1);
    assert.equal(store.state.tabs.length, 2);

    // An update reads the file again first, so a write made a moment ago is not lost.
    const third = JSON.parse(readFileSync(file, "utf8"));
    third.folders.push({ id: newId(), name: "x", path: join(home, "x"), order: 9 });
    writeFileSync(file, JSON.stringify(third));
    await store.update((state) => {
      state.tabs = state.tabs.filter((item) => item.id !== tab);
    });
    const written = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(written.folders.length, 2);
    assert.equal(written.tabs.length, 1);
    store.close();

    writeFileSync(file, "{ broken");
    const again = new StateStore(file, home);
    const result = await again.load([join(home, "code")]);
    assert.ok(result.seeded && result.broken !== null);
    assert.equal(readFileSync(result.broken!, "utf8"), "{ broken");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test(
  "updates wait for the shell's flock on state.lock",
  { skip: !hasFlock && "no flock command here" },
  async () => {
    const dir = scratch();
    try {
      const lock = join(dir, "state.lock");
      const holder = spawn("flock", [lock, "sh", "-c", "echo held; sleep 1"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      await new Promise((resolve) => holder.stdout.once("data", resolve));
      const began = Date.now();
      await withFileLock(lock, () => undefined);
      assert.ok(Date.now() - began >= 700, "waited for the other holder");
      // And the shell waits for us.
      let shellDone = 0;
      await withFileLock(lock, async () => {
        const shell = spawn("flock", [lock, "true"]);
        shell.on("exit", () => (shellDone = Date.now()));
        await sleep(500);
        assert.equal(shellDone, 0);
      });
      for (let i = 0; i < 20 && shellDone === 0; i++) await sleep(50);
      assert.ok(shellDone > 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
