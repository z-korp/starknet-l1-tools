import { test } from "node:test";
import assert from "node:assert/strict";
import type { Block, Call, FeeReceipt, Hex, TxBody } from "@zkorp/spq-client";
import { txGas } from "@zkorp/spq-client";
import { openDb } from "./db.ts";
import { syncOnce, type Node } from "./sync.ts";
import * as q from "./queries.ts";

const h = (tag: string): Hex => `0x${Buffer.from(tag).toString("hex").padEnd(64, "0")}` as Hex;
const ALICE = h("alice");
const BOB = h("bob");

function tx(tag: string, sender: Hex, to: Hex, amount: string): TxBody {
  return { hash: h(tag), sender, nonce: 0, price: "10", priority: "3", transfers: [{ recipient: to, amount }], definition: null };
}

/** A chain of blocks over `parent`, one per entry of `txsPerBlock`, tagged so branches differ. */
function chain(branch: string, parent: Block | null, txsPerBlock: TxBody[][]): Block[] {
  const out: Block[] = [];
  let prev = parent;
  for (const txs of txsPerBlock) {
    const height = prev ? prev.height + 1 : 0;
    const block: Block = {
      hash: h(`${branch}${height}`),
      height,
      parent_hash: prev?.hash ?? h("none"),
      timestamp: 1_700_000_000 + height,
      gas: txs.reduce((s, t) => s + txGas(t), 0),
      base_price: "4",
      reward_address: h("miner"),
      tx_list_commitment: h("c"),
      tx_hashes: txs.map((t) => t.hash),
      transactions: txs,
    };
    out.push(block);
    prev = block;
  }
  return out;
}

/** A node whose current chain is whatever `blocks` holds. */
function fakeNode(state: { blocks: Block[] }): Node {
  return {
    async tip() {
      const top = state.blocks.at(-1)!;
      return { hash: top.hash, height: top.height, timestamp: top.timestamp, next_base_price: "4" };
    },
    async batch(calls: Call[]) {
      return calls.map((c) => {
        if (c.method === "spq_getBlock") return state.blocks[(c.params as { block_id: number }).block_id] ?? null;
        if (c.method === "spq_getAccount") {
          const { address } = c.params as { address: Hex };
          const top = state.blocks.at(-1)!;
          return { tip: { hash: top.hash, height: top.height }, address, exists: true, balance: "0", nonce: 0, pool_tx: null };
        }
        throw new Error(`unexpected ${c.method}`);
      });
    },
  } as Node;
}

test("a reorg moves the old branch off the canonical chain and records it", async () => {
  const db = openDb(":memory:");
  const common = chain("a", null, [[], [], []]); // heights 0..2
  const branchA = chain("a", common[2], [[tx("t1", ALICE, BOB, "5")], [tx("t2", BOB, ALICE, "1")]]); // 3..4
  const state = { blocks: [...common, ...branchA] };
  const node = fakeNode(state);

  let r = await syncOnce(db, node);
  assert.deepEqual([r.added, r.dropped], [5, 0]);
  assert.equal(q.account(db, BOB, 50).history.length, 2);

  // A heavier branch forks off at height 2 and is one block longer; t1 moves to its height 4.
  const branchB = chain("b", common[2], [[], [tx("t1", ALICE, BOB, "5")], []]); // 3..5
  state.blocks = [...common, ...branchB];
  r = await syncOnce(db, node);
  assert.deepEqual([r.added, r.dropped], [3, 2]);

  const [reorg] = q.reorgs(db, 10) as any[];
  assert.equal(reorg.fork_height, 2);
  assert.equal(reorg.old_tip, branchA[1].hash);
  assert.equal(reorg.new_tip, branchB[2].hash);
  assert.deepEqual(JSON.parse(reorg.dropped_hashes), branchA.map((b) => b.hash));

  // The orphaned blocks stay readable but are no longer canonical.
  assert.equal((q.block(db, branchA[0].hash) as any).canonical, 0);
  assert.equal((q.block(db, "3") as any).hash, branchB[0].hash);
  // t2 only lived on branch A; t1 is now in branch B's block 4, its branch-A copy orphaned.
  const t1 = q.transaction(db, h("t1")) as any;
  assert.equal(t1.block_hash, branchB[1].hash);
  assert.deepEqual(t1.inclusions.map((i: any) => i.canonical), [1, 0]);
  assert.equal((q.transaction(db, h("t2")) as any).canonical, 0);
  // The account history only counts the canonical chain.
  assert.deepEqual((q.account(db, BOB, 50).history as any[]).map((x) => [x.hash, x.height]), [[h("t1"), 4]]);
  assert.equal(q.latestBlocks(db, 10)[0].hash, branchB[2].hash);

  // Back to branch A, extended: its blocks become canonical again without being re-inserted.
  const branchA2 = [...branchA, ...chain("a", branchA[1], [[], []])];
  state.blocks = [...common, ...branchA2];
  r = await syncOnce(db, node);
  assert.deepEqual([r.added, r.dropped], [4, 3]);
  assert.equal((q.transaction(db, h("t2")) as any).canonical, 1);
  assert.equal(q.reorgs(db, 10).length, 2);
});

