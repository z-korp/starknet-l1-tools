import type { DatabaseSync } from "node:sqlite";
import { DELAYS, RpcError, type Block, type Call, type Hex, type SpqClient, type TxStatus, GAS, isTooLarge, txGas, feeSplit } from "@zkorp/spq-client";
import { tx } from "./db.ts";

export type Node = Pick<SpqClient, "tip" | "batch">;

export interface SyncResult {
  added: number;
  dropped: number;
  tip: { hash: Hex; height: number } | null;
}

/** Thrown when the node's chain changed while we read it: the next step starts over. */
export class ChainMoved extends Error {}

/** The most blocks one request asks for, and the most one step reads past the index: what it holds in memory. */
export const BATCH = 50;

/**
 * One sync step: reads the node's chain down from its tip (or from BATCH blocks past the index,
 * when that is lower: the next steps catch up) until it meets a block the index has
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
  let top = Math.min(tip.height, (head?.height ?? floor - 1) + BATCH);
  // Usually one block is new: ask for the top alone, then for more while the parent is unknown. The
  // node refuses an answer above its limit: halve the request, and stay there for this step.
  let size = 1;
  let most = BATCH;
  outer: while (top >= floor) {
    const heights = Array.from({ length: Math.min(size, top - floor + 1) }, (_, i) => top - i);
    let answers: unknown[];
    try {
      answers = await node.batch(
        heights.map((h): Call => ({ method: "spq_getBlock", params: { block_id: h, bodies: true, releases: true } })),
      );
      const tooLarge = answers.find(isTooLarge);
      if (tooLarge) throw tooLarge;
    } catch (e) {
      if (!isTooLarge(e) || heights.length === 1) throw e;
      size = most = heights.length >> 1;
      continue;
    }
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
      const below = canonicalAt.get(block.height - 1) as { hash: string } | undefined;
      if (below?.hash === block.parent_hash) break outer; // joined: no need to read the parent again
    }
    top -= heights.length;
    size = Math.min(most, size * 2);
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

  await refreshAccounts(db, node, touched(db, [...dropped, ...fetched.map((b) => b.hash)]));
  await readSchedules(db, node);
  const newHead = fetched[0] ?? { hash: tip.hash, height: tip.height };
  return { added: fetched.length, dropped: dropped.length, tip: { hash: newHead.hash, height: newHead.height } };
}

function now() {
  return Math.floor(Date.now() / 1000);
}

function storeBlock(db: DatabaseSync, block: Block) {
  // A block seen before (orphaned, now back on the chain) keeps its rows.
  const back = db.prepare("UPDATE blocks SET canonical = 1 WHERE hash = ?").run(block.hash);
  if (back.changes) return;

  const txs = block.transactions ?? [];
  const gases = txGases(db, block);
  let priorityTotal: bigint | null = 0n;
  db.prepare(
    `INSERT INTO blocks (hash, height, parent_hash, timestamp, gas, base_price, reward_address, tx_list_commitment,
       tx_count, burned, priority_fees, canonical, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)`,
  ).run(
    block.hash, block.height, block.parent_hash, block.timestamp, block.gas, block.base_price, block.reward_address,
    block.tx_list_commitment, block.tx_hashes.length, (BigInt(block.base_price) * BigInt(block.gas)).toString(), now(),
  );
  const insertTx = db.prepare(
    `INSERT INTO txs (hash, block_hash, position, sender, version, nonce, price, priority, action, effect,
       release_time, total_amount, gas, min_gas, fee_burned, fee_priority, height, metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertTransfer = db.prepare("INSERT INTO transfers (tx_hash, block_hash, idx, recipient, amount, height) VALUES (?, ?, ?, ?, ?, ?)");
  txs.forEach((t, i) => {
    const position = t.position ?? i;
    const gas = gases[i];
    const fees = gas === null ? null : feeSplit(gas, t.price, t.priority, block.base_price);
    if (fees === null) priorityTotal = null;
    else if (priorityTotal !== null) priorityTotal += fees.priority;
    const total = t.transfers.reduce((s, x) => s + BigInt(x.amount), 0n);
    insertTx.run(
      t.hash, block.hash, position, t.sender, t.version, t.nonce, t.price, t.priority, t.action, t.effect,
      t.release_time, total.toString(), gas, leastGas(block, i), fees?.burned.toString() ?? null, fees?.priority.toString() ?? null, block.height, t.metadata,
    );
    if (t.level !== undefined) {
      db.prepare("UPDATE txs SET alert_level=?, alert_expires_at=? WHERE block_hash=? AND position=?")
        .run(t.level, t.level ? block.timestamp + DELAYS[t.level] : null, block.hash, position);
    }
    t.transfers.forEach((x, idx) => insertTransfer.run(t.hash, block.hash, idx, x.recipient, x.amount, block.height));
  });
  const insertRelease = db.prepare("INSERT INTO releases (block_hash, idx, tx_hash, sender, outcome, release_time) VALUES (?, ?, ?, ?, ?, ?)");
  const source = db.prepare("SELECT t.sender FROM txs t JOIN blocks b ON b.hash=t.block_hash WHERE t.hash=? AND b.canonical=1");
  block.releases?.forEach((r, idx) => {
    r.sender ??= source.get(r.hash)?.sender as Hex | undefined;
    insertRelease.run(block.hash, idx, r.hash, r.sender ?? null, r.outcome, r.release_time);
  });
  // A delayed transfer gives its recipients a record when it is released, not when it is requested.
  const recipientsOf = db.prepare("SELECT DISTINCT recipient FROM transfers WHERE tx_hash = ?");
  const hasRecord = db.prepare(RECORD);
  const insertRecord = db.prepare("INSERT OR IGNORE INTO records (address, block_hash) VALUES (?, ?)");
  const hasPaid = db.prepare("SELECT 1 FROM paid p JOIN blocks b ON b.hash = p.block_hash WHERE p.sender = ? AND p.recipient = ? AND b.canonical = 1");
  const insertPaid = db.prepare("INSERT OR IGNORE INTO paid (sender, recipient, block_hash) VALUES (?, ?, ?)");
  const pay = (sender: string, recipient: string) => {
    if (hasPaid.get(sender, recipient)) return; // then it has a record too
    insertPaid.run(sender, recipient, block.hash);
    if (!hasRecord.get(recipient)) insertRecord.run(recipient, block.hash);
  };
  for (const t of txs) if (t.effect === "paid") for (const x of t.transfers) pay(t.sender, x.recipient);
  for (const r of block.releases ?? []) {
    if (r.sender && r.outcome === "released") for (const x of recipientsOf.all(r.hash)) pay(r.sender, x.recipient as string);
  }
  if (block.transactions && txs.length === block.tx_hashes.length && priorityTotal !== null) {
    db.prepare("UPDATE blocks SET priority_fees = ? WHERE hash = ?").run(String(priorityTotal), block.hash);
  }
}

/** Whether a block of the canonical chain gave ?1 a record. */
const RECORD = `SELECT 1 FROM records r JOIN blocks b ON b.hash = r.block_hash WHERE r.address = ?1 AND b.canonical = 1`;

