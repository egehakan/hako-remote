// Ids of the AWS agent: terminal sessions are tmux sessions named after a UUID, which is also the
// protocol's session id and the tab id, so they are unique across every machine of the relay.

import { randomUUID } from "node:crypto";
import { isPreviewId, PREVIEW_ID_MAX } from "../shared/previews.ts";

export const SESSION_PREFIX = "hako-";
/** What preview ids of this agent start with, so that the relay's preview addresses stay unique. */
export const PREVIEW_PREFIX = "aws-";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function newId(): string {
  return randomUUID();
}

/** A lower-case UUID, the only form of id this agent hands out. */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function sessionName(id: string): string {
  return `${SESSION_PREFIX}${id}`;
}

/**
 * The session id a tmux session name stands for: the UUID of `hako-<uuid>`, or null for a name
 * that is not one of ours or not in that form.
 */
export function sessionIdOf(name: string): string | null {
  if (!name.startsWith(SESSION_PREFIX)) return null;
  const id = name.slice(SESSION_PREFIX.length);
  return isUuid(id) ? id : null;
}

/** Whether a tmux session name is ours at all, UUID or not (the others get adopted under one). */
export function isHakoSessionName(name: string): boolean {
  return name.startsWith(SESSION_PREFIX) && name.length > SESSION_PREFIX.length;
}

/** The protocol id of a preview whose request named `id`, or null when it cannot be one. */
export function previewProtocolId(id: string): string | null {
  const prefixed = id.startsWith(PREVIEW_PREFIX) ? id : `${PREVIEW_PREFIX}${id}`;
  return prefixed.length <= PREVIEW_ID_MAX && isPreviewId(prefixed) ? prefixed : null;
}
