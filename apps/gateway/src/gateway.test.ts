import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect, type AddressInfo } from "node:net";
import type { NetworkInfo } from "@zkorp/spq-client";
import { initSignerSync, WalletKey, fundedKey, signTransfer } from "@zkorp/spq-wallet-core/signer";
import { createGatewayServer, createHandler, readTransaction, Buckets, type Config } from "./gateway.ts";

initSignerSync({ module: readFileSync(createRequire(import.meta.url).resolve("@zkorp/spq-wallet-core/signer.wasm")) });
const faucetKey = fundedKey({
  network_id: 1, schemes: [2], block_interval_secs: 10,
  delay_params: { min_transfer_delay_seconds: 180, max_transfer_delay_seconds: 172_800 },
} as NetworkInfo, 254);
const userKey = WalletKey.fromSeed("SLH-BLAKE2s-128s", "0x" + "42".repeat(48));
const to = "0x" + "11".repeat(32);
const signed = (key: WalletKey, amount: string, price = "10", priority = "1", recipients = 1, nonce = 1) =>
  signTransfer(key, {
    network: 1, nonce, price, priority,
    transfers: Array.from({ length: recipients }, (_, i) => ({ recipient: "0x" + String(11 + i).repeat(32), amount })),
  }).raw;

async function start(over: Partial<Config> = {}, answer = async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), { status: 200 })) {
  const upstream: Array<{ url: string; body: string }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    upstream.push({ url: String(url), body: String(init?.body ?? "") });
    return answer();
  }) as typeof fetch;
  let clock = 0;
  const cfg: Config = {
    nodeUrl: "http://node/v0",
    indexerUrl: "http://indexer",
    maxBodyBytes: 32768,
    maxBatch: 10,
    inFlight: { total: 64, blocks: 6, blocksPerClient: 2 },
    rate: { perSec: 10, burst: 40 },
    submit: { perMin: 6, burst: 3 },
    faucet: { perHour: 6, globalPerMin: 30, maxAmount: 1_000_000_000n, maxPriority: 10n },
    fundedAccounts: new Set([faucetKey.address]),
    allowOrigin: "*",
    ...over,
  };
  const tip = async () => ({ next_base_price: "5" });
  const server = createGatewayServer(createHandler(cfg, fetchImpl, () => clock, tip));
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

test("a funded account sends transfers alone: no config change, no alert, no metadata, and its first one costs what the others do", async () => {
  const g = await start();
  const act = (action: object, metadata?: string) =>
    JSON.parse(faucetKey.signAction(JSON.stringify({ network: 1, nonce: 1, price: "10", priority: "1", signerSet: "owner", action, metadata }))).raw;
  const alert = await g.rpc(call("spq_submitTransaction", { transaction: act({ kind: "alert", level: 1 }) }), "7.7.7.1");
  assert.equal(alert.status, 403);
  const change = await g.rpc(call("spq_submitTransaction", { transaction: act({ kind: "changeDefinition", change: { transferDelaySeconds: 600 } }) }), "7.7.7.2");
  assert.equal(change.status, 403);
  const tagged = act({ kind: "transfers", transfers: [{ recipient: to, amount: "5" }] }, "0x" + "01".repeat(32));
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: tagged }), "7.7.7.5")).status, 403);
  assert.equal(g.upstream.length, 0);
  const most = 1_000_000_000 - 931_280;
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, String(most + 1), "10", "1", 1, 0) }), "7.7.7.3")).status, 403);
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, String(most), "10", "1", 1, 0) }), "7.7.7.4")).status, 200);
  g.close();
});

