import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { NetworkInfo } from "@zkorp/spq-client";
import { initSignerSync, WalletKey, fundedKey, signTransfer } from "@zkorp/spq-wallet-core/signer";
import { createHandler, readTransaction, Buckets, type Config } from "./gateway.ts";

initSignerSync({ module: readFileSync(createRequire(import.meta.url).resolve("@zkorp/spq-wallet-core/signer.wasm")) });
const faucetKey = fundedKey({
  network_id: 1, scheme: "SLH-BLAKE2s-128s", block_interval_secs: 10,
  delay_params: { min_transfer_delay_seconds: 180, max_transfer_delay_seconds: 172_800 },
} as NetworkInfo, 254);
const userKey = WalletKey.fromSeed("SLH-BLAKE2s-128s", "0x" + "42".repeat(48));
const to = "0x" + "11".repeat(32);
const signed = (key: WalletKey, amount: string, price = "10", priority = "1", recipients = 1, nonce = 1) =>
  signTransfer(key, {
    network: 1, nonce, price, priority,
    transfers: Array.from({ length: recipients }, (_, i) => ({ recipient: "0x" + String(11 + i).repeat(32), amount })),
  }).raw;

async function start(over: Partial<Config> = {}) {
  const upstream: Array<{ url: string; body: string }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    upstream.push({ url: String(url), body: String(init?.body ?? "") });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), { status: 200 });
  }) as typeof fetch;
  let clock = 0;
  const cfg: Config = {
    nodeUrl: "http://node/v0",
    indexerUrl: "http://indexer",
    maxBodyBytes: 32768,
    maxBatch: 10,
    rate: { perSec: 10, burst: 40 },
    submit: { perMin: 6, burst: 3 },
    faucet: { perHour: 6, globalPerMin: 30, maxAmount: 1_000_000_000n, maxPriority: 10n },
    fundedAccounts: new Set([faucetKey.address]),
    allowOrigin: "*",
    ...over,
  };
  const tip = async () => ({ next_base_price: "5" });
  const server: Server = createServer(createHandler(cfg, fetchImpl, () => clock, tip));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const rpc = (body: unknown, ip = "1.1.1.1", headers: Record<string, string> = {}) =>
    fetch(`${base}/v0`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return { base, rpc, upstream, tick: (ms: number) => (clock += ms), close: () => server.close() };
}
const call = (method: string, params?: object, id = 1) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

test("readTransaction reads the sender and the amounts of a real signed transaction, canonical ones only", () => {
  const raw = signTransfer(faucetKey, {
    network: 1, nonce: 7, price: "10", priority: "1",
    transfers: [{ recipient: to, amount: "1000" }, { recipient: "0x" + "22".repeat(32), amount: (1n << 100n).toString() }],
  }).raw;
  const s = readTransaction(raw)!;
  assert.equal(s.sender, faucetKey.address);
  assert.deepEqual(s.transfers.map((t) => t.amount), ["1000", (1n << 100n).toString()]);
  assert.equal(s.price, "10");
  assert.equal(s.priority, "1");
  assert.equal(readTransaction("0xdeadbeef"), null);
  assert.equal(readTransaction(raw + "00"), null); // trailing bytes
});

test("a funded account sends transfers alone: no config change, no alert, and its first one is priced with its declaration", async () => {
  const g = await start();
  const act = (action: object) =>
    JSON.parse(faucetKey.signAction(JSON.stringify({ network: 1, nonce: 1, price: "10", priority: "1", signerSet: "owner", action }))).raw;
  const alert = await g.rpc(call("spq_submitTransaction", { transaction: act({ kind: "alert", level: 1 }) }), "7.7.7.1");
  assert.equal(alert.status, 403);
  const change = await g.rpc(call("spq_submitTransaction", { transaction: act({ kind: "changeDefinition", change: { transferDelaySeconds: 600 } }) }), "7.7.7.2");
  assert.equal(change.status, 403);
  assert.equal(g.upstream.length, 0);
  // 5,232 gas more than a later transfer: (59 + 32) x 16 for the declaration's bytes, 59 x 64 to store the definition.
  const most = 1_000_000_000 - 931_760;
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, String(most), "10", "1", 1, 0) }), "7.7.7.3")).status, 403);
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, String(most - 52_320), "10", "1", 1, 0) }), "7.7.7.4")).status, 200);
  g.close();
});

