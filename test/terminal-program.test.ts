import assert from "node:assert/strict";
import { test } from "node:test";
import { parseProgram, tapModes } from "../src/lib/terminal/program.ts";

const SHELL = { mouseTracking: "none", alternateScreen: false } as const;
const MAC_TUI = { mouseTracking: "drag", alternateScreen: true } as const;
/** An AWS terminal's stream: tmux keeps the mouse on and the client on the normal screen. */
const TMUX = { mouseTracking: "drag", alternateScreen: false } as const;

test("on the Mac the stream's own modes decide, as before", () => {
  assert.deepEqual(tapModes(SHELL, null), { mouse: false, alternate: false });
  assert.deepEqual(tapModes(MAC_TUI, null), { mouse: true, alternate: true });
  assert.deepEqual(tapModes({ mouseTracking: "vt200", alternateScreen: false }, null), {
    mouse: true,
    alternate: false,
  });
  assert.deepEqual(tapModes({ mouseTracking: "none", alternateScreen: true }, null), {
    mouse: false,
    alternate: true,
  });
});

test("inside tmux the program's modes decide, not tmux's mouse", () => {
  // A shell prompt: the tap raises the keyboard although tmux reads the mouse.
  assert.deepEqual(tapModes(TMUX, { mouse: false, alternate: false }), {
    mouse: false,
    alternate: false,
  });
  // Claude Code full-screen, htop, vim with the mouse: the tap clicks.
  assert.deepEqual(tapModes(TMUX, { mouse: true, alternate: true }), {
    mouse: true,
    alternate: true,
  });
  // less, vim without the mouse: full-screen, but the tap is the keyboard's.
  assert.deepEqual(tapModes(TMUX, { mouse: false, alternate: true }), {
    mouse: false,
    alternate: true,
  });
  // A click cannot reach the program while tmux itself reads no mouse.
  assert.deepEqual(tapModes(SHELL, { mouse: true, alternate: false }), {
    mouse: false,
    alternate: false,
  });
});

test("only a well-formed program report counts", () => {
  assert.deepEqual(parseProgram({ mouse: true, alternate: false }), {
    mouse: true,
    alternate: false,
  });
  assert.deepEqual(parseProgram({ session_id: "s", mouse: false, alternate: true }), {
    mouse: false,
    alternate: true,
  });
  assert.equal(parseProgram(undefined), null);
  assert.equal(parseProgram(null), null);
  assert.equal(parseProgram({ mouse: 1, alternate: false }), null);
  assert.equal(parseProgram({ mouse: true }), null);
});
