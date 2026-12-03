// The workspace of every machine as each last reported it, kept current by `workspace.changed`.
// The machines' windows are listed one after another, the Mac's first, with the ids of other
// machines qualified (`qualify`) so that they cannot collide with the Mac's.

import type { AgentStatus, Folder, Pane, Tab, Window, Workspace } from "@shared/protocol";
import { relay } from "./connection";
import { type MachineWindow, mergeWindows } from "./machine-ids";
import { MAC, machinesOf } from "./machines";

export type { MachineWindow };

export type WorkspaceSnapshot = {
  windows: MachineWindow[] | null;
  /** Set when a machine is online but its last `workspace.list` failed. */
  error: string | null;
  /** When `windows` was last answered by a machine, in milliseconds since the epoch; 0 before. */
  loadedAt: number;
  /** When each machine last answered `workspace.list`. */
  loadedAtOf: Readonly<Record<string, number>>;
};

const EMPTY: WorkspaceSnapshot = { windows: null, error: null, loadedAt: 0, loadedAtOf: {} };

type MachineState = {
  windows: Window[] | null;
  error: string | null;
  loadedAt: number;
  inFlight: Promise<void> | null;
  stale: boolean;
};

const machines = new Map<string, MachineState>();
let snapshot: WorkspaceSnapshot = EMPTY;
const listeners = new Set<() => void>();

function publish(): void {
  const order = machinesOf(relay.getSnapshot()).map((machine) => machine.id);
  const states = [...machines.entries()];
  snapshot =
    states.length === 0
      ? EMPTY
      : {
          windows: mergeWindows(order, new Map(states.map(([id, state]) => [id, state.windows]))),
          error: states.find(([, state]) => state.error !== null)?.[1].error ?? null,
          loadedAt: Math.max(0, ...states.map(([, state]) => state.loadedAt)),
          loadedAtOf: Object.fromEntries(states.map(([id, state]) => [id, state.loadedAt])),
        };
  for (const listener of listeners) listener();
}

function stateOf(machine: string): MachineState {
  let state = machines.get(machine);
  if (!state) {
    state = { windows: null, error: null, loadedAt: 0, inFlight: null, stale: false };
    machines.set(machine, state);
  }
  return state;
}

function isUp(machine: string): boolean {
  return machinesOf(relay.getSnapshot()).some(
    (candidate) => candidate.id === machine && candidate.online,
  );
}

async function load(machine: string, state: MachineState): Promise<void> {
  try {
    do {
      state.stale = false;
      const result = await relay.request<Workspace>("workspace.list", {}, undefined, machine);
      if (machines.get(machine) !== state) return;
      state.windows = result.windows;
      state.error = null;
      state.loadedAt = Date.now();
      publish();
    } while (state.stale);
  } catch (error) {
    if (machines.get(machine) === state && isUp(machine)) {
      state.error = error instanceof Error ? error.message : "Failed";
      publish();
    }
  } finally {
    state.inFlight = null;
  }
}

/**
 * Resolves once the workspace of `machine`, or of every machine that is online, reflects
 * everything it had announced when this was called.
 */
function refresh(machine?: string): Promise<void> {
  if (machine === undefined) {
    const online = machinesOf(relay.getSnapshot())
      .filter((candidate) => candidate.online)
      .map((candidate) => candidate.id);
    return Promise.all(online.map((id) => refresh(id))).then(() => {});
  }
  const state = stateOf(machine);
  // An answer already on its way may predate the change that prompted this call, so ask again after.
  if (state.inFlight) state.stale = true;
  else state.inFlight = load(machine, state);
  return state.inFlight;
}

function forget(machine: string): void {
  if (!machines.delete(machine)) return;
  publish();
}

relay.on("workspace.changed", (_data, machine) => void refresh(machine));
// A relay from before machines tells about the Mac alone.
relay.on("agent.status", (data) => {
  if (relay.getSnapshot().machines !== null) return;
  if ((data as AgentStatus).online) void refresh(MAC);
  else forget(MAC);
});
// A machine that goes away takes its windows with it; the others stay.
relay.on("agents.status", () => {
  for (const machine of machinesOf(relay.getSnapshot())) {
    if (machine.online) void refresh(machine.id);
    else forget(machine.id);
  }
});

export const workspaceStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot: (): WorkspaceSnapshot => snapshot,
  refresh,
  clear: () => {
    machines.clear();
    publish();
  },
};

export type TabLocation = { window: MachineWindow; tab: Tab; folder: Folder | null };

/** `tabId` is a client id (`qualify`). */
export function findTab(windows: MachineWindow[] | null, tabId: string): TabLocation | null {
  for (const window of windows ?? []) {
    const tab = window.tabs.find((candidate) => candidate.id === tabId);
    if (tab) {
      const folder = window.folders.find((candidate) => candidate.id === tab.folder_id) ?? null;
      return { window, tab, folder };
    }
  }
  return null;
}

export type TerminalLocation = TabLocation & { pane: Pane; sessionId: string };

/** Every terminal of every machine, in the order the workspace list shows them. */
export function listTerminals(windows: MachineWindow[] | null): TerminalLocation[] {
  const terminals: TerminalLocation[] = [];
  for (const window of windows ?? []) {
    // The list shows a window's folders first and its loose tabs after them.
    const inFolder = (tab: Tab) =>
      window.folders.findIndex((folder) => folder.id === tab.folder_id);
    const ordered = [
      ...window.folders.flatMap((folder) =>
        window.tabs.filter((tab) => tab.folder_id === folder.id),
      ),
      ...window.tabs.filter((tab) => inFolder(tab) === -1),
    ];
    for (const tab of ordered) {
      const folder = window.folders.find((candidate) => candidate.id === tab.folder_id) ?? null;
      for (const pane of tab.panes) {
        if (pane.kind === "terminal" && pane.session_id !== null) {
          terminals.push({ window, tab, folder, pane, sessionId: pane.session_id });
        }
      }
    }
  }
  return terminals;
}

/** The terminal a tab opens with: the focused one, or else its first. */
export function leadTerminal(tab: Tab): Pane | null {
  const terminals = tab.panes.filter(
    (pane) => pane.kind === "terminal" && pane.session_id !== null,
  );
  return terminals.find((pane) => pane.focused) ?? terminals[0] ?? null;
}

const ATTENTION_ORDER = ["waiting", "failed", "working", "done"] as const;

/** The agent state that most needs the owner's eye among a tab's panes, if any. */
export function tabAgent(tab: Tab): Pane["agent"] {
  let best: Pane["agent"] = null;
  for (const pane of tab.panes) {
    if (!pane.agent) continue;
    if (
      !best ||
      ATTENTION_ORDER.indexOf(pane.agent.status) < ATTENTION_ORDER.indexOf(best.status)
    ) {
      best = pane.agent;
    }
  }
  return best;
}