test("until the funded accounts are known, reads are answered and no transaction passes", async () => {
  const g = await start({ fundedAccounts: null });
  assert.equal((await g.rpc(call("spq_getTip"))).status, 200);
  for (const key of [userKey, faucetKey]) {
    const r = await g.rpc([call("spq_getTip"), call("spq_submitTransaction", { transaction: signed(key, "5") })]);
    assert.equal(r.status, 503);
    assert.ok(Number(r.headers.get("retry-after")) > 0);
    assert.match((await r.json()).error.message, /starting/);
  }
  assert.equal(g.upstream.length, 1);
  assert.equal((await (await fetch(`${g.base}/health`)).json()).submissions, false);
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
  // amount + worst-case gas (93,128: a new record and a wait) x price (10) must fit the cap.
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, String(1_000_000_000 - 931_280 + 1)) }), "5.5.5.5")).status, 403);
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, String(1_000_000_000 - 931_280)) }), "5.5.5.5")).status, 200);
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

/** Answers that start, then wait for `finish`: what a large block and a slow reader look like from here. */
function slowAnswers() {
  const open: ReadableStreamDefaultController<Uint8Array>[] = [];
  const bytes = (s: string) => new TextEncoder().encode(s);
  return {
    answer: async () => new Response(new ReadableStream<Uint8Array>({ start: (c) => { open.push(c); c.enqueue(bytes('{"part":1,')); } }), { status: 200 }),
    finish: () => { for (const c of open.splice(0)) { c.enqueue(bytes('"rest":2}')); c.close(); } },
  };
}
const readBlock = (id = 1) => call("spq_getBlock", { block_id: 7, bodies: true, releases: true }, id);

test("an answer is passed on as it comes, not held until it is whole", { timeout: 10_000 }, async () => {
  const slow = slowAnswers();
  const g = await start({}, slow.answer);
  const reader = (await g.rpc(readBlock())).body!.getReader(); // the old gateway answers nothing before the end
  assert.equal(new TextDecoder().decode((await reader.read()).value), '{"part":1,');
  slow.finish();
  assert.equal(new TextDecoder().decode((await reader.read()).value), '"rest":2}');
  g.close();
});

test("block reads are bounded in flight, per client and in all, and do not hold back the other calls", { timeout: 10_000 }, async () => {
  const slow = slowAnswers();
  const g = await start({ inFlight: { total: 64, blocks: 3, blocksPerClient: 2 } }, slow.answer);
  const held = [await g.rpc(readBlock(), "1.0.0.1"), await g.rpc(readBlock(), "1.0.0.1")];
  const third = await g.rpc(readBlock(), "1.0.0.1");
  assert.equal(third.status, 503);
  assert.equal(third.headers.get("retry-after"), "1");
  held.push(await g.rpc(readBlock(), "1.0.0.2"));
  assert.equal((await g.rpc(readBlock(), "1.0.0.3")).status, 503); // full, whoever asks
  assert.equal((await fetch(`${g.base}/api/block/7`, { headers: { "cf-connecting-ip": "1.0.0.3" } })).status, 503); // the same lists, from the indexer
  const tip = await g.rpc(call("spq_getTip"), "1.0.0.1");
  assert.equal(tip.status, 200);
  slow.finish();
  await Promise.all([...held, tip].map((r) => r.text()));
  const after = await g.rpc(readBlock(), "1.0.0.1"); // the places are given back
  assert.equal(after.status, 200);
  slow.finish();
  await after.text();
  g.close();
});

