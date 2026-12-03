// How the client keeps several machines' items apart, without touching the Mac's: the Mac's ids stay
// as the Mac sends them, another machine's become `<machine>:<id>`. Pure, so it can be tested.

import { DEFAULT_MACHINE, isMachineId, type Window } from "../../shared/protocol.ts";

/** `<machine>:<id>` for another machine's id; the Mac's id as it is. */
export function qualifyId(machine: string, id: string): string {
  return machine === DEFAULT_MACHINE ? id : `${machine}:${id}`;
}

/**
 * The machine and the machine's own id of an id `qualifyId` made. Only a prefix that names one of
 * the `known` machines counts, so a Mac id that happens to hold a colon stays the Mac's.
 */
export function unqualifyId(
  id: string,
  known: ReadonlySet<string>,
): { machine: string; id: string } {
  const colon = id.indexOf(":");
  if (colon > 0) {
    const machine = id.slice(0, colon);
    if (machine !== DEFAULT_MACHINE && isMachineId(machine) && known.has(machine)) {
      return { machine, id: id.slice(colon + 1) };
    }
  }
  return { machine: DEFAULT_MACHINE, id };
}

/** A window, its tabs, folders and panes with client ids, and the machine it is on. */
export type MachineWindow = Window & { machine: string };

/** A machine's window with client ids. Session ids are unique across machines and stay. */
export function qualifyWindow(machine: string, window: Window): MachineWindow {
  if (machine === DEFAULT_MACHINE) return { ...window, machine };
  return {
    ...window,
    machine,
    id: qualifyId(machine, window.id),
    folders: window.folders.map((folder) => ({ ...folder, id: qualifyId(machine, folder.id) })),
    tabs: window.tabs.map((tab) => ({
      ...tab,
      id: qualifyId(machine, tab.id),
      folder_id: tab.folder_id === null ? null : qualifyId(machine, tab.folder_id),
      panes: tab.panes.map((pane) => ({ ...pane, id: qualifyId(machine, pane.id) })),
    })),
  };
}

/**
 * One list of every machine's windows: the machines in `order` first (the relay's order, the Mac
 * first), then any other, each machine's windows in its own order. Null while no machine has
 * answered yet.
 */
export function mergeWindows(
  order: readonly string[],
  windows: ReadonlyMap<string, Window[] | null>,
): MachineWindow[] | null {
  const ids = [
    ...order.filter((id) => windows.has(id)),
    ...[...windows.keys()].filter((id) => !order.includes(id)),
  ];
  const loaded = ids.filter((id) => windows.get(id) != null);
  if (loaded.length === 0) return null;
  return loaded.flatMap((id) => windows.get(id)!.map((window) => qualifyWindow(id, window)));
}

/**
 * Items of several machines in one list: each machine's items in its own order, tagged with their
 * machine, the machines in `order`.
 */
export function mergeByMachine<T>(
  order: readonly string[],
  items: ReadonlyMap<string, readonly T[]>,
): (T & { machine: string })[] {
  const ids = [
    ...order.filter((id) => items.has(id)),
    ...[...items.keys()].filter((id) => !order.includes(id)),
  ];
  return ids.flatMap((machine) => (items.get(machine) ?? []).map((item) => ({ ...item, machine })));
}

/** First segments that are an address of their own, never a machine. */
const RESERVED_SEGMENTS = new Set([
  "account",
  "git",
  "previews",
  "p",
  "files",
  "tab",
  "t",
  "dir",
  "file",
  "b",
  DEFAULT_MACHINE,
]);

/**
 * Splits `aws/tab/7` into the machine and the rest of the address. An address without a machine
 * (every address from before there were several machines) is the Mac's.
 */
export function splitMachinePath(path: string): { machine: string | null; rest: string } {
  const match = /^([a-z0-9-]{1,32})\/(.+)$/.exec(path);
  if (match && !RESERVED_SEGMENTS.has(match[1])) return { machine: match[1], rest: match[2] };
  return { machine: null, rest: path };
}

/** `#/<machine>` in front of an address of another machine than the Mac; `#` for the Mac. */
export function routeBase(machine: string): string {
  return machine === DEFAULT_MACHINE ? "#" : `#/${machine}`;
}

/** Where a tapped notification goes: its terminal or preview, on its machine. */
export function notificationAddress(target: {
  session_id?: string | null;
  preview_id?: string | null;
  machine?: string | null;
}): string {
  if (target.preview_id) return `/#/p/${target.preview_id}`;
  if (!target.session_id) return "/";
  const machine = target.machine ?? DEFAULT_MACHINE;
  return `/${routeBase(machine)}/t/${encodeURIComponent(target.session_id)}`;
}
