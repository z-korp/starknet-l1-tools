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
  const { client, bodies } = fakeNode((r) => ({ jsonrpc: "2.0", id: r.id, result: r.params.block_id }));
  const calls = Array.from({ length: MAX_BATCH + 3 }, (_, i) => ({ method: "spq_getBlock" as const, params: { block_id: i } }));
  const out = await client.batch(calls);
  assert.equal(bodies.length, 2);
  assert.deepEqual(out, calls.map((_, i) => i));
});

test("a node error becomes an RpcError with its name and data", async () => {
  const { client } = fakeNode((r) => ({ jsonrpc: "2.0", id: r.id, error: { code: 20, message: "TIP_MOVED", data: { tip: "x" } } }));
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

test("idleAccount skips accounts that already have a transaction in the pool", async () => {
  // Two faucet requests in one block: the first payer is busy, so the second pays from the next.
  const busy = ("0x" + "aa".repeat(32)) as Hex, idle = ("0x" + "bb".repeat(32)) as Hex;
  const { client, bodies } = fakeNode((r) => ({
    jsonrpc: "2.0", id: r.id,
    result: { address: r.params.address, exists: true, balance: "1", nonce: r.params.address === busy ? 7 : 3, pool_tx: r.params.address === busy ? "0x" + "11".repeat(32) : null, tip: { hash: "0x", height: 1 } },
  }));
  assert.deepEqual(await idleAccount(client, [busy, idle]), { address: idle, nonce: 3 });
  assert.equal(bodies.length, 1, "one batch");
  assert.equal(await idleAccount(client, [busy]), undefined);
});

test("txGas follows the node's schedule", () => {
  // One transfer to an existing record: 50000 + 2*500 + (84+1+48)*16.
  const transfer = { action: "transfers" as const, transfers: 1, signatures: 1, delayed: false };
  assert.equal(txGas(transfer), 53_128);
  assert.equal(txGas(transfer, 1), 73_128);
  // Co-signed by the guardian and queued: a second signature and the queue's row.
  assert.equal(txGas({ ...transfer, signatures: 2, delayed: true }), 123_128);
  assert.equal(txGas({ ...transfer, action: "alert", transfers: 0 }), 50_000 + 500 + 85 * 16);
  // 32 bytes of metadata are charged as body bytes.
  assert.equal(txGas({ ...transfer, metadata: true }), 53_128 + 32 * 16);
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
