// The app's one queue of transfers, tied to the connection: what the Mac can do, when it can be
// asked again, and the hooks the screens read both through.

import type { FsTransferInfo } from "@shared/protocol";
import { TRANSFER_CHUNK_BYTES, TRANSFER_MAX_BYTES } from "@shared/transfers";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { relay, RpcFailure } from "@/lib/connection";
import { useConnection } from "@/lib/hooks";
import { isOnline, MAC, useMachine } from "@/lib/machines";
import type { TransferLimits, UploadSource } from "./engine";
import { type Transfer, TransferQueue } from "./queue";

/** The largest piece this client sends or asks for, whatever the Mac offers. */
const CHUNK_CEILING = 4 * 1024 * 1024;

export type TransferSupport = {
  /** Whether the Hako on the Mac has the transfer methods; "unknown" until it has answered. */
  state: "unknown" | "yes" | "no";
  limits: TransferLimits;
};

const DEFAULT_LIMITS: TransferLimits = {
  maxBytes: TRANSFER_MAX_BYTES,
  chunkBytes: TRANSFER_CHUNK_BYTES,
};

const UNKNOWN: TransferSupport = { state: "unknown", limits: DEFAULT_LIMITS };

/** What each machine has said about moving files. */
const support = new Map<string, TransferSupport>();
const probing = new Set<string>();
const supportListeners = new Set<() => void>();

const supportOf = (machine: string): TransferSupport => support.get(machine) ?? UNKNOWN;

function setSupport(machine: string, next: TransferSupport): void {
  support.set(machine, next);
  for (const listener of supportListeners) listener();
}

const isUp = (machine: string) => isOnline(relay.getSnapshot(), machine);

/** Asks a machine once whether it moves files, and within which limits. */
function probe(machine: string): void {
  if (probing.has(machine) || supportOf(machine).state !== "unknown" || !isUp(machine)) return;
  probing.add(machine);
  relay
    .request<FsTransferInfo>("fs.transfer_info", {}, undefined, machine)
    .then(
      (info) => {
        const sane = (value: unknown) => typeof value === "number" && value >= 1;
        setSupport(machine, {
          state: "yes",
          limits: {
            maxBytes: sane(info?.max_bytes) ? info.max_bytes : TRANSFER_MAX_BYTES,
            chunkBytes: sane(info?.chunk_bytes)
              ? Math.min(Math.floor(info.chunk_bytes), CHUNK_CEILING)
              : TRANSFER_CHUNK_BYTES,
          },
        });
      },
      (error) => {
        // Any other failure says nothing about the app's age, and is asked again later.
        if (error instanceof RpcFailure && error.code === "not_supported") {
          setSupport(machine, { state: "no", limits: DEFAULT_LIMITS });
        }
      },
    )
    .finally(() => {
      probing.delete(machine);
    });
}

// Another app may be on the other end after a machine has been away.
const wasUp = new Map<string, boolean>();
relay.subscribe(() => {
  for (const machine of new Set([MAC, ...support.keys(), ...wasUp.keys()])) {
    const up = isUp(machine);
    if (up === (wasUp.get(machine) ?? false)) continue;
    wasUp.set(machine, up);
    if (!up && supportOf(machine).state !== "unknown") setSupport(machine, UNKNOWN);
    if (up && supportListeners.size > 0) probe(machine);
  }
});

function subscribeSupport(listener: () => void): () => void {
  supportListeners.add(listener);
  return () => supportListeners.delete(listener);
}

/**
 * What the machine of the screen has said about moving files. Asks, the first time a screen wants
 * to know.
 */
export function useTransferSupport(): TransferSupport {
  const machine = useMachine();
  const { link, agent } = useConnection();
  const online = link === "open" && agent?.online === true;
  const current = useSyncExternalStore(subscribeSupport, () => supportOf(machine));
  useEffect(() => {
    if (online) probe(machine);
  }, [online, current.state, machine]);
  return current;
}

function waitForMac(signal: AbortSignal, machine: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("cancelled"));
      return;
    }
    const done = (settle: () => void) => {
      stop();
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = () => done(() => reject(new Error("cancelled")));
    const stop = relay.subscribe(() => {
      if (isUp(machine)) done(resolve);
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (isUp(machine)) done(resolve);
  });
}

export const transfers = new TransferQueue({
  rpc: (method, params, timeoutMs) => relay.request(method, params, timeoutMs),
  rpcFor: (machine) => (method, params, timeoutMs) =>
    relay.request(method, params, timeoutMs, machine),
  waitForMac,
  limits: (machine) => supportOf(machine).limits,
});

/** The group of everything started from Files. A terminal's attachments have a group each. */
export const FILES_GROUP = "files";

export function attachGroup(sessionId: string): string {
  return `attach:${sessionId}`;
}

export function useTransfers(group: string): readonly Transfer[] {
  const all = useSyncExternalStore(transfers.subscribe, transfers.getSnapshot);
  return useMemo(() => all.filter((item) => item.group === group), [all, group]);
}

/** A picked file, or a picture drawn again, as something an upload can read piece by piece. */
export function sourceOf(blob: Blob): UploadSource {
  return {
    size: blob.size,
    read: async (start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer()),
  };
}

export function clearTransfers(): void {
  for (const item of transfers.getSnapshot()) transfers.drop(item.group);
  support.clear();
  for (const listener of supportListeners) listener();
}