test("only the six methods pass, and only POST /v0", async () => {
  const g = await start();
  assert.equal((await g.rpc(call("spq_getTip"))).status, 200);
  const bad = await g.rpc(call("admin_stop"));
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, -32601);
  assert.equal((await fetch(`${g.base}/v0`)).status, 405);
  assert.equal((await fetch(`${g.base}/metrics`)).status, 404);
  assert.equal((await fetch(`${g.base}/health`)).status, 200);
  assert.equal(g.upstream.length, 1);
  g.close();
});

test("batches, body size, content type and malformed requests are bounded", async () => {
  const g = await start();
  assert.equal((await g.rpc(Array.from({ length: 11 }, (_, i) => call("spq_getTip", undefined, i)))).status, 400);
  assert.equal((await g.rpc(Array.from({ length: 10 }, (_, i) => call("spq_getTip", undefined, i)))).status, 200);
  assert.equal((await g.rpc([])).status, 400);
  assert.equal((await g.rpc("x".repeat(40_000))).status, 413);
  assert.equal((await g.rpc("{not json")).status, 400);
  assert.equal((await g.rpc(call("spq_getAccount", ["0x"] as unknown as object))).status, 400);
  assert.equal((await g.rpc(call("spq_getTip"), "1.1.1.1", { "content-type": "text/plain" })).status, 415);
  g.close();
});

test("requests are rate limited per client IP", async () => {
  const g = await start({ rate: { perSec: 1, burst: 3 } });
  for (let i = 0; i < 3; i++) assert.equal((await g.rpc(call("spq_getTip"), "2.2.2.2")).status, 200);
  assert.equal((await g.rpc(call("spq_getTip"), "2.2.2.2")).status, 429);
  assert.equal((await g.rpc(call("spq_getTip"), "3.3.3.3")).status, 200);
  g.tick(1000);
  assert.equal((await g.rpc(call("spq_getTip"), "2.2.2.2")).status, 200);
  g.close();
});

test("submissions are limited more strictly than reads", async () => {
  const g = await start();
  const tx = signed(userKey, "5");
  for (let i = 0; i < 3; i++) assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: tx }), "4.4.4.4")).status, 200);
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: tx }), "4.4.4.4")).status, 429);
  assert.equal((await g.rpc(call("spq_getTip"), "4.4.4.4")).status, 200);
  g.close();
});

test("faucet transactions are capped in amount and rate", async () => {
  const g = await start();
  const big = await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1000000001") }), "5.5.5.5");
  assert.equal(big.status, 403);
  // amount + worst-case gas (93,176: a new record and a wait) x price (10) must fit the cap.
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, String(1_000_000_000 - 931_760 + 1)) }), "5.5.5.5")).status, 403);
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, String(1_000_000_000 - 931_760)) }), "5.5.5.5")).status, 200);
  g.tick(20_000); // past the submission limit (3 in a burst), not the faucet's
  const limited = await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1") }), "5.5.5.5");
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error.message, /^faucet:/);
  // The wallet tells the visitor when to come back, from a header the browser may read cross-origin.
  assert.equal(limited.headers.get("retry-after"), "580");
  assert.match(String(limited.headers.get("access-control-expose-headers")), /retry-after/);
  g.tick(600_000); // 6 per hour
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1") }), "5.5.5.5")).status, 200);
  g.close();
});

