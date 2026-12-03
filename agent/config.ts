// The agent's configuration: `~/.config/hako-agent/env`, lines of KEY=VALUE, readable by its
// owner alone. The agent key is read from there and from nowhere else, and never printed.

import { chmodSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type AgentConfig = {
  /** The relay's agent endpoint, `/ws/agent` added when the address names no path. */
  relayUrl: string;
  agentKey: string;
  /** What `app.info` calls this machine. */
  name: string | null;
};

export const DEFAULT_CONFIG_FILE = join(homedir(), ".config", "hako-agent", "env");

/** KEY=VALUE lines; `#` comments, blank lines, `export ` and matching quotes are allowed. */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (line === "" || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    let value = line.slice(equals + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/** The agent endpoint of a relay address: `wss://host` becomes `wss://host/ws/agent`. */
export function agentEndpoint(address: string): string {
  const url = new URL(address);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("HAKO_RELAY_URL must start with ws:// or wss://");
  }
  if (url.pathname === "" || url.pathname === "/") url.pathname = "/ws/agent";
  return url.toString();
}

export class ConfigError extends Error {}

/**
 * Reads the configuration file. A file others may read is made private first (with a line in the
 * log), since it holds the key.
 */
export function loadConfig(
  file = process.env.HAKO_AGENT_CONFIG ?? DEFAULT_CONFIG_FILE,
): AgentConfig {
  let text: string;
  try {
    const mode = statSync(file).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      chmodSync(file, 0o600);
      console.warn(`${file} was readable by others (mode ${mode.toString(8)}); it is 600 now`);
    }
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new ConfigError(`cannot read ${file}: ${(error as Error).message}`);
  }
  const values = parseEnvFile(text);
  const address = values.HAKO_RELAY_URL ?? "";
  const agentKey = values.HAKO_AGENT_KEY ?? "";
  if (address === "") throw new ConfigError(`HAKO_RELAY_URL is not set in ${file}`);
  if (agentKey === "") throw new ConfigError(`HAKO_AGENT_KEY is not set in ${file}`);
  let relayUrl: string;
  try {
    relayUrl = agentEndpoint(address);
  } catch (error) {
    throw new ConfigError(`HAKO_RELAY_URL in ${file}: ${(error as Error).message}`);
  }
  return { relayUrl, agentKey, name: values.HAKO_AGENT_NAME || null };
}
