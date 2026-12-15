/**
 * The only public entry to the node and the indexer. Behind cloudflared, on the internal network.
 *
 * - POST /v0: JSON-RPC to the node, the six spq_* methods only, a bounded body and batch,
 *   rate limited per client IP, spq_submitTransaction more strictly, and transactions sent from
 *   the devnet's funded (public-key) accounts capped as a faucet.
 * - GET /api/...: a fixed list of read-only indexer routes, for the wallet's history.
 * Anything else is 404. The node's other ports (P2P, metrics) are never reachable from here.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Buckets, clientKey } from "@zkorp/spq-client/ratelimit";
import { GAS, txGas } from "@zkorp/spq-client";
import { decode, type TransactionView } from "@zkorp/spq-wallet-core/signer";

export { Buckets };

export const METHODS = new Set([
  "spq_getNetwork",
  "spq_getTip",
  "spq_getAccount",
  "spq_getBlock",
  "spq_getTransactionStatus",
  "spq_submitTransaction",
]);

export interface Config {
  nodeUrl: string;
  indexerUrl: string;
  /** Largest request body: one ~8 KB transaction is ~16 KB of hex. */
  maxBodyBytes: number;
  maxBatch: number;
  /** Requests per client per second (sustained) and burst. */
  rate: { perSec: number; burst: number };
  /** Submissions per client per minute (sustained) and burst. */
  submit: { perMin: number; burst: number };
  /** Faucet: transactions from funded accounts, per client per hour, and the most one may move. */
  /** perHour is per client; globalPerMin bounds all clients together (one attacker may hold many /64s). */
  faucet: { perHour: number; globalPerMin: number; maxAmount: bigint; maxPriority: bigint };
  /** Addresses of the devnet's funded accounts (their keys are public by design). */
  fundedAccounts: Set<string>;
  allowOrigin: string;
}

/** The transaction `hex` encodes, read by the node's own decoder, or null if it is not a canonical one. */
export function readTransaction(hex: string): TransactionView | null {
  try {
    return decode(hex);
  } catch {
    return null;
  }
}

/**
 * Why a transaction from a funded (public-key) account is not an acceptable faucet payment, or
 * null. The keys are public, so the gateway bounds everything the sender can lose, fees included:
 * one transfer signed by the account alone, no config change (it could lock the account), no alert
 * (three funded accounts are the devnet's watchtowers), a price near the base price, a small
 * priority, and amount + worst-case gas × price under the cap. A first transaction carries the
 * account's declaration, which the node holds to the sender's address: it is allowed, and priced.
 */
export function faucetRefusal(t: TransactionView, nextBasePrice: bigint, cfg: Config["faucet"]): string | null {
  if (t.action !== "transfers" || t.transfers.length !== 1 || t.signerSet !== "owner") return "one transfer, signed by the account alone";
  const amount = BigInt(t.transfers[0].amount);
  const price = BigInt(t.price);
  if (amount > cfg.maxAmount) return `at most ${cfg.maxAmount} per transaction`;
  if (price > 2n * nextBasePrice) return "price above twice the base price";
  if (BigInt(t.priority) > cfg.maxPriority) return `priority above ${cfg.maxPriority}`;
  const definitionBytes = t.declaration ? t.declaration.declarationBytes - GAS.saltBytes : 0;
  const maxGas = BigInt(txGas({ action: "transfers", transfers: 1, definitionBytes, signatures: 1, delayed: true }, 1));
  if (amount + maxGas * price > cfg.maxAmount) return `amount plus fees above ${cfg.maxAmount}`;
  return null;
}

const INDEXER_ROUTE = /^\/api\/(status|blocks|reorgs|search|block\/(\d{1,12}|0x[0-9a-f]{64})|tx\/0x[0-9a-f]{64}|account\/0x[0-9a-f]{64})$/;
const INDEXER_QUERY = new Set(["limit", "before", "q"]);

