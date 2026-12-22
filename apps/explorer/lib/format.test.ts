import { test } from "node:test";
import assert from "node:assert/strict";
import { amount, short, ago, duration, left } from "./format.ts";

test("amount groups digits without losing u128 precision", () => {
  assert.equal(amount("340282366920938463463374607431768211455"), "340,282,366,920,938,463,463,374,607,431,768,211,455");
  assert.equal(amount("0"), "0");
  assert.equal(amount(null), "—");
});

test("short and ago", () => {
  assert.equal(short("0x" + "ab".repeat(32)), "0xababab…ababab");
  assert.equal(ago(100, 130), "30 s ago");
  assert.equal(ago(0, 7200), "2 h ago");
  assert.deepEqual([0, 50, 180, 5400, 172_800].map(duration), ["none", "50 s", "3 min", "90 min", "2 d"]);
  assert.deepEqual([left(100, 130), left(130, 130), left(310, 130)], ["due", "due", "in 3 min"]);
});
