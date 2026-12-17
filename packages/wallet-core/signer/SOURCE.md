# Vendored signer

`devtools/demo-wallet/signer` of https://github.com/starkware-libs/starknet-l1 (Apache-2.0), at commit
`394f72f` ("docs(agents): one row per crate in the AGENTS.md layout (#414)"), built with `wasm-pack 0.13.1 --target web --release`
on Rust 1.99.1 (the toolchain upstream pins). Files are wasm-pack's output, unmodified.

| File | SHA-256 |
|---|---|
| `demo_wallet_signer_bg.wasm` | `ee36e6f78fdaad3bcb244c1275b8400ff461c06196ff7fad8e5b2d56bae31057` |

CI checks it against `SHA256SUMS`.

Rebuild (Docker, no local Rust): `sh packages/wallet-core/scripts/build-signer.sh ../starknet-l1`, with the
upstream checkout at the commit above. Bumping the commit means rebuilding, updating this file,
and copying `docs/wallet_key_derivation_vectors.json` again into `../src`: the tests hold the derivation to it.
