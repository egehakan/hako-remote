// What a tap on a path in a terminal opens. The text only says what could be a path; the Mac says
// what is there, a few `fs.stat` requests at most per tap, remembered for a while.

import type { FsRootsResult, FsStatResult } from "@shared/protocol";
import { relay, RpcFailure } from "@/lib/connection";
import { isOnline, MAC } from "@/lib/machines";
import { homeDirectory, setHomeDirectory } from "@/lib/paths";
import { navigate, routes } from "@/lib/route";
import { fileUrlPath, resolvePath, WRAP_ROWS, wrappedPathsAt } from "./links";
import type { BufferCell, LogicalLine, TerminalSurface } from "./surface";

export type PathKind = "dir" | "file";

/** A path that a tap may mean, with the cells it is drawn in. */
export type PathTarget = {
  path: string;
  line: number | null;
  column: number | null;
  cells: BufferCell[];
};

/** At most this many paths are asked about for one tap. */
const MAX_CHECKS = 6;
const FOUND_FOR_MS = 60_000;
const MISSING_FOR_MS = 15_000;

/** What is at a path, by `<machine>\0<path>`. */
const known = new Map<string, { kind: PathKind | null; at: number }>();
const asking = new Map<string, Promise<PathKind | null>>();
/** Machines that said they cannot stat; taps there behave as they did before paths. */
const statUnsupported = new Set<string>();
const homeAsked = new Map<string, Promise<void>>();
const statProbed = new Set<string>();
/** Machines a terminal has been opened on, after which every return of theirs is prepared for. */
const wanted = new Set<string>();

const keyOf = (machine: string, path: string) => `${machine}\u0000${path}`;
const isUp = (machine: string) => isOnline(relay.getSnapshot(), machine);

// Another app may be on the other end after a machine has been away.
const wasUp = new Map<string, boolean>();
relay.subscribe(() => {
  for (const machine of wanted) {
    const up = isUp(machine);
    if (up === (wasUp.get(machine) ?? false)) continue;
    wasUp.set(machine, up);
    if (up) {
      prepareForPaths(machine);
      continue;
    }
    for (const key of [...known.keys()]) {
      if (key.startsWith(keyOf(machine, ""))) known.delete(key);
    }
    statUnsupported.delete(machine);
    statProbed.delete(machine);
    homeAsked.delete(machine);
  }
});

/**
 * Gets ready for taps on paths of a machine: learns its home directory, and whether it can say
 * what is at a path (an app from before round 1 cannot, and a first tap would otherwise be lost
 * finding out). Done again each time the machine comes back.
 */
export function prepareForPaths(machine: string = MAC): void {
  wanted.add(machine);
  if (!isUp(machine)) return;
  wasUp.set(machine, true);
  void learnHome(machine);
  if (statProbed.has(machine)) return;
  statProbed.add(machine);
  relay.request("fs.stat", { path: "?" }, undefined, machine).catch((error) => {
    if (!(error instanceof RpcFailure)) return;
    if (error.code === "not_supported") statUnsupported.add(machine);
    else if (error.code !== "bad_request") statProbed.delete(machine);
  });
}

/** Asks a machine for its home directory once per connection: another app may be there now. */
function learnHome(machine: string): Promise<void> {
  let asked = homeAsked.get(machine);
  if (!asked) {
    asked = relay
      .request<FsRootsResult>("fs.roots", {}, undefined, machine)
      .then((roots) => setHomeDirectory(roots.home ?? null, machine))
      .catch(() => {
        homeAsked.delete(machine);
      });
    homeAsked.set(machine, asked);
  }
  return asked;
}

/** What is known about a path: its kind, null for nothing there, undefined when not asked yet. */
function remembered(machine: string, path: string): PathKind | null | undefined {
  const entry = known.get(keyOf(machine, path));
  if (!entry) return undefined;
  const age = Date.now() - entry.at;
  if (age > (entry.kind === null ? MISSING_FOR_MS : FOUND_FOR_MS)) {
    known.delete(keyOf(machine, path));
    return undefined;
  }
  return entry.kind;
}

function kindOf(result: FsStatResult): PathKind | null {
  if (result.kind === "dir") return "dir";
  // A link opens as a file; the file view moves on to the directory when it points at one.
  if (result.kind === "file" || result.kind === "symlink") return "file";
  return null;
}

