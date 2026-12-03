import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mergeByMachine,
  mergeWindows,
  qualifyId,
  qualifyWindow,
  routeBase,
  splitMachinePath,
  unqualifyId,
} from "../src/lib/machine-ids.ts";
import type { Window } from "../shared/protocol.ts";

const KNOWN = new Set(["mac", "aws"]);

function window(id: string, tabId: string, folderId: string | null): Window {
  return {
    id,
    active: true,
    folders:
      folderId === null
        ? []
        : [{ id: folderId, name: "app", directory: "/x/app", color: null, icon: null }],
    tabs: [
      {
        id: tabId,
        title: "zsh",
        active: true,
        folder_id: folderId,
        panes: [
          {
            id: `${tabId}-p`,
            kind: "terminal",
            title: "zsh",
            focused: true,
            session_id: `${tabId}-session`,
            cwd: "/x/app",
            agent: null,
          },
        ],
      },
    ],
  };
}

test("the Mac's ids stay as they are; another machine's get its prefix and come back", () => {
  assert.equal(qualifyId("mac", "7"), "7");
  assert.equal(qualifyId("aws", "7"), "aws:7");
  assert.deepEqual(unqualifyId("aws:7", KNOWN), { machine: "aws", id: "7" });
  assert.deepEqual(unqualifyId("7", KNOWN), { machine: "mac", id: "7" });
  // A prefix that names no known machine is part of a Mac id.
  assert.deepEqual(unqualifyId("gpu:7", KNOWN), { machine: "mac", id: "gpu:7" });
  assert.deepEqual(unqualifyId("mac:7", KNOWN), { machine: "mac", id: "mac:7" });
  assert.deepEqual(unqualifyId("aws:a:b", KNOWN), { machine: "aws", id: "a:b" });
});

test("a window of another machine has client ids everywhere but in its session ids", () => {
  const qualified = qualifyWindow("aws", window("1", "10", "f1"));
  assert.equal(qualified.machine, "aws");
  assert.equal(qualified.id, "aws:1");
  assert.equal(qualified.folders[0].id, "aws:f1");
  assert.equal(qualified.tabs[0].id, "aws:10");
  assert.equal(qualified.tabs[0].folder_id, "aws:f1");
  assert.equal(qualified.tabs[0].panes[0].id, "aws:10-p");
  assert.equal(qualified.tabs[0].panes[0].session_id, "10-session");

  const mac = qualifyWindow("mac", window("1", "10", null));
  assert.deepEqual(mac, { ...window("1", "10", null), machine: "mac" });
});

test("one list of windows, the Mac's first, the same ids on two machines kept apart", () => {
  const merged = mergeWindows(
    ["mac", "aws"],
    new Map([
      ["aws", [window("1", "10", "f1")]],
      ["mac", [window("1", "10", "f1")]],
    ]),
  )!;
  assert.deepEqual(
    merged.map((item) => [item.machine, item.id, item.tabs[0].id]),
    [
      ["mac", "1", "10"],
      ["aws", "aws:1", "aws:10"],
    ],
  );
});

test("a machine that has not answered yet adds nothing, and none answered is null", () => {
  assert.equal(mergeWindows(["mac", "aws"], new Map([["mac", null]])), null);
  const merged = mergeWindows(
    ["mac", "aws"],
    new Map<string, Window[] | null>([
      ["mac", null],
      ["aws", [window("1", "10", null)]],
    ]),
  )!;
  assert.deepEqual(
    merged.map((item) => item.id),
    ["aws:1"],
  );
  // A machine the relay no longer lists comes last rather than not at all.
  const late = mergeWindows(["mac"], new Map([["aws", [window("2", "20", null)]]]))!;
  assert.equal(late[0].id, "aws:2");
});

test("items of several machines are tagged and kept in machine order", () => {
  const merged = mergeByMachine(
    ["mac", "aws"],
    new Map([
      ["aws", [{ path: "/home/ubuntu/projects/hako" }]],
      ["mac", [{ path: "/Users/ege/hako" }, { path: "/Users/ege/web" }]],
    ]),
  );
  assert.deepEqual(merged, [
    { path: "/Users/ege/hako", machine: "mac" },
    { path: "/Users/ege/web", machine: "mac" },
    { path: "/home/ubuntu/projects/hako", machine: "aws" },
  ]);
});

test("addresses name another machine in front; old addresses are the Mac's", () => {
  assert.deepEqual(splitMachinePath("aws/tab/7"), { machine: "aws", rest: "tab/7" });
  assert.deepEqual(splitMachinePath("aws/dir/home/ubuntu"), {
    machine: "aws",
    rest: "dir/home/ubuntu",
  });
  assert.deepEqual(splitMachinePath("tab/7"), { machine: null, rest: "tab/7" });
  assert.deepEqual(splitMachinePath("t/abc"), { machine: null, rest: "t/abc" });
  assert.deepEqual(splitMachinePath("dir/Users/ege"), { machine: null, rest: "dir/Users/ege" });
  assert.deepEqual(splitMachinePath("git/r/Users/ege/app"), {
    machine: null,
    rest: "git/r/Users/ege/app",
  });
  assert.deepEqual(splitMachinePath("mac/tab/7"), { machine: null, rest: "mac/tab/7" });
  assert.deepEqual(splitMachinePath("files"), { machine: null, rest: "files" });
  assert.equal(routeBase("mac"), "#");
  assert.equal(routeBase("aws"), "#/aws");
});