/** The least gas the block's transaction at `position` can have used: exact unless it created records or changed a config. */
function leastGas(block: Block, position: number): number {
  const t = block.transactions![position];
  return txGas({
    action: t.action,
    transfers: t.transfers.length,
    signatures: block.signer_counts[t.position ?? position],
    policy: t.proposed_config,
    delayed: t.effect === "delayed",
    metadata: t.metadata !== null,
  });
}

/**
 * Each transaction's gas, or null where the index cannot tell. The API gives only the block's
 * total; a transaction's gas depends on how many recipients had no record yet (GAS.recordCreate
 * each), and a config change's on the change, if its proposal is unavailable. The block's gas says
 * how many records it created; we give them to the transactions whose recipients the index has
 * never seen, and only when that is unambiguous.
 */
export function txGases(db: DatabaseSync, block: Block): (number | null)[] {
  const txs = block.transactions ?? [];
  if (txs.length !== block.tx_hashes.length) return txs.map(() => null);
  const least = txs.map((_, i) => leastGas(block, i));
  const slack = block.gas - least.reduce((a, b) => a + b, 0);
  if (slack === 0) return least; // no record created: the common case
  if (slack < 0) return txs.map(() => null);
  // A delayed transfer pays for its recipients' records at its request, and creates them at its release.
  // An account is read at the node's tip: while catching up, that says nothing about an older block.
  const seen = db.prepare(
    `SELECT 1 FROM accounts WHERE address = ?1 AND exists_ = 1 AND at_height < ?2
     UNION ALL SELECT 1 FROM txs t JOIN blocks b ON b.hash = t.block_hash WHERE b.canonical = 1 AND t.sender = ?1
     UNION ALL ${RECORD}
     LIMIT 1`,
  );
  const known = new Set<string>();
  const unseen = txs.map((t) => {
    known.add(t.sender);
    const recipients = new Set(t.transfers.map((x) => x.recipient));
    const n = [...recipients].filter((r) => !known.has(r) && !seen.get(r, block.height)).length;
    if (t.effect === "paid") for (const r of recipients) known.add(r);
    return n;
  });
  const total = unseen.reduce((a, b) => a + b, 0);
  const changes = txs.filter((t) => t.action === "change_definition" && !t.proposed_config).length;
  if (changes) {
    // Only a lone change among transactions that created nothing can be given the rest.
    const rest = changes === 1 && total === 0 ? slack : null;
    return txs.map((t, i) => (t.action !== "change_definition" || t.proposed_config ? (unseen[i] ? null : least[i]) : rest === null ? null : least[i] + rest));
  }
  if (slack % GAS.recordCreate === 0) {
    if (total === slack / GAS.recordCreate) return least.map((g, i) => g + unseen[i] * GAS.recordCreate);
    const candidates = unseen.flatMap((n, i) => (n > 0 ? [i] : []));
    if (candidates.length === 1 && unseen[candidates[0]] * GAS.recordCreate >= slack) {
      return least.map((g, i) => (i === candidates[0] ? g + slack : g));
    }
  }
  return txs.map(() => null);
}

