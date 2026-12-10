import type { DatabaseSync } from "node:sqlite";
import { RpcError, type Block, type Call, type FeeReceipt, type Hex, type SpqClient, GAS, txGas, feeSplit } from "@zkorp/spq-client";
import { tx } from "./db.ts";

export type Node = Pick<SpqClient, "tip" | "batch">;

export interface SyncResult {
  added: number;
  dropped: number;
  tip: { hash: Hex; height: number } | null;
}

/** Thrown when the node's chain changed while we read it: the next step starts over. */
export class ChainMoved extends Error {}

const BATCH = 50;

/**
 * One sync step: reads the node's chain down from its tip until it meets a block the index has
 * on its canonical chain (or `startHeight` on an empty index), then, in one transaction, takes
 * every indexed block above the fork off the canonical chain and adds the new ones. A reorg is
 * the case where something was taken off; it is recorded in `reorgs`.
 */
export async function syncOnce(db: DatabaseSync, node: Node, startHeight = 0): Promise<SyncResult> {
  const tip = await node.tip();
  const head = db.prepare("SELECT hash, height FROM blocks WHERE canonical = 1 ORDER BY height DESC LIMIT 1").get() as
    | { hash: Hex; height: number }
    | undefined;
  if (head?.hash === tip.hash) return { added: 0, dropped: 0, tip: { hash: head.hash, height: head.height } };

  const lowest = db.prepare("SELECT MIN(height) AS h FROM blocks").get() as { h: number | null };
  // The index never reaches below where it started: a reorg deeper than that is not seen.
  const floor = lowest.h ?? Math.min(startHeight, tip.height);
  const canonicalAt = db.prepare("SELECT hash FROM blocks WHERE canonical = 1 AND height = ?");

  const fetched: Block[] = []; // descending heights
  let joinedHeight: number | null = null;
  outer: for (let top = tip.height; top >= floor; top -= BATCH) {
    const heights: number[] = [];
    for (let h = top; h > top - BATCH && h >= floor; h--) heights.push(h);
    const answers = await node.batch(
      heights.map((h): Call => ({ method: "spq_getBlock", params: { block_id: h, bodies: true } })),
    );
    for (const [i, answer] of answers.entries()) {
      if (answer instanceof RpcError) throw answer;
      if (answer === null) throw new ChainMoved(`no block at height ${heights[i]}`);
      const block = answer as Block;
      const above = fetched.at(-1);
      if (above && above.parent_hash !== block.hash) throw new ChainMoved(`chain moved at height ${block.height}`);
      const ours = canonicalAt.get(block.height) as { hash: string } | undefined;
      if (ours?.hash === block.hash) {
        joinedHeight = block.height;
        break outer;
      }
      fetched.push(block);
    }
  }
  const forkHeight = fetched.length ? fetched.at(-1)!.height - 1 : joinedHeight!;

  const dropped = tx(db, () => {
    const dropped = db
      .prepare("SELECT hash FROM blocks WHERE canonical = 1 AND height > ? ORDER BY height")
      .all(forkHeight)
      .map((r) => r.hash as Hex);
    db.prepare("UPDATE blocks SET canonical = 0 WHERE canonical = 1 AND height > ?").run(forkHeight);
    for (const block of fetched.toReversed()) storeBlock(db, block);
    if (dropped.length && head) {
      db.prepare(
        "INSERT INTO reorgs (seen_at, fork_height, old_tip, new_tip, dropped, added, dropped_hashes) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(now(), forkHeight, head.hash, fetched[0]?.hash ?? tip.hash, dropped.length, fetched.length, JSON.stringify(dropped));
    }
    return dropped;
  });

  await refreshAccounts(db, node, [...touched(db, dropped), ...fetched.flatMap(addressesOf)]);
  const newHead = fetched[0] ?? { hash: tip.hash, height: tip.height };
  return { added: fetched.length, dropped: dropped.length, tip: { hash: newHead.hash, height: newHead.height } };
}

function now() {
  return Math.floor(Date.now() / 1000);
}

function readReceipts(block: Block): FeeReceipt[] | undefined {
  const { receipts, transactions, tx_hashes } = block;
  if (receipts === undefined) return undefined;
  if (!Array.isArray(receipts) || !transactions || receipts.length !== tx_hashes.length || receipts.length !== transactions.length) {
    throw new Error(`receipt count does not match the transaction list in ${block.hash}`);
  }
  let gas = 0;
  for (const [i, receipt] of receipts.entries()) {
    const body = transactions[i];
    if (body.hash !== tx_hashes[i] || !receipt || !Number.isSafeInteger(receipt.gas) || receipt.gas <= 0) {
      throw new Error(`invalid receipt at position ${i} in ${block.hash}`);
    }
    const split = feeSplit(receipt.gas, body.price, body.priority, block.base_price);
    if (receipt.burned !== String(split.burned) || receipt.priority_fee !== String(split.priority)) {
      throw new Error(`receipt fees disagree with the inclusion price at position ${i} in ${block.hash}`);
    }
    gas += receipt.gas;
  }
  if (gas !== block.gas) throw new Error(`receipt gas does not add up to the header in ${block.hash}`);
  return receipts;
}

function storeBlock(db: DatabaseSync, block: Block) {
  const receipts = readReceipts(block);
  // If a former orphan returns with receipts, it may have previously lacked bodies or fees.
  const back = db.prepare("UPDATE blocks SET canonical = 1 WHERE hash = ?").run(block.hash);
  if (back.changes && !receipts) return;

  const txs = block.transactions ?? [];
  const gases = receipts ? null : txGases(db, block);
  let priorityTotal: bigint | null = 0n;
  db.prepare(
    `INSERT INTO blocks (hash, height, parent_hash, timestamp, gas, base_price, reward_address, tx_list_commitment,
       tx_count, burned, priority_fees, canonical, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)
       ON CONFLICT(hash) DO NOTHING`,
  ).run(
    block.hash, block.height, block.parent_hash, block.timestamp, block.gas, block.base_price, block.reward_address,
    block.tx_list_commitment, block.tx_hashes.length, (BigInt(block.base_price) * BigInt(block.gas)).toString(), now(),
  );
  const insertTx = db.prepare(
    `INSERT INTO txs (hash, block_hash, position, sender, nonce, price, priority, definition, total_amount, gas, min_gas,
       fee_burned, fee_priority) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(hash, block_hash) DO UPDATE SET gas=excluded.gas, fee_burned=excluded.fee_burned, fee_priority=excluded.fee_priority`,
  );
  const insertTransfer = db.prepare(
    "INSERT INTO transfers (tx_hash, block_hash, idx, recipient, amount) VALUES (?, ?, ?, ?, ?) ON CONFLICT(tx_hash, block_hash, idx) DO NOTHING",
  );
  txs.forEach((t, position) => {
    const receipt = receipts?.[position];
    const gas = receipt?.gas ?? gases?.[position] ?? null;
    const fees = receipt
      ? { burned: BigInt(receipt.burned), priority: BigInt(receipt.priority_fee) }
      : gas === null ? null : feeSplit(gas, t.price, t.priority, block.base_price);
    if (fees === null) priorityTotal = null;
    else if (priorityTotal !== null) priorityTotal += fees.priority;
    const total = t.transfers.reduce((s, x) => s + BigInt(x.amount), 0n);
    insertTx.run(
      t.hash, block.hash, position, t.sender, t.nonce, t.price, t.priority, t.definition, total.toString(), gas,
      txGas(t), fees?.burned.toString() ?? null, fees?.priority.toString() ?? null,
    );
    t.transfers.forEach((x, idx) => insertTransfer.run(t.hash, block.hash, idx, x.recipient, x.amount));
  });
  if (block.transactions && priorityTotal !== null) {
    db.prepare("UPDATE blocks SET priority_fees = ? WHERE hash = ?").run(String(priorityTotal), block.hash);
  }
}

/**
 * Each transaction's gas, or null where the index cannot tell. Without receipts the API gives only the block's
 * total; a transaction's gas depends on how many recipients had no record yet (GAS.recordCreate
 * each). The block's gas says how many records it created; we give them to the transactions
 * whose recipients the index has never seen, and only when that is unambiguous.
 */
export function txGases(db: DatabaseSync, block: Block): number[] | null {
  const txs = block.transactions;
  if (!txs || txs.length === 0) return txs ? [] : null;
  const least = txs.map((t) => txGas(t));
  const slack = block.gas - least.reduce((a, b) => a + b, 0);
  if (slack === 0) return least; // no record created: the common case
  if (slack < 0 || slack % GAS.recordCreate !== 0) return null;
  const created = slack / GAS.recordCreate;
  const seen = db.prepare(
    `SELECT 1 FROM accounts WHERE address = ?1 AND exists_ = 1
     UNION ALL SELECT 1 FROM txs t JOIN blocks b ON b.hash = t.block_hash WHERE b.canonical = 1 AND t.sender = ?1
     UNION ALL SELECT 1 FROM transfers x JOIN blocks b ON b.hash = x.block_hash WHERE b.canonical = 1 AND x.recipient = ?1
     LIMIT 1`,
  );
  const known = new Set<string>();
  const unseen = txs.map((t) => {
    known.add(t.sender);
    let n = 0;
    for (const { recipient } of t.transfers) {
      if (!known.has(recipient) && !seen.get(recipient)) n++;
      known.add(recipient);
    }
    return n;
  });
  const candidates = unseen.flatMap((n, i) => (n > 0 ? [i] : []));
  const total = unseen.reduce((a, b) => a + b, 0);
  if (total === created) return txs.map((t, i) => txGas(t, unseen[i]));
  if (candidates.length === 1 && unseen[candidates[0]] >= created) {
    return least.map((g, i) => (i === candidates[0] ? g + slack : g));
  }
  return null;
}

function addressesOf(block: Block): Hex[] {
  return [
    block.reward_address,
    ...(block.transactions ?? []).flatMap((t) => [t.sender, ...t.transfers.map((x) => x.recipient)]),
  ];
}

function touched(db: DatabaseSync, blockHashes: Hex[]): Hex[] {
  if (!blockHashes.length) return [];
  const q = db.prepare(
    `SELECT reward_address AS a FROM blocks WHERE hash = ?1
     UNION SELECT sender FROM txs WHERE block_hash = ?1
     UNION SELECT recipient FROM transfers WHERE block_hash = ?1`,
  );
  return blockHashes.flatMap((h) => q.all(h).map((r) => r.a as Hex));
}

/** Reads the accounts at the node's tip and stores them: the balance shown is the node's own. */
async function refreshAccounts(db: DatabaseSync, node: Node, addresses: Hex[]) {
  const unique = [...new Set(addresses)];
  if (!unique.length) return;
  const answers = await node.batch(unique.map((address): Call => ({ method: "spq_getAccount", params: { address } })));
  const upsert = db.prepare(
    `INSERT INTO accounts (address, exists_, balance, nonce, pool_tx, at_height, at_hash) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(address) DO UPDATE SET exists_ = excluded.exists_, balance = excluded.balance, nonce = excluded.nonce,
       pool_tx = excluded.pool_tx, at_height = excluded.at_height, at_hash = excluded.at_hash`,
  );
  tx(db, () => {
    for (const a of answers) {
      if (a instanceof RpcError || !a) continue; // left as it was; the next block touching it refreshes it
      const acc = a as import("@zkorp/spq-client").Account;
      upsert.run(acc.address, acc.exists ? 1 : 0, acc.balance, acc.nonce, acc.pool_tx, acc.tip.height, acc.tip.hash);
    }
  });
}
