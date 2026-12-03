import path from "node:path";
import { DEFAULT_MACHINE, isMachineId } from "../shared/protocol.ts";
import { defaultLabel, type MachineConfig } from "./relay.ts";

/** A key an agent may connect with, and the machine it makes that agent. */
export type AgentKey = { machine: string; key: string };

export type Config = {
  ownerEmail: string;
  initialPassword: string | null;
  /** Every agent key; a key appears once. */
  agentKeys: AgentKey[];
  /** The machines the keys name, the Mac first, with their labels. */
  machines: MachineConfig[];
  sessionSecret: string;
  origins: string[];
  secureCookies: boolean;
  dataDir: string;
  port: number;
  clientDir: string;
  /** A VAPID key pair from the environment, in place of the one the database keeps. */
  vapidKeys: { publicKey: string; privateKey: string } | null;
  /** The contact a push service is given for this relay: a `mailto:` or an `https:` address. */
  vapidSubject: string;
  /** Where previews are served, or null when the app's address cannot have subdomains. */
  previews: PreviewAddressing | null;
};

/** `https://<id>.<domain><port>` is the origin of the preview `<id>`. */
export type PreviewAddressing = {
  /** Lower case, without a leading dot: `hako.example.com`. */
  domain: string;
  /** `https:` or `http:`, the app's own. */
  scheme: string;
  /** `:8787`, or "" for the scheme's default port; the app's own. */
  port: string;
};

function required(env: NodeJS.ProcessEnv, name: string, minLength = 1): string {
  const value = env[name]?.trim() ?? "";
  if (value.length < minLength) {
    throw new Error(
      minLength > 1
        ? `${name} must be set to at least ${minLength} characters`
        : `${name} must be set`,
    );
  }
  return value;
}

const AGENT_KEY_MIN = 24;

/** `id=value` pairs separated by commas, such as `mac=Mac,aws=AWS`. */
function parsePairs(value: string, name: string): [string, string][] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map((item) => {
      const equals = item.indexOf("=");
      const id = item.slice(0, equals).trim();
      const rest = item.slice(equals + 1).trim();
      if (equals <= 0 || !isMachineId(id) || rest === "") {
        throw new Error(`${name} must be a list of <machine>=<value>, machine ids being [a-z0-9-]`);
      }
      return [id, rest];
    });
}

/**
 * The agent keys from `HAKO_AGENT_KEYS` (`mac=<key>,aws=<key>`) and the legacy `HAKO_AGENT_KEY`,
 * which is the Mac's. Both may be set; at least one key is needed, and no key may appear twice.
 */
export function agentKeysFrom(env: NodeJS.ProcessEnv): AgentKey[] {
  const keys: AgentKey[] = [];
  const legacy = env.HAKO_AGENT_KEY?.trim() ?? "";
  if (legacy !== "") keys.push({ machine: DEFAULT_MACHINE, key: legacy });
  for (const [machine, key] of parsePairs(env.HAKO_AGENT_KEYS ?? "", "HAKO_AGENT_KEYS")) {
    keys.push({ machine, key });
  }
  if (keys.length === 0) throw new Error("HAKO_AGENT_KEY or HAKO_AGENT_KEYS must be set");
  const seen = new Set<string>();
  for (const { machine, key } of keys) {
    if (key.length < AGENT_KEY_MIN) {
      throw new Error(`The agent key of ${machine} must be at least ${AGENT_KEY_MIN} characters`);
    }
    if (seen.has(key)) throw new Error("An agent key may be given to one machine only, once");
    seen.add(key);
  }
  return keys;
}

/** The machines the keys name, the Mac first, labelled by `HAKO_MACHINE_LABELS` or their id. */
export function machinesFrom(env: NodeJS.ProcessEnv, keys: AgentKey[]): MachineConfig[] {
  const labels = new Map(parsePairs(env.HAKO_MACHINE_LABELS ?? "", "HAKO_MACHINE_LABELS"));
  const ids = [DEFAULT_MACHINE, ...keys.map((key) => key.machine)];
  return [...new Set(ids)].map((id) => ({
    id,
    label: (labels.get(id) ?? defaultLabel(id)).slice(0, 40),
  }));
}

export function parseOrigins(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim().replace(/\/+$/, ""))
    .filter((item) => item.length > 0)
    .map((item) => new URL(item).origin);
}

function vapidKeysFrom(env: NodeJS.ProcessEnv): Config["vapidKeys"] {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() ?? "";
  const privateKey = env.VAPID_PRIVATE_KEY?.trim() ?? "";
  if (publicKey === "" && privateKey === "") return null;
  if (publicKey === "" || privateKey === "") {
    throw new Error("VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be set together, or not at all");
  }
  return { publicKey, privateKey };
}

function vapidSubjectFrom(env: NodeJS.ProcessEnv, ownerEmail: string): string {
  const subject = env.VAPID_SUBJECT?.trim() || `mailto:${ownerEmail}`;
  if (!/^(mailto:|https:\/\/)\S+$/.test(subject)) {
    throw new Error("VAPID_SUBJECT must be a mailto: or an https: address");
  }
  return subject;
}

function isIpAddress(hostname: string): boolean {
  return /^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.startsWith("[");
}

/**
 * Previews live on subdomains of `PREVIEW_DOMAIN`, or of the host of the first `PUBLIC_ORIGIN`, with
 * that origin's scheme and port. An IP address has no subdomains, so it means no previews.
 */
export function previewAddressingFrom(
  env: NodeJS.ProcessEnv,
  appOrigin: string,
): PreviewAddressing | null {
  const url = new URL(appOrigin);
  const domain = (env.PREVIEW_DOMAIN?.trim() || url.hostname)
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
  if (domain === "" || isIpAddress(domain) || !/^[a-z0-9.-]+$/.test(domain)) return null;
  // The preview cookie is set for the whole domain: one above the app's own host would hand it to
  // hosts that are not this relay's, and would make the app's host a name of a preview.
  const appHost = url.hostname.toLowerCase();
  if (domain !== appHost && !domain.endsWith(`.${appHost}`)) {
    throw new Error(
      `PREVIEW_DOMAIN must be ${appHost} or a domain under it, the host of the first PUBLIC_ORIGIN`,
    );
  }
  return { domain, scheme: url.protocol, port: url.port === "" ? "" : `:${url.port}` };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 8787);
  const origins = parseOrigins(env.PUBLIC_ORIGIN ?? `http://localhost:${port}`);
  if (origins.length === 0) throw new Error("PUBLIC_ORIGIN must list at least one origin");
  const ownerEmail = required(env, "HAKO_OWNER_EMAIL").toLowerCase();
  const agentKeys = agentKeysFrom(env);
  return {
    ownerEmail,
    initialPassword: env.HAKO_INITIAL_PASSWORD?.length ? env.HAKO_INITIAL_PASSWORD : null,
    agentKeys,
    machines: machinesFrom(env, agentKeys),
    sessionSecret: required(env, "HAKO_SESSION_SECRET", 24),
    origins,
    secureCookies: origins.every((origin) => origin.startsWith("https://")),
    dataDir: path.resolve(env.DATA_DIR ?? "./.data"),
    port,
    clientDir: path.resolve(env.CLIENT_DIR ?? "./dist"),
    vapidKeys: vapidKeysFrom(env),
    vapidSubject: vapidSubjectFrom(env, ownerEmail),
    previews: previewAddressingFrom(env, origins[0]),
  };
}
