// The machines the relay holds (docs/protocol.md, "Machines"): which are online, what they are
// called, and how the client keeps one machine's ids apart from another's.
//
// The Mac's ids are kept as the Mac sends them, so that everything about the Mac stays as it was
// before there were several machines. Another machine's window, tab, folder and pane ids are kept
// as `<machine>:<id>`. Session ids, paths and preview ids are not changed: session ids are unique
// across machines, preview ids of other machines start with `<machine>-`, and a path goes with
// the machine of the screen it is shown on.

import { type AgentStatus, DEFAULT_MACHINE, type MachineStatus } from "@shared/protocol";
import {
  createContext,
  createElement,
  type ReactNode,
  useContext,
  useSyncExternalStore,
} from "react";
import { type ConnectionSnapshot, relay } from "./connection";
import { qualifyId, unqualifyId } from "./machine-ids";

export const MAC = DEFAULT_MACHINE;

/** Every machine id the relay has named since the page loaded, so ids stay readable offline. */
const known = new Set<string>([MAC]);

relay.subscribe(() => {
  for (const machine of relay.getSnapshot().machines ?? []) known.add(machine.id);
});

/** `<machine>:<id>` for another machine's id; the Mac's id as it is. */
export function qualify(machine: string, id: string): string {
  return qualifyId(machine, id);
}

/** The machine and the machine's own id of an id `qualify` made. */
export function unqualify(id: string): { machine: string; id: string } {
  return unqualifyId(id, known);
}

export function machineOfId(id: string): string {
  return unqualify(id).machine;
}

/**
 * The machines to show: the relay's list, or the Mac alone from `agent.status` for a relay that
 * holds the Mac alone.
 */
export function machinesOf(snapshot: ConnectionSnapshot): MachineStatus[] {
  if (snapshot.machines !== null) return snapshot.machines;
  return [
    {
      id: MAC,
      label: "Mac",
      online: snapshot.agent?.online === true,
      since: null,
      ...(snapshot.agent?.online ? snapshot.agent : {}),
    },
  ];
}

/**
 * One machine's status in the shape of `agent.status`: null until the relay has said, and
 * offline for a machine it does not hold.
 */
export function statusOf(snapshot: ConnectionSnapshot, machine: string): AgentStatus | null {
  if (snapshot.agent === null && snapshot.machines === null) return null;
  if (snapshot.machines === null) {
    return machine === MAC ? snapshot.agent : { online: false };
  }
  const found = snapshot.machines.find((candidate) => candidate.id === machine);
  if (!found?.online) return { online: false };
  return {
    online: true,
    ...(found.name ? { name: found.name } : {}),
    ...(found.version ? { version: found.version } : {}),
    ...(found.hostname ? { hostname: found.hostname } : {}),
  };
}

export function isOnline(snapshot: ConnectionSnapshot, machine: string): boolean {
  return snapshot.link === "open" && statusOf(snapshot, machine)?.online === true;
}

/** The ids of the machines that are online, the Mac first. */
export function onlineMachines(snapshot: ConnectionSnapshot): string[] {
  if (snapshot.link !== "open") return [];
  return machinesOf(snapshot)
    .filter((machine) => machine.online)
    .map((machine) => machine.id);
}

/** The short name of a machine for tags and messages: "Mac", "AWS". */
export function labelOf(snapshot: ConnectionSnapshot, machine: string): string {
  return (
    snapshot.machines?.find((candidate) => candidate.id === machine)?.label ??
    (machine === MAC ? "Mac" : machine)
  );
}

/** True when more than one machine is configured, which is when items carry a machine tag. */
export function isMultiMachine(snapshot: ConnectionSnapshot): boolean {
  return (snapshot.machines?.length ?? 0) > 1;
}

/** The label of a machine, from anywhere: "AWS". */
export function machineLabel(machine: string): string {
  return labelOf(relay.getSnapshot(), machine);
}

export function useMachineList(): MachineStatus[] {
  const snapshot = useSyncExternalStore(relay.subscribe, relay.getSnapshot);
  return machinesOf(snapshot);
}

const MachineContext = createContext<string>(MAC);

/** The machine a screen shows: the Mac unless the address names another. */
export function useMachine(): string {
  return useContext(MachineContext);
}

/** Makes `machine` the machine of everything below: its status, its requests. */
export function MachineScope({ machine, children }: { machine: string; children: ReactNode }) {
  return createElement(MachineContext.Provider, { value: machine }, children);
}
