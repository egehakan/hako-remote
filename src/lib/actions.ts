import type { FolderCreateResult, TabCreateResult } from "@shared/protocol";
import { relay } from "./connection";
import { MAC, qualify, unqualify } from "./machines";
import { workspaceStore } from "./workspace";

/**
 * Opens a terminal tab, in a folder when one is given (on the folder's machine), else on
 * `machine`, and returns it once it is listed.
 */
export async function createTab(
  folderId?: string,
  machine: string = MAC,
): Promise<TabCreateResult & { machine: string }> {
  const folder = folderId === undefined ? null : unqualify(folderId);
  const on = folder?.machine ?? machine;
  const created = await relay.request<TabCreateResult>(
    "tab.create",
    folder === null ? {} : { folder_id: folder.id },
    undefined,
    on,
  );
  await workspaceStore.refresh(on);
  return { ...created, machine: on };
}

/** `tabId` is a client id (`qualify`), as are the ids below. */
export function activateTab(tabId: string): Promise<unknown> {
  const { machine, id } = unqualify(tabId);
  return relay.request("tab.activate", { tab_id: id }, undefined, machine);
}

export function closeTab(tabId: string): Promise<unknown> {
  const { machine, id } = unqualify(tabId);
  return relay.request("tab.close", { tab_id: id }, undefined, machine);
}

/**
 * Adds a folder for a directory of `machine`, in the window in front there, and returns its client
 * id once it is listed. A directory that is already a folder of that window gives that folder's id.
 */
export async function createFolder(directory: string, machine: string = MAC): Promise<string> {
  const created = await relay.request<FolderCreateResult>(
    "folder.create",
    { directory },
    undefined,
    machine,
  );
  await workspaceStore.refresh(machine);
  return qualify(machine, created.folder_id);
}

/** Gives a tab a title of its own, or with `null` its automatic title back, once it is listed. */
export async function renameTab(tabId: string, title: string | null): Promise<void> {
  const { machine, id } = unqualify(tabId);
  await relay.request("tab.rename", { tab_id: id, title }, undefined, machine);
  await workspaceStore.refresh(machine);
}

/** Gives a folder a name of its own, or with `null` its default name back, once it is listed. */
export async function renameFolder(folderId: string, name: string | null): Promise<void> {
  const { machine, id } = unqualify(folderId);
  await relay.request("folder.rename", { folder_id: id, name }, undefined, machine);
  await workspaceStore.refresh(machine);
}
