// Whether the app on a machine has a method, found out by asking it something it must refuse.
// Asked once each time the machine comes online, the first time a screen of that machine wants
// to know.

import { useEffect, useSyncExternalStore } from "react";
import { relay, RpcFailure } from "@/lib/connection";
import { useConnection } from "@/lib/hooks";
import { isOnline, MAC, useMachine } from "@/lib/machines";

/** "unknown" until the machine has answered. */
export type Support = "unknown" | "yes" | "no";

export type Probe = {
  /** What the machine of the screen (`useMachine`) has said. */
  use: () => Support;
  /** Records what a real request has just shown: that the machine does not have the method. */
  unsupported: (machine?: string) => void;
};

/** `params` must be something an app that has `method` refuses without doing anything. */
export function createProbe(method: string, params: object): Probe {
  const support = new Map<string, Support>();
  const probing = new Set<string>();
  const listeners = new Set<() => void>();
  const get = (machine: string): Support => support.get(machine) ?? "unknown";

  const set = (machine: string, next: Support) => {
    if (get(machine) === next) return;
    support.set(machine, next);
    for (const listener of listeners) listener();
  };

  const probe = (machine: string) => {
    if (probing.has(machine) || get(machine) !== "unknown") return;
    if (!isOnline(relay.getSnapshot(), machine)) return;
    probing.add(machine);
    relay
      .request(method, params, undefined, machine)
      .then(
        () => set(machine, "yes"),
        (error) => {
          if (!(error instanceof RpcFailure)) return;
          // The machine did not get to answer, which says nothing about its age: asked again later.
          if (error.code === "agent_offline" || error.code === "timeout") return;
          if (error.code === "disconnected") return;
          set(machine, error.code === "not_supported" ? "no" : "yes");
        },
      )
      .finally(() => {
        probing.delete(machine);
      });
  };

  // Another app may be on the other end after a machine has been away.
  const wasUp = new Map<string, boolean>();
  relay.subscribe(() => {
    const snapshot = relay.getSnapshot();
    for (const machine of new Set([...support.keys(), ...wasUp.keys(), MAC])) {
      const up = isOnline(snapshot, machine);
      if (up === (wasUp.get(machine) ?? false)) continue;
      wasUp.set(machine, up);
      if (!up) set(machine, "unknown");
      else if (listeners.size > 0) probe(machine);
    }
  });

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };

  return {
    use() {
      const machine = useMachine();
      const { link, agent } = useConnection();
      const online = link === "open" && agent?.online === true;
      const current = useSyncExternalStore(subscribe, () => get(machine));
      useEffect(() => {
        if (online) probe(machine);
      }, [online, current, machine]);
      return current;
    },
    unsupported: (machine = MAC) => set(machine, "no"),
  };
}

/** Renaming tabs and folders (round 2). "?" names no tab, so nothing is renamed. */
export const renameSupport = createProbe("tab.rename", { tab_id: "?", title: "?" });

/** Merging a branch (round 3). "?" is not a repository, so nothing is merged. */
export const mergeSupport = createProbe("git.merge", { repo: "?", branch: "?", kind: "local" });

/** Adding a folder from here. "?" is not a path, so an app that has the method adds nothing. */
export const folderSupport = createProbe("folder.create", { directory: "?" });

export const useRenameSupport = (): Support => renameSupport.use();
export const useMergeSupport = (): Support => mergeSupport.use();
