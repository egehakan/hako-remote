// Starts the AWS agent with the configuration of ~/.config/hako-agent/env.
//
//   node agent/main.ts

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

const agent = await startAgent(config);

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  void agent.stop().finally(() => setTimeout(() => process.exit(0), 200));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
