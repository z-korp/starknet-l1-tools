import { test } from "node:test";
import assert from "node:assert/strict";
import { examine, levelToRaise, type Facts, type Limits } from "./rules.ts";

const limits: Limits = { largePct: 50, newRecipientPct: 10, burstCount: 5, burstSecs: 600 };
const SHOP = `0x${"aa".repeat(32)}` as const;
const STRANGER = `0x${"bb".repeat(32)}` as const;
const to = (recipient: typeof SHOP | typeof STRANGER, amount: string) => ({ recipient, amount });
const rules = (f: Partial<Facts>) =>
  examine({ transfers: [to(SHOP, "1")], balance: "1000", newRecipients: [], recent: 1, ...f }, limits).map((x) => x.rule);

test("an ordinary transfer fires no rule", () => {
  assert.deepEqual(rules({}), []);
  assert.deepEqual(rules({ transfers: [to(SHOP, "499")] }), []);
  assert.deepEqual(rules({ transfers: [to(STRANGER, "99")], newRecipients: [STRANGER] }), []); // a small first payment
});

test("large amount: the whole transaction counts, from the limit on", () => {
  assert.deepEqual(rules({ transfers: [to(SHOP, "500")] }), ["large-amount"]);
  assert.deepEqual(rules({ transfers: [to(SHOP, "250"), to(SHOP, "250")] }), ["large-amount"]);
  assert.deepEqual(rules({ balance: "0" }), ["large-amount"]);
  // u128: the two differ by one unit, far below what a Number can tell apart.
  assert.deepEqual(rules({ balance: "340282366920938463463374607431768211454", transfers: [to(SHOP, "170141183460469231731687303715884105726")] }), []);
  assert.deepEqual(rules({ balance: "340282366920938463463374607431768211454", transfers: [to(SHOP, "170141183460469231731687303715884105727")] }), ["large-amount"]);
});

test("new recipient: only what goes to addresses never paid counts", () => {
  assert.deepEqual(rules({ transfers: [to(STRANGER, "100")], newRecipients: [STRANGER] }), ["new-recipient"]);
  assert.deepEqual(rules({ transfers: [to(STRANGER, "50"), to(SHOP, "300")], newRecipients: [STRANGER] }), []);
  assert.deepEqual(rules({ transfers: [to(STRANGER, "600")], newRecipients: [STRANGER] }), ["large-amount", "new-recipient"]);
});

test("burst: from the limit on", () => {
  assert.deepEqual(rules({ recent: 4 }), []);
  assert.deepEqual(rules({ recent: 5 }), ["burst"]);
});

test("the level raised: none when the transfer waits long enough, higher when the active alert ends too soon", () => {
  const delays = [300, 600, 1200];
  const raise = (active: [level: number, raised: number] | null, at: number, level: number, release = at + 180) =>
    levelToRaise(active && { level: active[0], raised_at: active[1], expires_at: active[1] + delays[active[0] - 1] }, at, level, release, delays);
  assert.equal(raise(null, 0, 1), 1);
  assert.equal(raise(null, 0, 2), 2);
  assert.equal(raise(null, 0, 1, 86_400), 0); // the account's own delay is already longer
  assert.equal(raise([2, 10], 0, 1), 0); // covered
  assert.equal(raise([1, 10], 0, 2), 2);
  assert.equal(raise([1, 0], 20, 2), 2); // 20 s short of the full step: not worth level 3
  assert.equal(raise([2, 0], 20, 2), 0);
  assert.equal(raise([1, 0], 240, 1), 2); // level 1 ends 60 s later: too soon
  assert.equal(raise([2, 0], 500, 2), 3);
  assert.equal(raise([2, 0], 1100, 2), 3); // too soon as well, but the most there is
  assert.equal(raise([3, 0], 1100, 2), 0); // nothing above
});