test("a step that finds the chain unchanged does nothing; fees are split exactly", async () => {
  const db = openDb(":memory:");
  const blocks = chain("a", null, [[], [tx("t1", ALICE, BOB, "5")]]);
  const node = fakeNode({ blocks });
  await syncOnce(db, node);
  assert.deepEqual(await syncOnce(db, node), { added: 0, dropped: 0, tip: { hash: blocks[1].hash, height: 1 } });
  const t1 = q.transaction(db, h("t1")) as any;
  // gas 53048, base 4 burned; priority min(3, 10-4) = 3 to the producer.
  assert.equal(t1.gas, 53_048);
  assert.equal(t1.fee_burned, String(53_048 * 4));
  assert.equal(t1.fee_priority, String(53_048 * 3));
});

test("a record created in a block is charged to the one transaction that can have created it", async () => {
  const db = openDb(":memory:");
  const CAROL = h("carol");
  const blocks = chain("a", null, [[tx("t1", ALICE, BOB, "5")], [tx("t2", ALICE, BOB, "1"), tx("t3", BOB, CAROL, "1")]]);
  blocks[1].gas += 20_000; // CAROL's record
  await syncOnce(db, fakeNode({ blocks }));
  assert.equal((q.transaction(db, h("t2")) as any).gas, 53_048);
  assert.equal((q.transaction(db, h("t3")) as any).gas, 73_048);
});

test("inclusion receipts resolve two otherwise ambiguous transfers over a reorg", async () => {
  const db = openDb(":memory:");
  const genesis = chain("gen", null, [[]]);
  const first = tx("new", ALICE, h("alice-target"), "10");
  first.price = "5"; // At a base price of four, only one of the offered three goes to the producer.
  const second = tx("existing", BOB, h("bob-target"), "20");
  const [parent] = chain("parent", genesis[0], [[]]);
  parent.reward_address = second.transfers[0].recipient;
  const [block] = chain("original", parent, [[first, second]]);
  block.gas = 126_096;
  const state = { blocks: [...genesis, parent, block] };
  await syncOnce(db, fakeNode(state));
  assert.equal((q.transaction(db, first.hash) as any).gas, null);
  assert.equal((q.transaction(db, second.hash) as any).gas, null);

  // The replacement includes the same transfers with different pre-block account existence.
  const [otherParent] = chain("other-parent", genesis[0], [[]]);
  otherParent.reward_address = first.transfers[0].recipient;
  const [replacement] = chain("replacement", otherParent, [[first, second]]);
  replacement.gas = block.gas;
  replacement.receipts = [
    { gas: 53_048, burned: "212192", priority_fee: "53048" },
    { gas: 73_048, burned: "292192", priority_fee: "219144" },
  ];
  state.blocks = [...genesis, otherParent, replacement];
  await syncOnce(db, fakeNode(state));
  assert.equal((q.transaction(db, first.hash) as any).gas, 53_048);

  block.receipts = [
    { gas: 73_048, burned: "292192", priority_fee: "73048" },
    { gas: 53_048, burned: "212192", priority_fee: "159144" },
  ];
  state.blocks = [...genesis, parent, block];
  await syncOnce(db, fakeNode(state));
  for (const [i, body] of [first, second].entries()) {
    const row = q.transaction(db, body.hash) as any;
    const receipt: FeeReceipt = block.receipts[i];
    assert.deepEqual([row.block_hash, row.gas, row.fee_burned, row.fee_priority],
      [block.hash, receipt.gas, receipt.burned, receipt.priority_fee]);
  }
  assert.equal(db.prepare("SELECT priority_fees FROM blocks WHERE hash = ?").get(block.hash)?.priority_fees, "232192");
  db.close();
});

test("inconsistent receipt batches cannot replace the indexed chain", async () => {
  const db = openDb(":memory:");
  const genesis = chain("gen", null, [[]]);
  const [original] = chain("old", genesis[0], [[]]);
  const [next] = chain("next", genesis[0], [[tx("t", ALICE, BOB, "1")]]);
  await syncOnce(db, fakeNode({ blocks: [...genesis, original] }));
  for (const [receipts, message] of [
    [[], /receipt count/],
    [[{ gas: 1, burned: "4", priority_fee: "3" }], /add up/],
    [[{ gas: 53_048, burned: "0", priority_fee: "159144" }], /receipt fees/],
  ] as const) {
    next.receipts = [...receipts];
    await assert.rejects(syncOnce(db, fakeNode({ blocks: [...genesis, next] })), message);
    assert.equal(db.prepare("SELECT hash FROM blocks WHERE canonical = 1 AND height = 1").get()?.hash, original.hash);
  }
  db.close();
});
