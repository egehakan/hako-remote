// Starts the AWS agent with the configuration of ~/.config/hako-agent/env.
//
//   node agent/main.ts
//
// A second agent beside the installed one (for a test) needs its own of all three:
// HAKO_AGENT_CONFIG (the file), HAKO_AGENT_DATA_DIR (instead of ~/.hako-agent, and inside home) and
// HAKO_AGENT_TMUX_SOCKET (instead of `hako`), or it would take over the installed one's sessions.

import { ConfigError, loadConfig } from "./config.ts";
import { startAgent } from "./agent.ts";

let config;
try {
  config = loadConfig();
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exit(78);
}

const agent = await startAgent({
  ...config,
  dataDir: process.env.HAKO_AGENT_DATA_DIR || undefined,
  tmuxSocket: process.env.HAKO_AGENT_TMUX_SOCKET || undefined,
});

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  void agent.stop().finally(() => setTimeout(() => process.exit(0), 200));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