test("a reader that leaves gives its place back", { timeout: 10_000 }, async () => {
  const g = await start({ inFlight: { total: 64, blocks: 1, blocksPerClient: 1 } }, slowAnswers().answer);
  const gone = new AbortController();
  const r = await fetch(`${g.base}/v0`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(readBlock()), signal: gone.signal });
  assert.equal(r.status, 200);
  gone.abort();
  let status = 503;
  while (status === 503) {
    await new Promise((res) => setTimeout(res, 20));
    const again = new AbortController();
    status = (await fetch(`${g.base}/v0`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": `9.9.${Math.trunc(Math.random() * 250)}.${Math.trunc(Math.random() * 250)}` }, body: JSON.stringify(readBlock()), signal: again.signal })).status;
    again.abort();
  }
  assert.equal(status, 200);
  g.close();
});

test("one block per batch may request raw data, bodies or releases", async (t) => {
  const g = await start();
  t.after(() => g.close());
  const block = (id: number, flags: object) => call("spq_getBlock", { block_id: "latest", ...flags }, id);
  const raw = block(1, { raw: true });
  for (const flags of [{ raw: true }, { bodies: true }, { releases: true }]) {
    assert.equal((await g.rpc([raw, block(2, flags)])).status, 400);
  }
  assert.equal((await g.rpc(Array.from({ length: 10 }, (_, i) => block(i, { raw: true })))).status, 400);
  assert.equal(g.upstream.length, 0);
  assert.equal((await g.rpc([raw, block(2, { raw: false })])).status, 200);
  assert.equal((await g.rpc([block(1, { bodies: true, releases: true, raw: true }), block(2, {})])).status, 200);
  assert.equal(g.upstream.length, 2);
});

test("each call of a batch counts against the rate limit, and a batch reads one block's lists at most", async () => {
  const g = await start();
  const ten = Array.from({ length: 10 }, (_, i) => call("spq_getTip", undefined, i));
  for (let i = 0; i < 4; i++) assert.equal((await g.rpc(ten, "8.8.1.1")).status, 200);
  assert.equal((await g.rpc(ten, "8.8.1.1")).status, 429);
  assert.equal((await g.rpc([readBlock(1), readBlock(2)], "8.8.1.2")).status, 400);
  assert.equal((await g.rpc([readBlock(1), call("spq_getBlock", { block_id: 1 }, 2)], "8.8.1.2")).status, 200);
  g.close();
});

test("a transaction whose signature does not verify reaches neither the node nor the faucet's budget", async () => {
  const g = await start({ faucet: { perHour: 6, globalPerMin: 2, maxAmount: 1_000_000_000n, maxPriority: 10n } });
  const good = signed(faucetKey, "1");
  const forged = good.slice(0, -2000) + "0".repeat(2000);
  assert.equal(readTransaction(forged)?.signaturesVerify, false);
  for (let i = 0; i < 5; i++) {
    const r = await g.rpc(call("spq_submitTransaction", { transaction: forged }), `8.8.2.${i}`);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.message, "INVALID_SIGNATURE");
  }
  assert.equal(g.upstream.length, 0);
  assert.equal((await g.rpc(call("spq_submitTransaction", { transaction: good }), "8.8.2.0")).status, 200);
  g.close();
});

test("a client past its faucet limit takes nothing from the shared budget, and a busy faucet nothing from a client", async () => {
  const g = await start({ faucet: { perHour: 6, globalPerMin: 2, maxAmount: 1_000_000_000n, maxPriority: 10n } });
  const pay = async (ip: string) => (await g.rpc(call("spq_submitTransaction", { transaction: signed(faucetKey, "1") }), ip)).status;
  assert.equal(await pay("8.8.3.1"), 200);
  assert.equal(await pay("8.8.3.1"), 429);
  assert.equal(await pay("8.8.3.2"), 200); // the refused request left the second payment of the minute
  assert.equal(await pay("8.8.3.3"), 429); // busy
  g.tick(30_000);
  assert.equal(await pay("8.8.3.3"), 200); // and may come back as soon as it is not
  g.close();
});

test("an idle connection stays open longer than the tunnel keeps it, so no request meets a closing one", async () => {
  const g = await start();
  const socket = connect(Number(new URL(g.base).port), "127.0.0.1");
  const ask = () =>
    new Promise<string>((resolve, reject) => {
      const closed = () => reject(new Error("the gateway closed the connection"));
      if (socket.destroyed) return closed();
      socket.once("data", (d) => resolve(String(d))).once("close", closed);
      socket.write("GET /health HTTP/1.1\r\nhost: gateway\r\n\r\n");
    });
  try {
    const first = await ask();
    // Past Node's default (5 s, and 1 s of margin) and past headersTimeout, which must not count idle time.
    await new Promise((r) => setTimeout(r, 6_500));
    assert.match(await ask(), /^HTTP\/1\.1 200/);
    assert.ok(Number(/^keep-alive: timeout=(\d+)/im.exec(first)?.[1]) > 90, "cloudflared's keepAliveTimeout is 90 s");
  } finally {
    socket.destroy();
    g.close();
  }
});
