// What decides a tap: whether the program in the terminal reads the mouse, and whether it is
// full-screen.

import type { TermProgram } from "../../../shared/protocol.ts";
import type { MouseTracking } from "./keys.ts";

export type TapModes = TermProgram;

/** A `program` as the agent sends it, or null for anything else (the Mac sends none). */
export function parseProgram(value: unknown): TermProgram | null {
  if (typeof value !== "object" || value === null) return null;
  const { mouse, alternate } = value as Record<string, unknown>;
  if (typeof mouse !== "boolean" || typeof alternate !== "boolean") return null;
  return { mouse, alternate };
}

/**
 * The modes a tap goes by. Where the agent reports the program's own (a terminal inside tmux, whose
 * stream always has tmux's mouse on and never the alternate screen), those decide; elsewhere the
 * stream's modes are the program's.
 */
export function tapModes(
  stream: { mouseTracking: MouseTracking; alternateScreen: boolean },
  program: TermProgram | null,
): TapModes {
  // A click reaches the program through tmux, which has to read the mouse itself.
  if (program !== null) {
    return {
      mouse: program.mouse && stream.mouseTracking !== "none",
      alternate: program.alternate,
    };
  }
  return { mouse: stream.mouseTracking !== "none", alternate: stream.alternateScreen };
}
