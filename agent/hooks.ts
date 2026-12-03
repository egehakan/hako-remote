// Claude Code hooks that make a terminal's coding agent heard on the phone, merged into the
// machine's `~/.claude/settings.json` beside whatever the owner has there.
//
//   node agent/hooks.ts install <path of hako-notify>   (backs the file up first)
//   node agent/hooks.ts remove

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The hook events, and the word `hako-notify` gets for each. */
export const HOOK_EVENTS: Record<string, string> = {
  Notification: "waiting",
  Stop: "done",
  UserPromptSubmit: "working",
};

const MARK = "hako-notify";

type HookCommand = { type: string; command?: string; timeout?: number; [key: string]: unknown };
type HookGroup = { matcher?: string; hooks?: HookCommand[]; [key: string]: unknown };
type Settings = { hooks?: Record<string, HookGroup[]>; [key: string]: unknown };

const isOurs = (hook: HookCommand) =>
  typeof hook.command === "string" && hook.command.includes(MARK);

/**
 * The settings with exactly one `hako-notify` hook for each event, pointed at `notifyPath`; every
 * other hook is left as it was.
 */
export function mergeHooks(settings: Settings, notifyPath: string): Settings {
  const merged = removeHooks(settings);
  const hooks = (merged.hooks ??= {});
  for (const [event, word] of Object.entries(HOOK_EVENTS)) {
    (hooks[event] ??= []).push({
      hooks: [{ type: "command", command: `${notifyPath} ${word}`, timeout: 5 }],
    });
  }
  return merged;
}

/** The settings without any `hako-notify` hook, and without groups or events left empty by that. */
export function removeHooks(settings: Settings): Settings {
  const cleaned: Settings = structuredClone(settings);
  if (!cleaned.hooks) return cleaned;
  for (const event of Object.keys(cleaned.hooks)) {
    const groups = cleaned.hooks[event]
      .map((group) =>
        group.hooks ? { ...group, hooks: group.hooks.filter((hook) => !isOurs(hook)) } : group,
      )
      .filter((group) => !Array.isArray(group.hooks) || group.hooks.length > 0);
    if (groups.length > 0) cleaned.hooks[event] = groups;
    else delete cleaned.hooks[event];
  }
  if (Object.keys(cleaned.hooks).length === 0) delete cleaned.hooks;
  return cleaned;
}

/** Rewrites the settings file through `change`, keeping a dated copy of the old one. */
export function editSettings(
  file: string,
  change: (settings: Settings) => Settings,
): string | null {
  let settings: Settings = {};
  let backup: string | null = null;
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8");
    settings = text.trim() === "" ? {} : (JSON.parse(text) as Settings);
    backup = `${file}.hako-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    copyFileSync(file, backup);
  }
  const next = change(settings);
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.hako-tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
  return backup;
}

if (import.meta.main) {
  const [action, notifyPath] = process.argv.slice(2);
  const file = process.env.CLAUDE_SETTINGS ?? join(homedir(), ".claude", "settings.json");
  if (action === "install" && notifyPath) {
    const backup = editSettings(file, (settings) => mergeHooks(settings, notifyPath));
    console.log(`hooks installed in ${file}${backup ? ` (the old file is ${backup})` : ""}`);
  } else if (action === "remove") {
    const backup = editSettings(file, removeHooks);
    console.log(`hooks removed from ${file}${backup ? ` (the old file is ${backup})` : ""}`);
  } else {
    console.error("usage: node agent/hooks.ts install <path of hako-notify> | remove");
    process.exit(2);
  }
}
