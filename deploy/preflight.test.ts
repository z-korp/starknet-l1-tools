/** What preflight says of the watchtower's mode, against what docker compose makes of the same file. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const example = readFileSync(join(root, "deploy/.env.example"), "utf8");
const DRY = /^ok .*runs dry/m, LIVE = /^ok .*is LIVE/m;

test("the mode preflight reads is the one compose runs, however it is written", { skip: !process.env.CI && "calls docker compose: runs in CI" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "preflight-"));
  for (const [line, want] of [
    ["SPQ_WATCHTOWER_MODE=dry-run", DRY],
    ["", DRY],
    ["SPQ_WATCHTOWER_MODE=", DRY],
    ["SPQ_WATCHTOWER_MODE=live", LIVE],
    ["export SPQ_WATCHTOWER_MODE=live", LIVE],
    [" SPQ_WATCHTOWER_MODE=live", LIVE],
    ["SPQ_WATCHTOWER_MODE: live", LIVE],
    ["SPQ_WATCHTOWER_MODE = live", LIVE],
    ["SPQ_WATCHTOWER_MODE='live'", LIVE],
    ["SPQ_WATCHTOWER_MODE=Live", /^FAIL .*'Live' is neither/m],
    ["SPQ_NODE_IMAGE=", /^FAIL .*docker compose config/m], // compose refuses the file
  ] as const) {
    const env = join(dir, "env");
    writeFileSync(env, example.replace(/^SPQ_WATCHTOWER_MODE=.*$/m, "") + line + "\n");
    const { stdout, stderr } = spawnSync("sh", ["deploy/preflight.sh", env], { cwd: root, encoding: "utf8" });
    assert.match(stdout.split("== watchtower")[1].split("== images")[0], want, `${line}\n${stdout}${stderr}`);
  }
  rmSync(dir, { recursive: true });
});
