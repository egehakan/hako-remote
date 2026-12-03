// What the Mac has said about its files: the roots and every directory looked at, kept so that
// going back shows a list at once while a fresh one is fetched.

import type { ErrorCode, FsListResult, FsRoot, FsRootsResult } from "@shared/protocol";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { relay, RpcFailure } from "@/lib/connection";
import { useConnection, useRelaySnapshot } from "@/lib/hooks";
import { mergeByMachine } from "@/lib/machine-ids";
import { MAC, onlineMachines, useMachine } from "@/lib/machines";
import { setHomeDirectory } from "@/lib/paths";

export type FsError = { code: ErrorCode | "disconnected"; message: string };

export type Loadable<T> = {
  data: T | null;
  error: FsError | null;
  loading: boolean;
};

const IDLE: Loadable<never> = { data: null, error: null, loading: false };

/** A root with the machine it is on. */
export type MachineRoot = FsRoot & { machine: string };
/** The roots of every machine that is online, in one list, the Mac's first. */
export type MergedRoots = { home: string | null; roots: MachineRoot[] };

const cache = new Map<string, Loadable<unknown>>();
const inFlight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let version = 0;

// Keys are `<machine>\0roots` and `<machine>\0:<path>`.
const rootsKey = (machine: string) => `${machine}\0roots`;
const listingKey = (machine: string, path: string) => `${machine}\0:${path}`;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function put(key: string, value: Loadable<unknown>): void {
  cache.set(key, value);
  version++;
  for (const listener of listeners) listener();
}

export function toFsError(error: unknown): FsError {
  if (error instanceof RpcFailure) return { code: error.code, message: error.message };
  return { code: "failed", message: "" };
}

function load(key: string): Promise<void> {
  const running = inFlight.get(key);
  if (running) return running;
  const before = cache.get(key) ?? IDLE;
  put(key, { ...before, loading: true });
  const split = key.indexOf("\0");
  const machine = key.slice(0, split);
  const what = key.slice(split + 1);
  const isRoots = what === "roots";
  const request = isRoots
    ? relay.request<FsRootsResult>("fs.roots", {}, undefined, machine)
    : relay.request<FsListResult>("fs.list", { path: what.slice(1) }, undefined, machine);
  const done = request
    .then(
      (data) => {
        if (isRoots) setHomeDirectory((data as FsRootsResult).home ?? null, machine);
        put(key, { data, error: null, loading: false });
      },
      // A list already on screen stays there under the error, which says it may be out of date.
      (error) => put(key, { data: before.data, error: toFsError(error), loading: false }),
    )
    .finally(() => inFlight.delete(key));
  inFlight.set(key, done);
  return done;
}

function useResource<T>(key: string | null): Loadable<T> & { reload: () => void } {
  const { link, agent } = useConnection();
  const online = link === "open" && agent?.online === true;
  const state = useSyncExternalStore(
    subscribe,
    () => (key === null ? IDLE : (cache.get(key) ?? IDLE)) as Loadable<T>,
  );
  // Asks when the screen opens and again whenever the machine comes back.
  useEffect(() => {
    if (key !== null && online) void load(key);
  }, [key, online]);
  const reload = useCallback(() => {
    if (key !== null) void load(key);
  }, [key]);
  return { ...state, reload };
}

/** The roots of the machine of the screen (`useMachine`). */
export function useRoots(): Loadable<FsRootsResult> & { reload: () => void } {
  return useResource<FsRootsResult>(rootsKey(useMachine()));
}

let merged: { version: number; machines: string; value: Loadable<MergedRoots> } | null = null;

