# starknet-l1-tools

A block explorer, an indexer, a typed TypeScript client and a devnet web wallet for
[Starknet L1](https://github.com/starkware-libs/starknet-l1), StarkWare's post-quantum base layer.

**Status: devnet only, not audited.** Targets `starkware-libs/starknet-l1` at
commit [`817082f`](https://github.com/starkware-libs/starknet-l1/commit/817082f) (transaction version 1); the node's API and formats
change upstream. See the [port notes](docs/upstream-817082f.md). The wallet holds devnet keys only: do not use it with anything of
value.

| Explorer: latest blocks | Explorer: a block orphaned by a reorg | Wallet: a transfer settled |
|---|---|---|
| ![Latest blocks](docs/screenshots/home.png) | ![Orphaned block](docs/screenshots/block-orphaned.png) | ![Wallet](docs/screenshots/wallet-4-confirmed.png) |

## What is here

| Path | What |
|---|---|
| `packages/client` | Typed client for the node's six JSON-RPC methods (`spq_*`): batches, named errors, and the node's gas schedule (`txGas`, `feeSplit`). No dependencies. |
| `apps/indexer` | Follows the chain from the tip, handles reorgs (orphaned blocks are kept and flagged), stores blocks, transactions, transfers, balances and reorgs in SQLite (`node:sqlite`), and serves an HTTP API (`/api/...`). |
| `apps/explorer` | Next.js explorer: latest blocks, block, transaction and account pages with history, search by height, hash or address, a network banner, and the reorgs the indexer saw. |
| `packages/wallet-core` | Wallet core: 24-word phrase to a 48-byte seed by upstream's [shared derivation](https://github.com/starkware-libs/starknet-l1/blob/817082f/docs/WALLET_KEY_DERIVATION.md), held to its test vectors, encrypted vault (AES-256-GCM, PBKDF2 600,000), and the upstream signer in WebAssembly, pinned (`signer/SOURCE.md`). |
| `apps/wallet` | Devnet web wallet v0.1: create or import, lock, balance, history from the indexer, send with a fee preview, tracking to 6 blocks deep, devnet faucet. |
| `apps/gateway` | The public RPC entry: only the six `spq_*` methods, bounded bodies and batches, per-IP rate limits, a capped devnet faucet, read-only indexer routes. |
| `apps/watchtower` | Demonstration watchtower for a devnet: three detection rules, alerts (dry run by default), and a [scenario to replay](apps/watchtower/README.md). |
| `deploy/` | How the public devnet runs: Docker Compose for the VPS and for the miner, image builds, [threat model](deploy/THREATS.md). |
| `devnet/Dockerfile` | The upstream devnet in Docker (`scripts/devnet.sh` as is, API on `0.0.0.0:9545`). |
| `docs/rpc-notes.md` | Real answers of every RPC method, captured on a devnet. |
| `docs/wallet.md` | Design notes for a user wallet, with signing measurements. |

## Run it against a devnet

Needs Node 24 or later (it runs TypeScript directly and uses the built-in `node:sqlite`) and Docker (or Rust,
to build the node natively).

```bash
git clone https://github.com/z-korp/starknet-l1-tools && cd starknet-l1-tools
npm install
```

1. **Devnet.** A release build of the node in Docker, about twenty minutes the first time. The upstream repository
   is cloned next to this one, at the commit we test against:

   ```bash
   git clone https://github.com/starkware-libs/starknet-l1 ../starknet-l1
   git -C ../starknet-l1 checkout 817082f
   docker build -f devnet/Dockerfile -t spq-devnet-local ../starknet-l1
   docker run -d --name spq-devnet -p 9545:9545 -e TX_SIMULATOR_ACCOUNTS=234 spq-devnet-local 3
   curl -s -H 'Content-Type: application/json' http://127.0.0.1:9545/v0 -d '{"jsonrpc":"2.0","id":1,"method":"spq_getTip"}'
   ```

   `-e` passes `scripts/devnet.sh`'s variables (`MINERS`, `BLOCK_INTERVAL_SECS`, `DIFFICULTY`,
   `TX_SIMULATOR_ACCOUNTS`…). `TX_SIMULATOR_ACCOUNTS=234` keeps the devnet's own load off the last funded accounts, which the
   wallet's faucet uses. With Rust installed, `API_PORT=9545 scripts/devnet.sh 3` in the upstream repository does
   the same.

2. **Indexer** (in its own terminal):

   ```bash
   npm start -w apps/indexer
   ```

   | Variable | Default |
   |---|---|
   | `SPQ_RPC_URL` | `http://127.0.0.1:9545/v0` |
   | `INDEXER_DB` | `indexer.db` |
   | `INDEXER_PORT` | `8787` |
   | `START_HEIGHT` | `0` (where an empty index starts) |
   | `POLL_MS` | `1000` |

   API: `GET /api/status`, `/api/blocks?limit=&before=`, `/api/block/:height|:hash`, `/api/tx/:hash`,
   `/api/account/:address?limit=&before=`, `/api/reorgs`, `/api/search?q=`,
   `/api/delayed?state=waiting|released|dropped&sender=&limit=&after=` (every delayed transfer, or one account's with their history; `after` is the previous page's `next`).

3. **Explorer** on http://localhost:3000:

   ```bash
   npm run build -w apps/explorer && npm start -w apps/explorer
   ```

   `SPQ_RPC_URL` and `INDEXER_URL` (default `http://127.0.0.1:8787`) are read on the server: the browser calls
   neither the node nor the indexer.

4. **Wallet** on http://localhost:3001 (a static site: the browser talks to the node and the indexer directly):

   ```bash
   npm run dev -w apps/wallet
   ```

   `NEXT_PUBLIC_SPQ_RPC_URL`, `NEXT_PUBLIC_INDEXER_URL`, `NEXT_PUBLIC_EXPLORER_URL` (local defaults) and
   `NEXT_PUBLIC_FAUCET_INDEX` (where the faucet's list starts, default: the last funded account; it pays from the first with nothing in the pool among the 8
   highest at or below it that have neither a transfer delay, which odd indices may have, nor a watchtower's role). `npm run build -w apps/wallet` writes a static
   site to `apps/wallet/out/`, to serve at the root of a domain.

5. **Stop**: `docker rm -f spq-devnet`, then Ctrl-C the indexer, the explorer and the wallet.

### Seeing reorgs

On localhost blocks propagate almost instantly, so a competing seal arrives stale and reorgs are rare (none in 50
blocks with 2 miners). With 400 ms of latency between the devnet's processes they become frequent (3 in 30
blocks) and last long enough for the indexer (`POLL_MS=200`) to see them:

```bash
docker run -d --name spq-devnet --cap-add NET_ADMIN -p 9545:9545 \
  -e MINERS=3 -e BLOCK_INTERVAL_SECS=3 -e DIFFICULTY=8000000 -e TX_SIMULATOR_ACCOUNTS=234 spq-devnet-local 3
docker exec -u 0 spq-devnet sh -c 'apt-get -qq update && apt-get -qq install -y iproute2 && tc qdisc add dev lo root netem delay 400ms'
```

## What the explorer shows, and what it cannot show yet

- Fees burned per block (gas × base price, exact). Burned and priority fees per transaction, computed with the
  node's gas schedule and shown only when they add up exactly to the block's gas; otherwise "n/a".
- Reorgs seen by the indexer, orphaned blocks and transactions, competing blocks at one height.
- Block pages request the compact target and raw Bitcoin AuxPoW proof when available.
- Delayed transfers: waiting, released or dropped, and the current schedule when the node is reachable.
- Every delayed transfer of the network (`/delayed`): waiting ones by nearest deadline, whether an alert pushed the deadline back, and on each transfer's page what the indexer saw of it, block by block.
- An Atom feed per account (`/account/:address/feed`, linked and discoverable from its page) of the delayed transfers it sends: queued, pushed back, canceled, released or dropped. Any feed reader can follow it, without sign-up; it is only as timely as the reader's polling.
- On an account's page, its rules (delays, watchtowers, guardian, a pending change) and the alerts that hold it.
- On a watchtower's page, the accounts that name it and its past alerts; on a delayed transfer page, watcher history for context.

## More screenshots

| | |
|---|---|
| ![Reorgs](docs/screenshots/reorgs.png) | ![A transaction moved by a reorg](docs/screenshots/tx.png) |
| ![Account](docs/screenshots/account.png) | ![Wallet: fee preview](docs/screenshots/wallet-3-preview.png) |
| ![Wallet: create](docs/screenshots/wallet-1-create.png) | ![Wallet: locked](docs/screenshots/wallet-5-locked.png) |

## Tests

```bash
npm test          # client, indexer (reorgs included), wallet core (vault, derivation, signer), explorer formatting
npm run typecheck
npm run e2e       # against a running devnet (step 1): faucet, transfer, explorer pages; build the explorer first
npm run e2e:watchtower   # same needs, about ten minutes: the watchtower's demonstration
```

## License

Apache 2.0, see [`LICENSE`](LICENSE). The node and the signer these tools build on come from
[starkware-libs/starknet-l1](https://github.com/starkware-libs/starknet-l1), also Apache 2.0.