function touched(db: DatabaseSync, blockHashes: Hex[]): Hex[] {
  if (!blockHashes.length) return [];
  const q = db.prepare(
    `SELECT reward_address AS a FROM blocks WHERE hash = ?1
     UNION SELECT sender FROM txs WHERE block_hash = ?1
     UNION SELECT recipient FROM transfers WHERE block_hash = ?1
     UNION SELECT sender FROM releases WHERE block_hash = ?1 AND sender IS NOT NULL
     UNION SELECT x.recipient FROM releases r JOIN transfers x ON x.tx_hash = r.tx_hash WHERE r.block_hash = ?1`,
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
  const forget = db.prepare("DELETE FROM watched WHERE account = ?");
  const watch = db.prepare("INSERT OR IGNORE INTO watched (account, watchtower) VALUES (?, ?)");
  tx(db, () => {
    for (const a of answers) {
      if (a instanceof RpcError || !a) continue; // left as it was; the next block touching it refreshes it
      const acc = a as import("@zkorp/spq-client").Account;
      upsert.run(acc.address, acc.exists ? 1 : 0, acc.balance, acc.nonce, null, acc.tip.height, acc.tip.hash);
      forget.run(acc.address);
      for (const w of [...acc.config.in_force.watchers, ...(acc.config.pending_change?.proposed_config.watchers ?? [])]) watch.run(acc.address, w);
    }
  });
}

/**
 * Asks the node where the delayed transfers stand that the index lacks a fresh answer for: those it never asked
 * about (newest first: a new one's first deadline is read close to its inclusion), then those due by the head's time
 * whose last answer predates the head. The block that reaches a due transfer releases, drops or reschedules it, and
 * only the status tells a reschedule. At most BATCH per step; the next steps take the rest.
 */
async function readSchedules(db: DatabaseSync, node: Node) {
  const head = db.prepare("SELECT height, timestamp FROM blocks WHERE canonical = 1 ORDER BY height DESC LIMIT 1").get() as
    | { height: number; timestamp: number }
    | undefined;
  if (!head) return;
  // The last answer for each transfer, at a tip not known to be orphaned (a tip ahead of the index counts).
  // shortcut: reads every canonical delayed transfer each step; keep a "settled" flag on sync if that grows past ~1e5.
  const rows = db
    .prepare(
      `SELECT t.hash, s.tip_height FROM txs t JOIN blocks b ON b.hash = t.block_hash
       LEFT JOIN schedules s ON s.tx_hash = t.hash AND s.block_hash = t.block_hash AND s.tip_hash = (
         SELECT s2.tip_hash FROM schedules s2 LEFT JOIN blocks sb ON sb.hash = s2.tip_hash
         WHERE s2.tx_hash = t.hash AND s2.block_hash = t.block_hash AND COALESCE(sb.canonical, 1) = 1
         ORDER BY s2.tip_height DESC LIMIT 1)
       WHERE t.effect = 'delayed' AND b.canonical = 1
         AND (s.tx_hash IS NULL OR (s.state = 'waiting' AND s.release_time <= ?1 AND s.tip_height < ?2))
       ORDER BY s.tx_hash IS NOT NULL, t.height DESC, t.position DESC LIMIT ?3`,
    )
    .all(head.timestamp, head.height, BATCH) as { hash: Hex }[];
  if (!rows.length) return;
  const answers = await node.batch(rows.map(({ hash }): Call => ({ method: "spq_getTransactionStatus", params: { hash } })));
  const insert = db.prepare(
    "INSERT OR IGNORE INTO schedules (tx_hash, block_hash, tip_hash, tip_height, state, reason, release_time) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  tx(db, () => {
    for (const [i, a] of answers.entries()) {
      // shortcut: a transfer the node keeps failing on is asked again each step; skip it after a few tries if that shows up.
      if (a instanceof RpcError || !a) continue;
      const s = a as TxStatus;
      if (s.status !== "included" || !s.delayed || !s.tip?.hash) continue; // a reorg moved it: asked again once indexed
      insert.run(rows[i].hash, s.block_hash, s.tip.hash, s.tip.height, s.delayed.state, s.delayed.reason, s.delayed.release_time);
    }
  });
}
