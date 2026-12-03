import { MAC } from "./machines";

const HOME = /^\/(?:Users|home)\/[^/]+/;

/** Each machine's home directory, once the machine has said where it is. */
const homes = new Map<string, string>();

/** Tells `tildify` where a machine's home directory really is, once the machine has said so. */
export function setHomeDirectory(path: string | null, machine: string = MAC): void {
  if (path === null) homes.delete(machine);
  else homes.set(machine, path);
}

/** A machine's home directory, once the machine has said where it is. */
export function homeDirectory(machine: string = MAC): string | null {
  return homes.get(machine) ?? null;
}

/**
 * Shows a home directory as `~`, the way a shell prompt does. Any machine's home counts: a path
 * says which machine's it is by where it starts (`/Users/…` on the Mac, `/home/…` on Linux).
 */
export function tildify(path: string): string {
  for (const home of homes.values()) {
    if (home !== "/" && (path === home || path.startsWith(`${home}/`))) {
      return `~${path.slice(home.length)}`;
    }
  }
  return path.replace(HOME, "~");
}

/**
 * A working directory as it reads inside a folder: nothing for the folder itself (the folder
 * already says where that is), `./app` below it, and the full path anywhere else.
 */
export function relativeTo(directory: string, path: string): string | null {
  if (path === directory) return null;
  if (path.startsWith(`${directory}/`)) return `./${path.slice(directory.length + 1)}`;
  return tildify(path);
}
