# Vendored signer

`devtools/demo-wallet/signer` of https://github.com/starkware-libs/starknet-l1 (Apache-2.0), at commit
`ab3dfac` ("perf(storage)!: index transaction positions alongside block hashes (#468)"), built with `wasm-pack 0.13.1 --target web --release`
on Rust 1.99.1 (the toolchain upstream pins). Files are wasm-pack's output, unmodified.

`SHA256SUMS` has the checksum of each file, and CI checks them.

Rebuild (Docker, no local Rust): `sh packages/wallet-core/scripts/build-signer.sh ../starknet-l1`, with the
upstream checkout at the commit above. Bumping the commit means rebuilding (which rewrites
`SHA256SUMS`), updating this file, and copying `docs/wallet_key_derivation_vectors.json` again into `../src`: the tests hold the derivation to it.
