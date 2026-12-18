import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import type { Block, Call, Hex, TxBody } from "@zkorp/spq-client";
import { openDb, tx } from "./db.ts";
import { syncOnce, type Node } from "./sync.ts";
import * as q from "./queries.ts";

const h = (tag: string, n: number) => "0x" + tag + n.toString(16).padStart(64 - tag.length, "0");
const VICTIM = h("aa", 1);

/** `n` canonical blocks, each with one transaction of 16 transfers to VICTIM, paid at once or still waiting. */
function fill(db: DatabaseSync, n: number, effect = "paid") {
  const block = db.prepare(
    `INSERT INTO blocks (hash, height, parent_hash, timestamp, gas, base_price, reward_address, tx_list_commitment,
      tx_count, burned, priority_fees, canonical, seen_at) VALUES (?, ?, ?, ?, 0, '1', ?, ?, 1, '0', '0', 1, 0)`,
  );
  const txr = db.prepare(
    `INSERT INTO txs (hash, block_hash, position, sender, version, nonce, price, priority, action, effect, total_amount, gas, min_gas,
      fee_burned, fee_priority, height) VALUES (?, ?, 0, ?, 1, 0, '1', '1', 'transfers', '${effect}', '16', 0, 0, NULL, NULL, ?)`,
  );
  const tr = db.prepare("INSERT INTO transfers (tx_hash, block_hash, idx, recipient, amount, height) VALUES (?, ?, ?, ?, '1', ?)");
  tx(db, () => {
    for (let i = 0; i < n; i++) {
      block.run(h("b", i), i, h("b", i - 1), i, h("cc", 0), h("dd", 0));
      txr.run(h("t", i), h("b", i), h("ee", i % 50), i);
      for (let k = 0; k < 16; k++) tr.run(h("t", i), h("b", i), k, VICTIM, i);
    }
  });
}

test("regression: an account's page costs the page, not the account's history", () => {
  const db = openDb(":memory:");
  fill(db, 20_000); // the review's case: 20,000 transactions of 16 transfers to one address
  const t0 = performance.now();
  const r = q.account(db, VICTIM, 1);
  const ms = performance.now() - t0;
  assert.equal(r.history.length, 1);
  assert.equal(r.history[0].height, 19_999);
  assert.equal(r.history[0].amount, "16");
  assert.ok(ms < 100, `account page took ${ms.toFixed(1)} ms`); // was seconds before the fix
  // Both sides walk their index; no sort or grouping over the whole history.
  const plan = (sql: string) =>
    db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(VICTIM, 1e15, 1).map((p) => String(p.detail)).join(" | ");
  const recv = plan(
    `SELECT x.tx_hash FROM transfers x JOIN blocks b ON b.hash = x.block_hash
     WHERE x.recipient = ?1 AND x.height < ?2 AND b.canonical = 1 ORDER BY x.height DESC LIMIT ?3`,
  );
  assert.match(recv, /transfers_recipient_height/);
  assert.doesNotMatch(recv, /TEMP B-TREE/);
  const sent = plan(
    `SELECT t.hash FROM txs t JOIN blocks b ON b.hash = t.block_hash
     WHERE t.sender = ?1 AND t.height < ?2 AND b.canonical = 1 ORDER BY t.height DESC, t.position DESC LIMIT ?3`,
  );
  assert.match(sent, /txs_sender_height/);
  assert.doesNotMatch(sent, /TEMP B-TREE/);
  // Paging with the cursor still works.
  assert.deepEqual(q.account(db, VICTIM, 3, 100).history.map((x) => x.height), [99, 98, 97]);
});

test("an index of an older layout is refused, not mixed with the new one", () => {
  const path = `${process.env.TEMP ?? "/tmp"}/idx-old-${process.pid}.db`;
  for (const missing of ["watched", "paid", "definition", "metadata"]) {
    openDb(path).close();
    const old = new DatabaseSync(path);
    // One had every table, and what each transaction declared; the last had no metadata.
    if (missing === "definition") old.exec("ALTER TABLE txs ADD COLUMN definition TEXT");
    else if (missing === "metadata") old.exec("ALTER TABLE txs DROP COLUMN metadata");
    else old.exec(`DROP TABLE paid; ${missing === "watched" ? "DROP TABLE watched" : ""}`);
    old.close();
    assert.throws(() => openDb(path), /older version.*remove it/, missing);
    rmSync(path, { force: true }); // closed by openDb: Windows would refuse otherwise
  }
});

test("what a sender never paid costs the transfer asked about, not the sender's history", () => {
  const db = openDb(":memory:");
  const N = 30_000;
  fill(db, N);
  db.exec(`UPDATE txs SET sender = '${h("ee", 1)}'`); // one sender, 16 transfers a block
  const pay = db.prepare("INSERT INTO paid (sender, recipient, block_hash) VALUES (?, ?, ?)");
  tx(db, () => { for (let i = 0; i < N; i++) for (let k = 0; k < 16; k++) pay.run(h("ee", 1), h("ab", i * 16 + k), h("b", i)); });
  db.exec(`UPDATE txs SET effect = 'delayed' WHERE height = ${N - 1}`);
  const t0 = performance.now();
  assert.deepEqual(q.newRecipients(db, h("t", N - 1)), [VICTIM]);
  const ms = performance.now() - t0;
  assert.ok(ms < 50, `it took ${ms.toFixed(1)} ms`);
});

test("a block's own rows are found by its hash, without reading the whole index", () => {
  const db = openDb(":memory:");
  for (const table of ["txs", "transfers"]) {
    const [plan] = db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE block_hash = ?`).all("x");
    assert.match(String(plan.detail), new RegExp(`SEARCH ${table} USING INDEX ${table}_block`));
  }
});

test("storing a block costs the block, not what its recipients have waiting", async () => {
  const db = openDb(":memory:");
  fill(db, 20_000, "delayed"); // all to one address that has no record yet
  const transfers = Array.from({ length: 16 }, () => ({ recipient: VICTIM as Hex, amount: "1" }));
  const txs = Array.from({ length: 5 }, (_, i): TxBody => ({
    hash: h("f", i) as Hex, sender: h("ee", i) as Hex, version: 1, nonce: 1, price: "1", priority: "0", action: "transfers", transfers,
    effect: "delayed", release_time: 1, metadata: null,
  }));
  const top: Block = {
    hash: h("b", 20_000) as Hex, height: 20_000, parent_hash: h("b", 19_999) as Hex, timestamp: 20_000, gas: 1_000_000, base_price: "1",
    reward_address: h("cc", 0) as Hex, tx_list_commitment: h("dd", 0) as Hex, release_commitment: h("dd", 0) as Hex, tx_hashes: txs.map((t) => t.hash),
    tx_key_hashes: txs.map(() => ({ owner: h("aa", 2) as Hex, guardian: null })), transactions: txs, releases: [],
  };
  const node = {
    tip: async () => ({ hash: top.hash, height: top.height, timestamp: 0, next_base_price: "1" }),
    batch: async (calls: Call[]) => calls.map((c) => (c.method === "spq_getBlock" ? top : null)),
  } as unknown as Node;
  const t0 = performance.now();
  assert.equal((await syncOnce(db, node)).added, 1);
  const ms = performance.now() - t0;
  assert.ok(ms < 100, `one block took ${ms.toFixed(1)} ms`);
});