test("only listed indexer routes are forwarded, GET only", async () => {
  const g = await start();
  const addr = "0x" + "ab".repeat(32);
  assert.equal((await fetch(`${g.base}/api/account/${addr}?limit=20`)).status, 200);
  assert.equal(g.upstream.at(-1)!.url, `http://indexer/api/account/${addr}?limit=20`);
  assert.equal((await fetch(`${g.base}/api/account/${addr}?evil=1`)).status, 400);
  assert.equal((await fetch(`${g.base}/api/account/../../etc`)).status, 404);
  assert.equal((await fetch(`${g.base}/api/admin`)).status, 404);
  assert.equal((await fetch(`${g.base}/api/status`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 404);
  g.close();
});

test("buckets stay bounded in memory", () => {
  let t = 0;
  const b = new Buckets(1, 1 / 1000, () => t, 3);
  for (const k of ["a", "b", "c"]) assert.ok(b.take(k));
  assert.equal(b.take("d"), false); // full of active clients: shed
  t += 5000; // all refilled: swept on the next new key
  assert.ok(b.take("d"));
});

test("regression: a funded account cannot be drained through fees", async () => {
  const g = await start();
  // The review's attack: send 1 unit with a price that turns the whole balance into fees.
  const drain = await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1", "13689628737") }), "6.6.6.1");
  assert.equal(drain.status, 403);
  assert.match((await drain.json()).error.message, /price above twice the base price/);
  // Priority, several recipients and a price over 2x the base (5) are refused too; nothing reached the node.
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1", "10", "11") }), "6.6.6.2")).status, 403);
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1", "10", "1", 2) }), "6.6.6.3")).status, 403);
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1", "11") }), "6.6.6.4")).status, 403);
  assert.equal(g.upstream.length, 0);
  // Other senders are not faucet-checked.
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(userKey, "1", "13689628737") }), "6.6.6.5")).status, 200);
  g.close();
});

test("regression: IPv6 clients share one budget per /64", async () => {
  const g = await start();
  const a = (i: number) => `2001:db8:1:2::${i.toString(16)}`;
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1") }), a(1))).status, 200);
  for (let i = 2; i < 10; i++) assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1") }), a(i))).status, 429, a(i));
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1") }), "2001:db8:1:3::1")).status, 200);
  g.close();
});

test("regression: one attacker's many /64s share a global faucet budget", async () => {
  const g = await start({ faucet: { perHour: 6, globalPerMin: 30, maxAmount: 1_000_000_000n, maxPriority: 10n } });
  const codes: number[] = [];
  // 40 different /64s of one /48, each with its own per-client budget.
  for (let i = 0; i < 40; i++) {
    codes.push((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1") }), `2001:db8:7:${i.toString(16)}::1`)).status);
  }
  assert.equal(codes.filter((c) => c === 200).length, 30);
  assert.ok(codes.slice(30).every((c) => c === 429));
  g.tick(60_000); // the global budget refills over a minute
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1") }), "2001:db8:7:ff::1")).status, 200);
  // Ordinary transactions are not counted against the faucet.
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(userKey, "1") }), "2001:db8:8::1")).status, 200);
  g.close();
});

test("regression: a submission the gateway cannot read is refused, not forwarded", async () => {
  const g = await start();
  const good = signed(faucetKey, "1");
  const bad = [
    { transaction: "0xzz" + good.slice(4) },     // not hex
    { transaction: good.slice(2) },               // no 0x
    { transaction: good + "0" },                  // odd length
    { transaction: good.slice(0, 100) },          // truncated
    { transaction: 42 },                          // not a string
    { transaction: [good] },                      // array
    { tx: good },                                 // wrong key
    {},
  ];
  for (const [i, params] of bad.entries()) {
    const r = await g.rpc(call("spq_submitTransaction", params), `198.51.100.${i + 1}`);
    assert.equal(r.status, 400, JSON.stringify(params).slice(0, 40));
  }
  assert.equal(g.upstream.length, 0);
  g.close();
});

test("regression: a duplicate JSON key reaches the node only as the value the gateway checked", async () => {
  const g = await start();
  const checked = signed(userKey, "1");
  const hidden = signed(faucetKey, "1", "13689628737"); // would be refused as a faucet payment
  // The gateway's JSON.parse keeps the last "transaction"; a parser keeping the first would see the drain.
  const raw = `{"jsonrpc":"2.0","id":1,"method":"spq_submitTransaction","params":{"transaction":"${hidden}","transaction":"${checked}"}}`;
  assert.equal((await g.rpc(raw, "203.0.113.77")).status, 200);
  const sent = g.upstream.at(-1)!.body;
  assert.ok(!sent.includes(hidden.slice(2, 200)), "the unchecked duplicate was forwarded");
  assert.deepEqual(JSON.parse(sent), { jsonrpc: "2.0", id: 1, method: "spq_submitTransaction", params: { transaction: checked } });
  g.close();
});