function check(machine: string, path: string): Promise<PathKind | null> {
  const key = keyOf(machine, path);
  const running = asking.get(key);
  if (running) return running;
  const done = relay
    .request<FsStatResult>("fs.stat", { path }, undefined, machine)
    .then(
      (result) => {
        const kind = kindOf(result);
        known.set(key, { kind, at: Date.now() });
        return kind;
      },
      (error) => {
        if (error instanceof RpcFailure) {
          if (error.code === "not_supported") statUnsupported.add(machine);
          if (error.code === "not_found" || error.code === "not_a_directory") {
            known.set(key, { kind: null, at: Date.now() });
          }
        }
        return null;
      },
    )
    .finally(() => asking.delete(key));
  asking.set(key, done);
  return done;
}

/**
 * The paths a tap on `cell` may mean, the likeliest first: an OSC 8 link to a file, then what the
 * text there reads as, the longest reading first, joined across rows where a program broke a long
 * path. With `skipCursorLine` the line the cursor is on, where a command is being typed, is left to
 * the keyboard.
 */
export function targetsAt(
  surface: TerminalSurface,
  cell: BufferCell,
  cwd: string | null,
  skipCursorLine: boolean,
  machine: string = MAC,
): PathTarget[] {
  if (statUnsupported.has(machine)) return [];
  const targets: PathTarget[] = [];
  const uri = surface.linkAt(cell);
  const linked = uri === null ? null : fileUrlPath(uri);
  if (linked !== null) targets.push({ path: linked, line: null, column: null, cells: [cell] });

  const typing = (line: LogicalLine) =>
    skipCursorLine && line.cells.some((drawn) => drawn.line === surface.cursorLine);
  const tapped = surface.logicalLine(cell.line);
  if (typing(tapped)) return targets;
  const index = tapped.cells.findIndex(
    (drawn) => drawn.line === cell.line && drawn.col === cell.col,
  );
  if (index === -1) return targets;

  const lines = [tapped];
  // A link already says where all of it is, however it was broken.
  if (linked === null) {
    while (lines.length <= WRAP_ROWS && lines[0].first > 0) {
      const previous = surface.logicalLine(lines[0].first - 1);
      if (typing(previous)) break;
      lines.unshift(previous);
    }
    const after = lines.length + WRAP_ROWS;
    while (lines.length < after && lines[lines.length - 1].last + 1 < surface.lineCount) {
      const next = surface.logicalLine(lines[lines.length - 1].last + 1);
      if (typing(next)) break;
      lines.push(next);
    }
  }
  const at = lines.indexOf(tapped);
  const home = homeDirectory(machine);
  const rows = lines.map((line) => line.text);
  for (const found of wrappedPathsAt(rows, at, index)) {
    const path = resolvePath(found.path, cwd, home);
    if (path === null || targets.some((target) => target.path === path)) continue;
    targets.push({
      path,
      line: found.line,
      column: found.column,
      cells: found.spans.flatMap((span) => lines[span.row].cells.slice(span.start, span.end)),
    });
  }
  return targets.slice(0, MAX_CHECKS);
}

/** The address of an OSC 8 link that is a web page, which opens in a new tab. */
export function webLink(uri: string | null): string | null {
  return uri !== null && /^https?:\/\//i.test(uri) ? uri : null;
}

export function openPath(target: PathTarget, kind: PathKind, machine: string = MAC): void {
  navigate(
    kind === "dir"
      ? routes.dir(target.path, machine)
      : routes.file(target.path, target.line, machine),
  );
}

/** The first target that is known to be there, or "unknown" while some are still to be asked. */
export function knownTarget(
  targets: readonly PathTarget[],
  machine: string = MAC,
): { target: PathTarget; kind: PathKind } | "unknown" | null {
  let unknown = false;
  for (const target of targets) {
    const kind = remembered(machine, target.path);
    if (kind === undefined) unknown = true;
    else if (kind !== null && !unknown) return { target, kind };
  }
  return unknown ? "unknown" : null;
}

/** Asks the Mac about all the targets at once and gives the first in order that is there. */
export async function findTarget(
  targets: readonly PathTarget[],
  machine: string = MAC,
): Promise<{ target: PathTarget; kind: PathKind } | null> {
  const kinds = targets.map((target) => {
    const kind = remembered(machine, target.path);
    return kind === undefined ? check(machine, target.path) : Promise.resolve(kind);
  });
  for (const [order, target] of targets.entries()) {
    const kind = await kinds[order];
    if (kind !== null) return { target, kind };
  }
  return null;
}
