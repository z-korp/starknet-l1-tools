/** The deployment guide against the repository it is run in: `node --test deploy/guide.test.ts`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const ignored = (path: string) => spawnSync("git", ["check-ignore", "-q", path], { cwd: root }).status === 0;

test("what the guide writes under deploy/ is ignored by git, so preflight still finds the tag's files", () => {
  for (const f of [".env", ".env.devnet-2026-12-15", "images.lock.devnet-2026-12-15", ".env.previous", ".env.registry", "images.lock", "images.lock.previous", "miner/.env", "miner/.env.previous"]) {
    assert.ok(ignored(`deploy/${f}`), `deploy/${f} is not ignored`);
  }
  for (const f of [".env.example", "miner/.env.example", "compose.yml"]) assert.ok(!ignored(`deploy/${f}`), `deploy/${f} is ignored`);
});

test("moving to another format removes the volumes only after a successful preflight", () => {
  const guide = readFileSync(join(root, "deploy/README.md"), "utf8");
  const section = guide.slice(guide.indexOf("## Move to a node"), guide.indexOf("## Move from"));
  const block = section.match(/```bash\n[^`]*docker volume rm[^`]*```/)![0].replaceAll(/\\\n\s*/g, "");
  const [line] = block.split("\n").filter((l) => l.includes("docker volume rm"));
  assert.match(line, /sh deploy\/preflight\.sh [^&]*&& docker volume rm .* && docker compose .* up -d$/);
});

test("moving to the next tag removes the index alone, after a successful preflight", () => {
  const guide = readFileSync(join(root, "deploy/README.md"), "utf8");
  const section = guide.slice(guide.indexOf("## Move from `devnet-2026-12-15`"), guide.indexOf("## The miner"));
  assert.deepEqual([...new Set(section.match(/(?<=docker volume rm ).*?(?= |\n)/g))], ["spq-devnet_indexer"]);
  const block = section.match(/```bash\nsh deploy\/preflight[^`]*```/)![0].replaceAll(/\\\n\s*/g, "");
  assert.match(block, /sh deploy\/preflight\.sh [^&]*&& docker compose .* rm -sf indexer && docker volume rm spq-devnet_indexer && docker compose .* up -d\n/);
});
