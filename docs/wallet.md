> Historical notes for the previous node. See [the 817082f port](upstream-817082f.md) for the current formats.

# A user wallet for Starknet L1: design notes

Starting point: the upstream demo wallet's signer (`devtools/demo-wallet/signer`, `ledger_core` compiled to
WebAssembly with wasm-bindgen) and its API client (`devtools/demo-wallet/lib/nodeApi.ts`). The demo wallet is a
devnet tool: seeds in plain `localStorage`, devnet keys. This document lists what a user wallet needs on top of
it, first written on 2026-12-10 at upstream commit `3de81e7`, brought up to date on 2026-12-18 for `ab3dfac`. Our devnet-only v0.1 (`packages/wallet-core`,
`apps/wallet`) implements section 5.

## 1. What the upstream signer already provides

| Function (JS) | Role |
|---|---|
| `WalletKey.fromSeed(scheme, seedHex)` | key from a seed drawn by the browser (`crypto.getRandomValues`) |
| `WalletKey.funded(network, index, schemes, ...)` | keys of a devnet's funded accounts (devnet faucet only, never in a product) |
| `key.address`, `key.publicKey` | address = hash of the public key with its scheme |
| `key.signAction(json)` | builds, signs and encodes a transaction: 1 to 16 transfers, a change of the account's rules, or a watchtower's alert, with 32 optional bytes of metadata |
| `key.previewAction(json, ...)` | gas, max fee, fee at the base price, balance after |
| `decodeTransaction(raw)` | decodes and verifies a transaction (useful for a confirmation screen) |

The signer reuses `ledger_core` as is: encoding, hashes, gas and signatures are the node's own. We keep it that
way rather than re-implementing the cryptography in TypeScript.

## 2. Measurements

Upstream signer compiled to WebAssembly (`wasm-pack --release`, Rust 1.99.1), run in Node 24 (V8, one thread)
on a development machine (Windows 11, x86-64). Five signatures per scheme, one-recipient transfer. Times were
taken at `3de81e7` (one check at `394f72f` on SLH-BLAKE2s: 265 ms); sizes are those of `ab3dfac`.

| Scheme | Seed | Public key | Key generation | Signing (median, min–max) | Signed transaction |
|---|---|---|---|---|---|
| SLH-BLAKE2s-128s (devnet) | 48 B | 32 B | 34 ms | **259 ms** (240–305) | **8,023 B** |
| SLH-DSA-SHA2-128s (FIPS 205) | 48 B | 32 B | 51 ms | **433 ms** (402–452) | **8,023 B** |

- A one-transfer transaction: 133 B body, and 7,890 B of signer set, scheme, public key and signature (7,856 B, SLH-DSA "s").
  Each extra transfer adds 48 B to the body, metadata 32 B; an account's first transaction is no larger than the next ones. A
  guardian's co-signature would be a second signature of the same size.
- Signing is slow for a UI (¼ to ½ s per transaction), so it runs in a Web Worker (as the demo wallet does,
  `lib/signer/signer.worker.ts`). In the browser (headless Edge, worker) our wallet takes about 0.5 s from the
  click to the node accepting the transaction. Not measured on mobile yet; a mid-range phone will be slower.
- The final scheme is not chosen upstream: `spq_getNetwork` lists the `schemes` a network accepts, by wire ID. The wallet
  uses the first one, and refuses a network whose first scheme it does not know.
- SLH-DSA is stateless: signing twice with one key is fine (unlike XMSS/LMS), so there is no counter to keep in
  sync across devices.

## 3. Keys: generation and storage

- **Generation.** A 48-byte seed (`seedLength(scheme)`), key derived by `fromSeed`. An address is
  the hash of the public key with its scheme, computed offline: the first transfer received creates the account's
  record (and costs the sender 20,000 gas), and its own first transaction costs what a later one does.
