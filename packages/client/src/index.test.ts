import { test } from "node:test";
import assert from "node:assert/strict";
import { unsupported, SpqClient, RpcError, MAX_BATCH, isTooLarge, txGas, feeSplit, idleAccount, type Hex } from "./index.ts";

test("scheme IDs must be known, nonempty, integral and strictly increasing", () => {
  const check = (schemes: unknown) => unsupported({ tx_versions: [1], schemes: schemes as number[] });
  for (const invalid of [undefined, null, {}, "1", [], ["1"], [true], [1.5], [0], [5], [1, 1], [3, 2], [1, 4, 3]]) {
    assert.ok(check(invalid), JSON.stringify(invalid));
  }
  assert.equal(check([2]), null);
  assert.equal(check([1, 3, 4]), null);
});

function fakeNode(handler: (req: any) => any) {
  const bodies: any[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const reqs = JSON.parse(String(init.body));
    bodies.push(reqs);
    // Answers out of order, as JSON-RPC allows.
    const answers = reqs.map(handler).reverse();
    return new Response(JSON.stringify(answers), { status: 200 });
  }) as typeof fetch;
  return { client: new SpqClient("http://node/v0", { fetch: fetchImpl }), bodies };
}

test("batch splits at MAX_BATCH and matches answers by id", async () => {
  const { client, bodies } = fakeNode((r) => ({ jsonrpc: "2.0", id: r.id, result: { height: r.params.block_id, timestamp: "0", gas_used: "0", tx_entries: [] } }));
  const calls = Array.from({ length: MAX_BATCH + 3 }, (_, i) => ({ method: "spq_getBlock" as const, params: { block_id: i } }));
  const out = await client.batch(calls);
  assert.equal(bodies.length, 2);
  assert.deepEqual(out.map((x: any) => x.height), calls.map((_, i) => i));
});

test("a node error becomes an RpcError with its name and data", async () => {
  const { client } = fakeNode((r) => ({ jsonrpc: "2.0", id: r.id, error: { code: 28, message: "TIP_MOVED", data: { tip: "x" } } }));
  await assert.rejects(client.account(("0x" + "00".repeat(32)) as `0x${string}`), (e: unknown) => {
    assert.ok(e instanceof RpcError);
    assert.equal(e.codeName, "TIP_MOVED");
    assert.deepEqual(e.data, { tip: "x" });
    return true;
  });
});

test("an HTTP 429 from the gateway is RATE_LIMITED, with its Retry-After, not INTERNAL_ERROR", async () => {
  const body = { jsonrpc: "2.0", id: null, error: { code: -32005, message: "faucet: one transaction per client per period" } };
  const limited = (headers: Record<string, string>) =>
    new SpqClient("http://gw/v0", { fetch: (async () => new Response(JSON.stringify(body), { status: 429, headers })) as typeof fetch });
  await assert.rejects(limited({ "retry-after": "540" }).tip(), (e: unknown) => {
    assert.ok(e instanceof RpcError);
    assert.equal(e.codeName, "RATE_LIMITED");
    assert.equal(e.message, body.error.message);
    assert.equal(e.retryAfterSecs, 540);
    return true;
  });
  await assert.rejects(limited({}).tip(), (e: unknown) => e instanceof RpcError && e.codeName === "RATE_LIMITED" && e.retryAfterSecs === undefined);
  // A 429 with no JSON body still is.
  const bare = new SpqClient("http://gw/v0", { fetch: (async () => new Response("slow down", { status: 429 })) as typeof fetch });
  await assert.rejects(bare.tip(), (e: unknown) => e instanceof RpcError && e.codeName === "RATE_LIMITED");
});

test("a faucet candidate uses the canonical nonce, without pool visibility", async () => {
  const address = "0xaa" as Hex;
  const { client } = fakeNode(r => ({ id: r.id, result: { nonce: "3", tip: { height: "1" }, config: {} } }));
  assert.deepEqual(await idleAccount(client, [address]), { address, nonce: 3 });
  assert.equal(await idleAccount(client, []), undefined);
});

test("inclusion and releases use the same tip and decimal counters", async () => {
  const { client } = fakeNode(r => ({ id: r.id, result: { tip: { height: "12" },
    inclusion: r.params.hash === "0xaa" ? { hash: "0xbb", height: "10", depth: "3", position: 0 } : null,
    delayed: { release_time: "42", outcome: "accepted", reason: null, release_block: { hash: "0xcc" } } } }));
  assert.equal((await client.transactionStatus("0xdd")).status, "unknown");
  const s = await client.transactionStatus("0xaa");
  assert.ok(s.status === "included");
  assert.deepEqual([s.depth, s.delayed?.state, s.delayed?.block_hash], [3, "released", "0xcc"]);
});