function mergedRoots(machines: readonly string[]): Loadable<MergedRoots> {
  const id = machines.join(",");
  if (merged && merged.version === version && merged.machines === id) return merged.value;
  const states = machines.map(
    (machine) =>
      [machine, (cache.get(rootsKey(machine)) ?? IDLE) as Loadable<FsRootsResult>] as const,
  );
  const answered = states.filter(([, state]) => state.data !== null);
  const value: Loadable<MergedRoots> = {
    data:
      answered.length === 0
        ? null
        : {
            home: states.find(([machine]) => machine === MAC)?.[1].data?.home ?? null,
            roots: mergeByMachine(
              machines,
              new Map(answered.map(([machine, state]) => [machine, state.data!.roots])),
            ),
          },
    // An error stands only while no machine has anything to show, or for the Mac alone.
    error:
      answered.length === 0 || machines.length === 1
        ? (states.find(([, state]) => state.error !== null)?.[1].error ?? null)
        : null,
    loading: states.some(([, state]) => state.loading),
  };
  merged = { version, machines: id, value };
  return value;
}

/**
 * The roots of every machine that is online, each tagged with its machine, the Mac's first. A
 * machine that goes offline takes its roots with it; the others stay.
 */
export function useAllRoots(): Loadable<MergedRoots> & { reload: () => void } {
  const snapshot = useRelaySnapshot();
  const machines = onlineMachines(snapshot);
  const id = machines.join(",");
  const state = useSyncExternalStore(subscribe, () => mergedRoots(id === "" ? [] : id.split(",")));
  useEffect(() => {
    for (const machine of id === "" ? [] : id.split(",")) void load(rootsKey(machine));
  }, [id]);
  const reload = useCallback(() => {
    for (const machine of id === "" ? [] : id.split(",")) void load(rootsKey(machine));
  }, [id]);
  return { ...state, reload };
}

/** A directory of the machine of the screen. */
export function useListing(path: string | null): Loadable<FsListResult> & { reload: () => void } {
  const machine = useMachine();
  return useResource<FsListResult>(path === null ? null : listingKey(machine, path));
}

/** Reads a directory again if it has been looked at, after something in it was changed from here. */
export function refreshListing(path: string, machine: string = MAC): void {
  if (cache.has(listingKey(machine, path))) void load(listingKey(machine, path));
}

// A machine's roots follow its workspace.
relay.on("workspace.changed", (_data, machine) => {
  if (cache.has(rootsKey(machine))) void load(rootsKey(machine));
});

export function clearFiles(): void {
  cache.clear();
  version++;
  for (const machine of onlineMachines(relay.getSnapshot())) setHomeDirectory(null, machine);
  setHomeDirectory(null);
  for (const listener of listeners) listener();
}

// Choices this device remembers.

export type FilesPrefs = {
  showHidden: boolean;
  /** Soft wrap in the file view; null follows the kind of file (prose wraps, code does not). */
  wrap: boolean | null;
  /**
   * The last directory visited under each root, by the root's path; another machine's roots by
   * `<machine>:<path>`.
   */
  last: Record<string, string>;
};

const STORAGE_KEY = "hako.files.v1";
const MAX_REMEMBERED = 40;

function readPrefs(): FilesPrefs {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<FilesPrefs>;
    const last: Record<string, string> = {};
    for (const [root, path] of Object.entries(stored.last ?? {})) {
      if (typeof path === "string") last[root] = path;
    }
    return {
      showHidden: stored.showHidden === true,
      wrap: typeof stored.wrap === "boolean" ? stored.wrap : null,
      last,
    };
  } catch {
    return { showHidden: false, wrap: null, last: {} };
  }
}

let prefs = readPrefs();
const prefListeners = new Set<() => void>();

export const filesPrefs = {
  subscribe(listener: () => void): () => void {
    prefListeners.add(listener);
    return () => prefListeners.delete(listener);
  },
  get: (): FilesPrefs => prefs,
  set(change: Partial<FilesPrefs>): void {
    prefs = { ...prefs, ...change };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Private browsing or a full disk: the choice still holds until the page is closed.
    }
    for (const listener of prefListeners) listener();
  },
  /** Notes where the owner is under a root, so the root opens there next time. */
  remember(root: string, path: string): void {
    if (prefs.last[root] === path) return;
    const last = { ...prefs.last };
    delete last[root];
    last[root] = path;
    const keys = Object.keys(last);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED))) delete last[key];
    filesPrefs.set({ last });
  },
};

export function useFilesPrefs(): FilesPrefs {
  return useSyncExternalStore(filesPrefs.subscribe, filesPrefs.get);
}
