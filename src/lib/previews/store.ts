// The previews every machine runs, kept current from `previews.changed`, and what can be done to
// them. Preview ids are unique across machines (another machine's start with `<machine>-`).

import type { Preview, PreviewListResult } from "@shared/previews";
import { useSyncExternalStore } from "react";
import { api } from "@/lib/api";
import { relay, RpcFailure } from "@/lib/connection";
import { mergeByMachine } from "@/lib/machine-ids";
import { isOnline, MAC, machinesOf } from "@/lib/machines";

/** A preview and the machine it runs on. */
export type MachinePreview = Preview & { machine: string };

export type PreviewsSnapshot = {
  previews: MachinePreview[] | null;
  /** "no" when the app on every machine is too old to have previews. */
  support: "unknown" | "yes" | "no";
  error: string | null;
  loading: boolean;
};

const EMPTY: PreviewsSnapshot = { previews: null, support: "unknown", error: null, loading: false };

type MachineState = {
  previews: Preview[] | null;
  support: "unknown" | "yes" | "no";
  error: string | null;
  loading: Promise<void> | null;
  again: boolean;
};

const machines = new Map<string, MachineState>();
let snapshot: PreviewsSnapshot = EMPTY;
const changeTimers = new Map<string, number>();
const listeners = new Set<() => void>();

function publish(): void {
  const states = [...machines.entries()];
  const order = machinesOf(relay.getSnapshot()).map((machine) => machine.id);
  const loaded = states.filter(([, state]) => state.previews !== null);
  snapshot =
    states.length === 0
      ? EMPTY
      : {
          previews:
            loaded.length === 0
              ? null
              : mergeByMachine(order, new Map(loaded.map(([id, state]) => [id, state.previews!]))),
          support: states.some(([, state]) => state.support === "yes")
            ? "yes"
            : states.every(([, state]) => state.support === "no")
              ? "no"
              : "unknown",
          error: states.find(([, state]) => state.error !== null)?.[1].error ?? null,
          loading: states.some(([, state]) => state.loading !== null),
        };
  for (const listener of listeners) listener();
}

function stateOf(machine: string): MachineState {
  let state = machines.get(machine);
  if (!state) {
    state = { previews: null, support: "unknown", error: null, loading: null, again: false };
    machines.set(machine, state);
  }
  return state;
}

/**
 * Reads the list of `machine`, or of every machine online, again; a call while one is under way
 * asks for one more after it.
 */
export function loadPreviews(machine?: string): Promise<void> {
  if (machine === undefined) {
    const up = machinesOf(relay.getSnapshot()).filter((candidate) => candidate.online);
    return Promise.all(up.map((candidate) => loadPreviews(candidate.id))).then(() => {});
  }
  if (!isOnline(relay.getSnapshot(), machine)) return Promise.resolve();
  const state = stateOf(machine);
  if (state.loading) {
    state.again = true;
    return state.loading;
  }
  const loading = relay
    .request<PreviewListResult>("preview.list", {}, undefined, machine)
    .then(
      (result) => {
        Object.assign(state, { previews: result.previews, support: "yes", error: null });
      },
      (failure: unknown) => {
        if (failure instanceof RpcFailure && failure.code === "not_supported") {
          Object.assign(state, { previews: [], support: "no", error: null });
        } else {
          state.error =
            failure instanceof RpcFailure ? failure.message : "Couldn’t read the previews";
        }
      },
    )
    .finally(() => {
      state.loading = null;
      publish();
      if (state.again) {
        state.again = false;
        void loadPreviews(machine);
      }
    });
  state.loading = loading;
  publish();
  return loading;
}

const wasUp = new Map<string, boolean>();
relay.subscribe(() => {
  const connection = relay.getSnapshot();
  for (const machine of machinesOf(connection)) {
    const up = isOnline(connection, machine.id);
    if (up === (wasUp.get(machine.id) ?? false)) continue;
    wasUp.set(machine.id, up);
    // Another app may answer once a machine is back, so what this one said is forgotten. A machine
    // that goes away takes its previews with it, unless it is the only one (the list then stays
    // under the offline line, as it always did).
    if (up) void loadPreviews(machine.id);
    else if (connection.machines !== null && machines.size > 1) {
      machines.delete(machine.id);
      publish();
    } else {
      const state = stateOf(machine.id);
      Object.assign(state, { support: "unknown", error: null });
      publish();
    }
  }
});

relay.on("previews.changed", (_data, machine) => {
  window.clearTimeout(changeTimers.get(machine));
  changeTimers.set(
    machine,
    window.setTimeout(() => void loadPreviews(machine), 150),
  );
});

/** The machine a preview runs on, from the list, or by its id's prefix. */
export function machineOfPreview(id: string): string {
  const listed = snapshot.previews?.find((preview) => preview.id === id);
  if (listed) return listed.machine;
  for (const machine of machinesOf(relay.getSnapshot())) {
    if (machine.id !== MAC && id.startsWith(`${machine.id}-`)) return machine.id;
  }
  return MAC;
}

export const previewsStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot: (): PreviewsSnapshot => snapshot,
  clear(): void {
    machines.clear();
    publish();
  },
};

export function usePreviews(): PreviewsSnapshot {
  return useSyncExternalStore(previewsStore.subscribe, previewsStore.getSnapshot);
}

export function stopPreview(id: string): Promise<void> {
  const machine = machineOfPreview(id);
  return relay
    .request("preview.stop", { id }, undefined, machine)
    .then(() => loadPreviews(machine));
}

export function restartPreview(id: string): Promise<void> {
  const machine = machineOfPreview(id);
  // A restart waits for the old server to stop, which can take a moment.
  return relay
    .request("preview.restart", { id }, 60_000, machine)
    .then(() => loadPreviews(machine));
}

export function removePreview(id: string): Promise<void> {
  const machine = machineOfPreview(id);
  return relay.request("preview.remove", { id }, 60_000, machine).then(() => loadPreviews(machine));
}

/** A one-time address that lets this browser into a preview, at `path`. */
export async function previewTicket(id: string, path: string): Promise<string> {
  const result = await api.previewTicket(id, path);
  if (!result.ok) {
    throw new Error(
      result.error.kind === "network"
        ? "Couldn’t reach the relay. Check the connection and try again."
        : "The relay wouldn’t open this preview. Try again in a moment.",
    );
  }
  return result.value.url;
}
