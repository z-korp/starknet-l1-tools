import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "./db.ts";
import { route, MAX_LIMIT } from "./api.ts";

const db = openDb(":memory:");
const insert = db.prepare(
  `INSERT INTO blocks (hash, height, parent_hash, timestamp, gas, base_price, reward_address, tx_list_commitment,
    tx_count, burned, priority_fees, canonical, seen_at) VALUES (?, ?, ?, 0, 0, '1', ?, ?, 0, '0', '0', 1, 0)`,
);
const h = (n: number) => "0x" + n.toString(16).padStart(64, "0");
for (let i = 0; i < 150; i++) insert.run(h(i + 1), i, h(i), h(9999), h(8888));
const get = (path: string, method = "GET") => route(db, method, new URL(path, "http://x"));

test("pages are bounded whatever limit is asked", () => {
  assert.equal((get("/api/blocks?limit=1000").body as unknown[]).length, MAX_LIMIT);
  assert.equal((get("/api/blocks").body as unknown[]).length, 20);
  for (const bad of ["-5", "0", "abc", "1e9", "5.5", ""]) assert.equal(get(`/api/blocks?limit=${bad}`).status, 400, bad);
  assert.equal(get("/api/blocks?before=abc").status, 400);
  assert.deepEqual((get("/api/blocks?before=3&limit=5").body as { height: number }[]).map((b) => b.height), [2, 1, 0]);
});

test("identifiers are validated and only GET is served", () => {
  assert.equal(get("/api/block/42").status, 200);
  assert.equal(get(`/api/block/${h(43)}`).status, 200);
  assert.equal(get("/api/block/1;DROP TABLE blocks").status, 404);
  assert.equal(get("/api/tx/0x1234").status, 404);
  assert.equal(get(`/api/account/${h(1)}/extra`).status, 404);
  assert.equal(get("/api/status", "POST").status, 405);
  assert.equal(get("/api/status", "DELETE").status, 405);
  assert.equal(get(`/api/search?q=${"9".repeat(81)}`).status, 400);
  assert.equal(get("/metrics").status, 404);
  assert.equal((get("/api/status").body as { head: { height: number } }).head.height, 149); // table intact
});

test("the delayed transfers list takes a known state and a cursor of its order", () => {
  assert.deepEqual(get("/api/delayed?state=waiting").body, { transfers: [], next: null });
  assert.equal(get("/api/delayed?limit=1000").status, 200);
  assert.equal(get(`/api/delayed?state=waiting&after=1700000000:${h(1)}`).status, 200);
  assert.equal(get("/api/delayed?state=released&after=12:3").status, 200);
  assert.deepEqual(get(`/api/delayed?sender=${h(1)}`).body, { transfers: [], next: null });
  for (const bad of ["state=paid", "state=", "after=12:3&state=waiting", `after=1:${h(1)}`, "after=1;2", "sender=0x12", "sender="]) assert.equal(get(`/api/delayed?${bad}`).status, 400, bad);
});
