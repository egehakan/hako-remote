// The one rule for paths on this machine: whatever a client names has to be under the home
// directory of the user the agent runs as, after links are followed.

import { realpathSync, statSync } from "node:fs";
import { isValidPath } from "../shared/files.ts";

export class PathRefused extends Error {
  readonly code: "bad_request" | "permission_denied" | "not_found" | "not_a_directory";

  constructor(code: PathRefused["code"], message: string) {
    super(message);
    this.code = code;
  }
}

/** Whether `path` is `home` or inside it, comparing the strings as they are. */
export function isUnder(home: string, path: string): boolean {
  return path === home || path.startsWith(home.endsWith("/") ? home : `${home}/`);
}

/**
 * The real location of an absolute, normalised `path`, which must exist and lie under `home`
 * (itself a real path). Throws `PathRefused` otherwise.
 */
export function resolveUnderHome(home: string, path: unknown): string {
  if (!isValidPath(path)) {
    throw new PathRefused("bad_request", "path must be an absolute, normalised path");
  }
  if (!isUnder(home, path)) throw outside(home, path);
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new PathRefused("not_found", `Nothing at ${path}`);
  }
  if (!isUnder(home, real)) throw outside(home, path);
  return real;
}

/** As `resolveUnderHome`, for a directory. */
export function directoryUnderHome(home: string, path: unknown): string {
  const real = resolveUnderHome(home, path);
  if (!statSync(real).isDirectory()) {
    throw new PathRefused("not_a_directory", `${String(path)} is not a directory`);
  }
  return real;
}

function outside(home: string, path: string): PathRefused {
  return new PathRefused(
    "permission_denied",
    `${path} is outside ${home}; this machine's agent serves only the home directory.`,
  );
}

/**
 * The words of an error from the shared file and git helpers, which were written for the mock
 * agent's throwaway tree, made right for this machine.
 */
export function machineWording(message: string, home: string): string {
  const outsideTree =
    /^The mock agent serves only (?:its fixture directory|the repositories of its fixture), and (.*) is outside it\.$/s.exec(
      message,
    );
  if (outsideTree) return outside(home, outsideTree[1]).message;
  return message.replaceAll("on the Mac", "on this machine").replaceAll("your Mac", "this machine");
}
