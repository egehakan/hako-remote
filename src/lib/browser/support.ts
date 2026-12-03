// Whether the Hako on the Mac has the Mac browser, which browser each preview is shown in, and the
// device a viewport choice makes the Mac's browser pretend to be.

import type { BrowserViewport } from "@shared/browser";
import { useEffect, useSyncExternalStore } from "react";
import { relay, RpcFailure } from "@/lib/connection";
import { useConnection } from "@/lib/hooks";
import { isOnline, MAC, useMachine } from "@/lib/machines";
import { fitSize, type ViewChoice, viewportSize } from "@/lib/previews/viewports";
import { isTouchDevice } from "@/lib/terminal/prefs";

export type MacBrowserSupport = "unknown" | "yes" | "no";

/** What each machine has said; only the Mac has a browser so far, the others say `not_supported`. */
const support = new Map<string, MacBrowserSupport>();
const probing = new Set<string>();
const listeners = new Set<() => void>();
const get = (machine: string): MacBrowserSupport => support.get(machine) ?? "unknown";

function setSupport(machine: string, next: MacBrowserSupport): void {
  if (next === get(machine)) return;
  support.set(machine, next);
  for (const listener of listeners) listener();
}

/** `browser.open` with an address that is not one: `bad_request` from an app that has it. */
function probe(machine: string): void {
  if (probing.has(machine) || get(machine) !== "unknown") return;
  if (!isOnline(relay.getSnapshot(), machine)) return;
  probing.add(machine);
  relay
    .request(
      "browser.open",
      {
        url: "?",
        viewport: { width: 400, height: 400, scale: 1, mobile: false, touch: false },
      },
      undefined,
      machine,
    )
    .then(
      // An answer at all is a browser, if one that took "?" as an address: close what it opened.
      (result) => {
        const bid = (result as { bid?: unknown } | null)?.bid;
        if (typeof bid === "number") {
          void relay.request("browser.close", { bid }, undefined, machine).catch(() => {});
        }
        setSupport(machine, "yes");
      },
      (error: unknown) => {
        if (!(error instanceof RpcFailure)) return;
        if (error.code === "not_supported") setSupport(machine, "no");
        else if (error.code === "bad_request") setSupport(machine, "yes");
      },
    )
    .finally(() => {
      probing.delete(machine);
    });
}

const wasUp = new Map<string, boolean>();
relay.subscribe(() => {
  const snapshot = relay.getSnapshot();
  for (const machine of new Set([...support.keys(), ...wasUp.keys(), MAC])) {
    const up = isOnline(snapshot, machine);
    if (up === (wasUp.get(machine) ?? false)) continue;
    wasUp.set(machine, up);
    // Another app may answer once the machine is back.
    if (!up) setSupport(machine, "unknown");
    else if (listeners.size > 0) probe(machine);
  }
});

/** Whether the machine of the screen (`useMachine`) has a browser to show previews in. */
export function useMacBrowserSupport(): MacBrowserSupport {
  const machine = useMachine();
  const { link, agent } = useConnection();
  const online = link === "open" && agent?.online === true;
  const current = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => get(machine),
  );
  useEffect(() => {
    if (online) probe(machine);
  }, [online, current, machine]);
  return current;
}

/** Records what a session learned the hard way, so the next screen does not ask again. */
export function noteMacBrowserSupport(value: "yes" | "no", machine: string = MAC): void {
  setSupport(machine, value);
}

// The browser a preview is shown in

export type ViewerMode = "mac" | "phone";

const modeKey = (previewId: string) => `hako.preview.mode.${previewId}`;

export function readMode(previewId: string): ViewerMode {
  try {
    return localStorage.getItem(modeKey(previewId)) === "phone" ? "phone" : "mac";
  } catch {
    return "mac";
  }
}

export function writeMode(previewId: string, mode: ViewerMode): void {
  try {
    localStorage.setItem(modeKey(previewId), mode);
  } catch {
    // Private browsing: the choice lasts as long as the page.
  }
}

// The device

/** Pixel ratios of the preset devices; computers get 1 to keep their larger pictures light. */
const SCALES: Record<string, number> = {
  "iphone-se": 2,
  "iphone-15": 3,
  "iphone-16-pro-max": 3,
  "pixel-8": 2.625,
  "ipad-mini": 2,
  "ipad-air": 2,
  laptop: 1,
  desktop: 1,
  "desktop-hd": 1,
};

const TOUCH_PRESETS = new Set([
  "iphone-se",
  "iphone-15",
  "iphone-16-pro-max",
  "pixel-8",
  "ipad-mini",
  "ipad-air",
]);

/** Below this width a custom size is taken for a phone or a tablet. */
const CUSTOM_TOUCH_BELOW = 800;

/**
 * The device the Mac's browser pretends to be for a choice. Fit is this screen: the space there is
 * on it (turned a quarter when rotated), its own pixel ratio, and touch when it is a touch device.
 * No user agent is given: the Mac's Chrome keeps its own, which Google's sign-in expects.
 */
export function deviceFor(
  choice: ViewChoice,
  space: { width: number; height: number },
): BrowserViewport {
  const size = viewportSize(choice);
  if (size === null) {
    const touch = isTouchDevice();
    return {
      ...fitSize(choice, space),
      scale: Math.min(3, Math.max(1, Math.round((window.devicePixelRatio || 1) * 100) / 100)),
      mobile: touch,
      touch,
    };
  }
  const touch =
    choice.viewport === "custom"
      ? Math.min(size.width, size.height) < CUSTOM_TOUCH_BELOW
      : TOUCH_PRESETS.has(choice.viewport);
  const scale = choice.viewport === "custom" ? (touch ? 2 : 1) : (SCALES[choice.viewport] ?? 1);
  return { width: size.width, height: size.height, scale, mobile: touch, touch };
}