- **Backup.** A 24-word phrase, and upstream's shared derivation
  ([`WALLET_KEY_DERIVATION.md`](https://github.com/starkware-libs/starknet-l1/blob/ab3dfac/docs/WALLET_KEY_DERIVATION.md)):
  the phrase's BIP-39 seed, then the SLIP-0021 node `m/"Starknet L1 account"/<scheme>/<index>`, then 48 bytes of
  HMAC-SHA512. Our tests hold it to upstream's sixteen vectors, up to the addresses. Keys are separate per scheme and
  per account index, **not per network**: one phrase gives the same addresses on every Starknet L1 network.
- **The phrase is a devnet phrase.** Its words are BIP-39's, its checksum is not: a real wallet's phrase is refused
  here, so nobody exposes one to a devnet tool. The other side of it: a wallet that checks BIP-39's checksum refuses
  ours, though the same words give the same accounts in the shared derivation. A wallet for real funds would take
  standard phrases.
- **At rest.** The phrase is encrypted (AES-256-GCM, key from the password by PBKDF2-SHA-256, 600,000
  iterations), never stored in plain text. The seed lives only in the signing worker and is dropped on lock.
  v0.1 keeps the encrypted vault in `localStorage`; IndexedDB or Argon2id are possible next steps.
- **Extension.** The same in `chrome.storage.local`, the signing worker in the offscreen document or the service
  worker, so the web page never sees the seed.
- **Later (k-of-n multisig).** The account format has several keys, a guardian, delays and watchtowers, and the node
  now runs the last three. The wallet's data model should hold a list of keys per account, not a single key, from the start.

## 4. What the API is missing for a wallet

1. **Account history**: no method. It takes our indexer (`apps/indexer`, `GET /api/account/:addr`) or a
   node-side `spq_getAccountTransactions`.
2. **Actual fee of an included transaction**: the node returns only the block's total gas. A wallet can compute
   the gas *before* sending (`spq_getAccount(recipient).exists` gives the number of records created), but cannot
   read back what it paid. A receipt (`gas`, `burned`, `priority_fee`) in `spq_getTransactionStatus` would do.
3. **Notifications**: no subscription (WebSocket/SSE) to new blocks or to a transaction's status; the wallet
   polls every few seconds.
4. **Fee estimation**: only `next_base_price`. Nothing on usual priorities or pool fill; a `spq_getFeeHistory`
   (base price and priorities of the last N blocks) would be enough.
5. **An account's waiting transfers**: `spq_getAccount` now gives the config, the pending change and the last alert,
   and `spq_getTransactionStatus` where one delayed transfer stands, but nothing lists the transfers an account has
   waiting. A wallet must remember its own hashes, or ask an indexer. A block does not say what a config change
   changes either, nor an alert's level.
6. **Reads at a past height**: `at` only accepts the tip; there is no balance at a given block.
7. **Public nodes**: the API is not authenticated and has no rate limiting; a public deployment needs a gateway
   (TLS, rate limits, method allow-list) in front of a `ROLE=api` node.

## 5. v0.1 scope (devnet only)

A **web** wallet first (Next.js, like the explorer and the demo wallet), an extension later on the same core.

- **Shared core** `packages/wallet-core`: the upstream signer in WebAssembly (vendored unmodified, pinned to the
  node's commit, see `signer/SOURCE.md`), encrypted vault, 24-word phrase to 48-byte seed, transfer building
  and preview, `@zkorp/spq-client`.
- **Screens**: create/import (24 words), lock/unlock with auto-lock, balance and nonce (`spq_getAccount`),
  history (indexer), send with gas and fee preview, tracking until inclusion and then `depth ≥ 6` (reorgs are
  frequent), links to the explorer, and a devnet faucet.
- **Differences from the plan**: one recipient per send in the UI (the signer accepts 16); the vault is in
  `localStorage` (encrypted) rather than IndexedDB.
- **Out of scope for v0.1**: multisig, guardian, delays and watchtowers (the node runs them, the wallet
  neither sets them nor shows them: its accounts have no delay), hardware
  wallets (no firmware signs SLH-DSA today), mainnet, and anything of value: the vault and the derivation need an
  external security review first.