export function createHandler(
  cfg: Config,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
  tip: () => Promise<{ next_base_price: string }> = () => Promise.reject(new Error("no node")),
) {
  // The base price moves at most once a block: a two-second cache keeps faucet checks off the node.
  let cached = { at: -Infinity, price: 0n };
  const basePrice = async () => {
    if (now() - cached.at > 2000) cached = { at: now(), price: BigInt((await tip()).next_base_price) };
    return cached.price;
  };
  const general = new Buckets(cfg.rate.burst, cfg.rate.perSec / 1000, now);
  const submits = new Buckets(cfg.submit.burst, cfg.submit.perMin / 60_000, now);
  const faucet = new Buckets(1, cfg.faucet.perHour / 3_600_000, now);
  const faucetAll = new Buckets(cfg.faucet.globalPerMin, cfg.faucet.globalPerMin / 60_000, now);

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    // cloudflared sets CF-Connecting-IP; nothing else can reach this port (internal network only).
    const client = clientKey(String(req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress ?? "?"));
    const url = new URL(req.url ?? "/", "http://gateway");
    const send = (status: number, body: unknown, extra: Record<string, string> = {}) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "access-control-allow-origin": cfg.allowOrigin,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "access-control-expose-headers": "retry-after",
        ...extra,
      });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    const rpcError = (status: number, code: number, message: string, id: unknown = null, extra: Record<string, string> = {}) =>
      send(status, { jsonrpc: "2.0", id, error: { code, message } }, extra);
    const retryAfter = (ms: number) => ({ "retry-after": String(Math.max(1, Math.ceil(ms / 1000))) });

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": cfg.allowOrigin,
        "access-control-allow-methods": "POST, GET",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "600",
      });
      return res.end();
    }
    if (url.pathname === "/health" && req.method === "GET") return send(200, { status: "ok" });
    if (!general.take(client)) return rpcError(429, -32005, "rate limited", null);

    if (req.method === "GET" && INDEXER_ROUTE.test(url.pathname)) {
      for (const k of url.searchParams.keys()) if (!INDEXER_QUERY.has(k)) return send(400, { error: "bad query" });
      if ((url.searchParams.get("q") ?? "").length > 80) return send(400, { error: "bad query" });
      try {
        const r = await fetchImpl(`${cfg.indexerUrl}${url.pathname}${url.search}`, { signal: AbortSignal.timeout(10_000) });
        return send(r.status, await r.text());
      } catch {
        return send(502, { error: "indexer unavailable" });
      }
    }
    if (url.pathname !== "/v0") return send(404, { error: "not found" });
    if (req.method !== "POST") return send(405, { error: "POST only" }, { allow: "POST" });
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return rpcError(415, -32600, "content-type must be application/json");
    const declared = Number(req.headers["content-length"] ?? NaN);
    if (declared > cfg.maxBodyBytes) return rpcError(413, -32600, "body too large");

    let body: string;
    try {
      body = await readBody(req, cfg.maxBodyBytes);
    } catch {
      return rpcError(413, -32600, "body too large");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return rpcError(400, -32700, "parse error");
    }
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    if (calls.length === 0 || calls.length > cfg.maxBatch) return rpcError(400, -32600, `batch must hold 1 to ${cfg.maxBatch} calls`);
    for (const c of calls) {
      const call = c as Record<string, unknown>;
      if (typeof call !== "object" || call === null || call.jsonrpc !== "2.0") return rpcError(400, -32600, "invalid request");
      if (typeof call.method !== "string" || !METHODS.has(call.method)) return rpcError(400, -32601, "method not allowed", call.id ?? null);
      if (call.params !== undefined && (typeof call.params !== "object" || call.params === null || Array.isArray(call.params))) {
        return rpcError(400, -32602, "params must be an object", call.id ?? null);
      }
    }
    const submitted = calls.filter((c) => (c as { method: string }).method === "spq_submitTransaction");
    if (submitted.length && !submits.take(client, submitted.length)) return rpcError(429, -32005, "too many submissions, slow down");
    for (const c of submitted) {
      const tx = (c as { params?: { transaction?: unknown } }).params?.transaction;
      const sum = typeof tx === "string" ? readTransaction(tx) : null;
      // Refuse what cannot be read rather than forward it unchecked: the faucet rules must not
      // depend on the node rejecting every malformed variant.
      if (!sum) return rpcError(400, -32602, "transaction must be a canonical 0x-hex transaction");
      if (cfg.fundedAccounts.has(sum.sender)) {
        let base: bigint;
        try {
          base = await basePrice();
        } catch {
          return rpcError(502, -32603, "node unavailable");
        }
        const why = faucetRefusal(sum, base, cfg.faucet);
        if (why) return rpcError(403, -32006, `faucet: ${why}`);
        if (!faucetAll.take("*")) return rpcError(429, -32005, "faucet: busy, try again in a minute", null, retryAfter(faucetAll.waitMs("*")));
        if (!faucet.take(client)) return rpcError(429, -32005, "faucet: one transaction per client per period", null, retryAfter(faucet.waitMs(client)));
      }
    }
    try {
      const r = await fetchImpl(cfg.nodeUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // Forward what was checked, not the raw bytes: a duplicate JSON key the node might read
        // differently from the gateway cannot slip past the faucet checks (M8).
        body: JSON.stringify(parsed),
        signal: AbortSignal.timeout(15_000),
      });
      return send(r.status, await r.text());
    } catch {
      return rpcError(502, -32603, "node unavailable");
    }
  };
}

function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
