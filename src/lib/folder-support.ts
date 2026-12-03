// Whether the app on a machine can add a folder from here. It is asked once each time the machine
// comes online, so that the action can say so before anybody has picked a directory for nothing.

import { folderSupport, type Support } from "@/lib/probe";

/** "unknown" until the machine has answered. */
export type FolderSupport = Support;

/** What the machine of the screen has said about adding folders. */
export function useFolderSupport(): FolderSupport {
  return folderSupport.use();
}

/** Records what a real `folder.create` has just shown: that the machine does not have the method. */
export function folderCreateUnsupported(machine?: string): void {
  folderSupport.unsupported(machine);
}
