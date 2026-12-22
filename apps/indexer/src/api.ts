import type { DatabaseSync } from "node:sqlite";
import * as q from "./queries.ts";

const HASH = /^0x[0-9a-f]{64}$/;
const HEIGHT = /^\d{1,12}$/;
export const MAX_LIMIT = 100;

/** A page size in 1..MAX_LIMIT, the default when absent; null when malformed. */
export function limitOf(u: URL, d = 20): number | null {
  const s = u.searchParams.get("limit");
  if (s === null) return d;
  return /^\d{1,6}$/.test(s) && +s >= 1 ? Math.min(+s, MAX_LIMIT) : null;
}

/** An optional height cursor; null when malformed. */
export function beforeOf(u: URL): number | undefined | null {
  const s = u.searchParams.get("before");
  if (s === null) return undefined;
  return HEIGHT.test(s) ? +s : null;
}

/**
 * The read-only HTTP API: GET only, every identifier validated before it reaches a query, and
 * every query parameterized (queries.ts) with a bounded page.
 */
export function route(db: DatabaseSync, method: string, url: URL): { status: number; body: unknown } {
  if (method !== "GET") return { status: 405, body: { error: "GET only" } };
  const [, api, name, id, ...rest] = url.pathname.split("/");
  if (api !== "api" || rest.length) return { status: 404, body: null };
  const limit = limitOf(url, name === "account" ? 50 : 20);
  const before = beforeOf(url);
  if (limit === null || before === null) return { status: 400, body: { error: "bad limit or before" } };
  const key = id?.toLowerCase();
  let body: unknown = undefined;
  if (name === "status" && !id) body = q.status(db);
  else if (name === "blocks" && !id) body = q.latestBlocks(db, limit, before);
  else if (name === "block" && key && (HASH.test(key) || HEIGHT.test(key))) body = q.block(db, key);
  else if (name === "tx" && key && HASH.test(key)) body = q.transaction(db, key);
  else if (name === "new-recipients" && key && HASH.test(key)) body = q.newRecipients(db, key); // for apps/watchtower: not a public route of the gateway
  else if (name === "account" && key && HASH.test(key)) body = q.account(db, key, limit, before);
  else if (name === "reorgs" && !id) body = q.reorgs(db, limit);
  else if (name === "delayed" && !id) {
    const state = url.searchParams.get("state") ?? undefined;
    const after = url.searchParams.get("after") ?? undefined;
    if (state !== undefined && !(q.DELAYED_STATES as readonly string[]).includes(state)) return { status: 400, body: { error: "bad state" } };
    if (after !== undefined && !(state === "waiting" ? /^\d{1,16}:0x[0-9a-f]{64}$/ : /^\d{1,12}:\d{1,6}$/).test(after)) return { status: 400, body: { error: "bad after" } };
    const sender = url.searchParams.get("sender")?.toLowerCase();
    if (sender !== undefined && !HASH.test(sender)) return { status: 400, body: { error: "bad sender" } };
    body = q.delayedTransfers(db, state as (typeof q.DELAYED_STATES)[number] | undefined, limit, after, sender);
  }
  else if (name === "search" && !id) {
    const s = url.searchParams.get("q") ?? "";
    if (s.length > 80) return { status: 400, body: { error: "query too long" } };
    body = q.search(db, s);
  }
  // null (nothing found) and an unknown route are both 404, so a client never mistakes the error body for data.
  return body == null ? { status: 404, body: null } : { status: 200, body };
}
