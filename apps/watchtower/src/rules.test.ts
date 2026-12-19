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

test("persistent alerts do not expire and only valid raises are submitted", () => {
  const delays = [600, 1800, 7200, 21600];
  const old = { level: 3, raised_at: 1, lowering_allowed_at: 7201 };
  assert.equal(levelToRaise(null, 0, 2, 600, delays), 0);
  assert.equal(levelToRaise(null, 0, 3, 600, delays), 3);
  assert.equal(levelToRaise(old, 9000, 3, 9600, delays), 0);
  assert.equal(levelToRaise(old, 9000, 4, 9600, delays), 4);
  assert.equal(levelToRaise(null, 0, 4, 21600, delays), 0);
});