test("partial blocks keep entry positions, signer counts and final releases", async () => {
  const { client, bodies } = fakeNode(r => ({ id: r.id, result: {
    height: "7", timestamp: "100", gas_used: "123000", difficulty_target: "0x12345678",
    tx_entries: [
      { tx_hash: "0xaa", sender_signers: [{}], guardian_signers: [], body: null },
      { tx_hash: "0xbb", sender_signers: [{}], guardian_signers: [{}], effect: "delayed",
        body: { action: "transfer", nonce: "3", triplet_index: 0, transfers: [{ recipient: "0xcc", amount: "1" }] } },
    ],
    releases: [{ tx_hash: "0xdd", outcome: "rejected" }],
  } }));
  const block = await client.call("spq_getBlock", { block_id: 7, bodies: true, releases: true });
  assert.equal(bodies[0][0].params.block_id, "7");
  assert.deepEqual(block?.tx_hashes, ["0xaa", "0xbb"]);
  assert.deepEqual(block?.signer_counts, [1, 2]);
  assert.deepEqual(block?.transactions?.map(t => [t.position, t.hash, t.nonce, t.effect]), [[1, "0xbb", 3, "delayed"]]);
  assert.equal(block?.releases?.[0].outcome, "dropped");
});

test("unsafe counters fail instead of rounding", async () => {
  const { client } = fakeNode(r => ({ id: r.id, result: { height: "18446744073709551615", timestamp: "0" } }));
  await assert.rejects(client.tip(), RangeError);
});

test("txGas follows the node's schedule", () => {
  // One transfer to an existing record: 50000 + 2*500 + (75+2+48)*16.
  const transfer = { action: "transfers" as const, transfers: 1, signatures: 1, delayed: false };
  assert.equal(txGas(transfer), 53_000);
  assert.equal(txGas(transfer, 1), 73_000);
  // Co-signed by the guardian and queued: a second signature and the queue's row.
  assert.equal(txGas({ ...transfer, signatures: 2, delayed: true }), 123_000);
  assert.equal(txGas({ ...transfer, action: "alert", transfers: 0 }), 50_000 + 500 + 76 * 16);
  // 32 bytes of metadata are charged as body bytes.
  assert.equal(txGas({ ...transfer, metadata: true }), 53_000 + 32 * 16);
});

test("feeSplit caps the priority at price minus base", () => {
  assert.deepEqual(feeSplit(10, "7", "5", "4"), { burned: 40n, priority: 30n });
  assert.deepEqual(feeSplit(10, "20", "5", "4"), { burned: 40n, priority: 50n });
});

test("a batch the node refuses as a whole throws the node's error", async () => {
  const refusal = { jsonrpc: "2.0", id: null, error: { code: -32011, message: "The batch response was too large" } };
  const client = new SpqClient("http://node/v0", { fetch: (async () => new Response(JSON.stringify(refusal))) as typeof fetch });
  await assert.rejects(client.batch([{ method: "spq_getTip" }]), (e: unknown) => isTooLarge(e) && e.message === refusal.error.message);
});

test("read release outcomes from both node versions without reporting a payment as dropped", async () => {
  for (const [paid, dropped] of [["accepted", "rejected"], ["released", "dropped"]]) {
    const { client } = fakeNode(r => ({ id: r.id, result: {
      height: "9", timestamp: "42", gas_used: "0", tx_entries: [],
      releases: [{ tx_hash: "0xab", outcome: paid }, { tx_hash: "0xcd", outcome: dropped }],
    } }));
    const block = await client.call("spq_getBlock", { block_id: 9, releases: true });
    assert.deepEqual(block?.releases?.map(r => r.outcome), ["released", "dropped"]);
  }
});

test("a status at a pinned head preserves all three delayed transfer states", async () => {
  for (const outcome of [null, "released", "dropped"]) {
    const { client, bodies } = fakeNode(r => ({ id: r.id, result: {
      head: { hash: "0xaa", height: "10" },
      inclusion: { hash: "0xbb", height: "7", depth: "4", position: 0 },
      delayed: { release_at: "1764750120", outcome, reason: outcome === "dropped" ? "canceled" : null,
        release_block: outcome && { hash: "0xcc", height: "9", depth: "2" } },
    } }));
    const s = await client.transactionStatus("0xdd", "0xaa");
    assert.equal(bodies[0][0].params.at, "0xaa");
    assert.ok(s.status === "included");
    assert.deepEqual(s.tip, { hash: "0xaa", height: 10 });
    assert.deepEqual(s.delayed, { state: outcome ?? "waiting", reason: outcome === "dropped" ? "canceled" : null,
      release_time: 1764750120, block_hash: outcome && "0xcc" });
  }
});

test("an unknown outcome on either read must not silently become a drop", async () => {
  const { client } = fakeNode(r => ({ id: r.id, result: r.method === "spq_getBlock"
    ? { height: "9", timestamp: "42", gas_used: "0", tx_entries: [], releases: [{ tx_hash: "0xcd", outcome: "other" }] }
    : { tip: { height: "10" }, inclusion: { hash: "0xbb", height: "7", depth: "4", position: 0 },
        delayed: { release_time: "42", outcome: "other" } } }));
  await assert.rejects(client.call("spq_getBlock", { block_id: 9, releases: true }), /release outcome/);
  await assert.rejects(client.transactionStatus("0xcd"), /release outcome/);
});

test("head-based statuses retain non-inclusion and immediate payment semantics", async () => {
  const { client } = fakeNode(r => ({ id: r.id, result: { head: { hash: "0xaa", height: "10" },
    inclusion: r.params.hash === "0xab" ? { hash: "0xbb", height: "7", depth: "4", position: 0 } : null,
    delayed: null } }));
  assert.deepEqual(await client.transactionStatus("0xcc"), { tip: { hash: "0xaa", height: 10 }, status: "unknown" });
  const s = await client.transactionStatus("0xab");
  assert.ok(s.status === "included");
  assert.equal(s.delayed, null);
});
