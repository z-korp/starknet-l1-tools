import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import { openDb, tx } from "./db.ts";
import * as q from "./queries.ts";

const h = (tag: string, n: number) => "0x" + tag + n.toString(16).padStart(64 - tag.length, "0");
const VICTIM = h("aa", 1);

/** `n` canonical blocks, each with one transaction of 16 transfers to VICTIM. */
function fill(db: DatabaseSync, n: number) {
  const block = db.prepare(
    `INSERT INTO blocks (hash, height, parent_hash, timestamp, gas, base_price, reward_address, tx_list_commitment,
      tx_count, burned, priority_fees, canonical, seen_at) VALUES (?, ?, ?, ?, 0, '1', ?, ?, 1, '0', '0', 1, 0)`,
  );
  const txr = db.prepare(
    `INSERT INTO txs (hash, block_hash, position, sender, nonce, price, priority, action, definition, total_amount, gas, min_gas,
      fee_burned, fee_priority, height) VALUES (?, ?, 0, ?, 0, '1', '1', 'transfers', NULL, '16', 0, 0, NULL, NULL, ?)`,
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

test("an index of the older transaction format is refused, not mixed with the new chain", () => {
  const path = `${process.env.TEMP ?? "/tmp"}/idx-old-${process.pid}.db`;
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE txs (hash TEXT NOT NULL, block_hash TEXT NOT NULL, definition TEXT, height INTEGER)");
  old.close();
  assert.throws(() => openDb(path), /older version.*remove it/);
  rmSync(path, { force: true }); // closed by openDb: Windows would refuse otherwise
});
