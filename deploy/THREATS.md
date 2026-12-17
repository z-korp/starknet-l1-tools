# Threat model of the public devnet

Scope: `deploy/compose.yml`, `deploy/miner/compose.yml`, the host firewall in `deploy/firewall/`, and the images
built by `.github/workflows/images.yml`. The chain is a devnet: its coins have no value and it can be reset. What
we protect, in order: the hosts the stack runs on and whatever else they run; the accounts behind it
(Cloudflare, GitHub, Tailscale); the service's availability; the devnet's state. How a particular host is set up
is outside this repository.

## RPC: `l1-rpc.cdn-zkorp.xyz` → gateway → API node and indexer

| An attacker tries to | What stops it |
|---|---|
| Call a method other than the six `spq_*`, reach the node's metrics, its peer port or any other path | The gateway forwards only `POST /v0` with methods from a fixed list, and a fixed list of `GET /api/...` indexer routes with validated parameters; everything else is 404/405. No node runs `--metrics-listen`. The gateway is not on the `p2p` network, and the API node's RPC listens on its `rpc` address only, so neither the producers nor the relays can reach it. |
| Send huge bodies or batches | Body capped at 32 KB before parsing, batch of at most 10 calls of which one may read a block's lists, header and request timeouts, at most 512 connections, a 128 MB memory cap. |
| Flood reads or submissions | Per-client token buckets: 10 calls/s (burst 40, each call of a batch counts), 6 submissions/min (burst 3). A client is its IPv4 address, or its whole IPv6 /64 (one subscriber usually holds a /64). Bucket memory is bounded. Cloudflare's rate limiting sits in front. |
| Overload the gateway | Answers are streamed, never held whole, and cut after 15 s. At most 64 requests are answered at once; those that read blocks are at most 6, and 2 per client, beyond which the gateway answers 503. The wallet reads no block, so it is not held back by them. |
| Make the node verify signatures until it starves | Submissions are rate limited per client before reaching the node; the API node is capped at 0.15 CPU and is not a producer, so a saturated API does not stop block production. |
| Spoof its IP to escape the limits | The gateway trusts `CF-Connecting-IP`, which Cloudflare overwrites. Only cloudflared, the explorer and the wallet share a network with the gateway. |
| Drain the faucet (the devnet's funded accounts, whose keys are public by design), including through fees | The gateway decodes each submission with the node's own code (the vendored signer), and refuses one whose signature does not verify before it counts for anything. Until it has derived the funded accounts' addresses, after a start, it refuses every transaction: it could not tell theirs from another. A transaction from a funded account must be a single transfer signed by its owner key, never a change of the account's rules (which would lock the faucet) nor a watchtower alert (which would delay other people's transfers), with a price of at most twice the next base price, a priority of at most `FAUCET_MAX_PRIORITY`, and amount + worst-case gas × price within `SPQ_FAUCET_MAX_AMOUNT`; one per client per 10 minutes, and 30 per minute for all clients together (an attacker with many IPv6 /64s, a whole /48, still shares that). A submission the gateway cannot read is refused, never forwarded unchecked. A transaction priced to turn the whole balance into fees is refused before it reaches the node (regression test in `apps/gateway`). |
| Read data it should not | A devnet node holds only public chain data. The indexer's routes are read-only, `GET` only, identifiers validated, SQL parameterized, pages of at most 100 rows. |
| Make one account's history cost the indexer its whole history | An account's page walks the `(sender, height)` and `(recipient, height)` indexes down from the cursor and stops after the page: the cost is the page's, whatever the account holds (regression test: 20,000 transactions of 16 transfers to one address). |

## Watchtower (no public name)

| An attacker tries to | What stops it |
|---|---|
| Reach it | It listens on nothing, publishes no port, and is on the `rpc` network only. |
| Make it send a transaction | It runs dry unless `SPQ_WATCHTOWER_MODE=live` is set in `deploy/.env`. A dry run never loads the signer, so it has nothing to sign with (test in `apps/watchtower`: the same chain makes the live mode send, and the dry run ask for no submission). |
| Make it delay everyone who names it, with one odd transfer from an account of their own | Nothing, in live mode: an alert has no target and anyone can name a watchtower. In a dry run it only writes a line. See "Before live mode" in `apps/watchtower/README.md`. |
| Stall it on one transfer, or bury it under many | What it asks the indexer costs the transfer asked about, not its sender's history. Without an answer for a minute, it decides without that rule and goes on. It follows at most 1,000 suspicious transfers, each a call to the node at every poll, and none that already waits as long as the alert would last: past 1,000 it forgets the oldest. |
| Fill its memory or its log | It remembers at most 10,000 transfers, to count bursts; 128 MB and 0.05 CPU caps, log capped like the others. |

## Explorer: `l1.cdn-zkorp.xyz`

| An attacker tries to | What stops it |
|---|---|
| Inject script through chain data | React escapes all text; no `dangerouslySetInnerHTML`; a per-request nonce CSP (`script-src 'nonce-…' 'strict-dynamic'`, no `unsafe-inline`, no third-party origin, `object-src 'none'`, `base-uri 'none'`). |
| Use it to write anything | It has no server route that writes. |
| Saturate it (every page renders on request and calls the node and the indexer) | A per-client limit in front of every page (2 pages/s, burst 20, IPv6 per /64) answers 429 before rendering; Cloudflare's rate limiting in front; 0.15 CPU and 384 MB caps keep the rest of the host safe. |
| Learn internal addresses from error pages | Errors show "node unreachable" without the internal URL; malformed cursors are ignored. |
| Frame it, sniff types, leak referrers | `frame-ancestors 'none'` and `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`, HSTS, no `X-Powered-By`. |

## Wallet: `l1-wallet.cdn-zkorp.xyz`

| An attacker tries to | What stops it |
|---|---|
| Steal keys through injected script | Static files only, served by Caddy with a hash-based CSP (only this build's inline scripts, its own files, WebAssembly; `connect-src` is the site and the RPC origin), on every answer, errors included. The phrase is encrypted at rest (AES-256-GCM, PBKDF2 600,000) and the seed lives in a Web Worker. |
| Collect a real wallet's recovery phrase typed here by mistake | The wallet uses its own phrase format (the BIP-39 word list with a checksum tagged `spq-devnet`): a standard BIP-39 phrase is refused with an explicit warning, and a devnet phrase does not open a real wallet (regression test in `packages/wallet-core`). |
| Mislead users into storing value | A permanent "DEVNET ONLY — no real funds" banner; the wallet refuses a node without funded accounts. |
| Attack the server | Caddy serves files from `/srv`, read only, as `nobody`, admin API off, no `Server` header, no other route. |

## The tunnel (cloudflared)

| An attacker tries to | What stops it |
|---|---|
| Reach a node or the indexer through a mistaken tunnel route | cloudflared is only on `edge` and `egress`; the nodes and the indexer are not on those networks. |
| Use a compromised cloudflared to reach the host, a private network or the tailnet | The host firewall (`deploy/firewall/vps.sh`) lets the `spq-egress` bridge open connections to Cloudflare's tunnel ports only (tcp 7844/443, udp 7844), never to a private, CGNAT or link-local address, and no container may open a connection to the host or send it broadcast or multicast datagrams. |
| Steal the tunnel's credentials | The tunnel is managed locally: the server holds only its credentials file (`<uuid>.json`), outside the repository, mode 440, owner 65532, group of the stack's account, mounted read only as a compose secret. cloudflared runs as uid 65532, which has no account and no rights on the host: a compromised cloudflared does not hold the uid of an account that controls Docker. `deploy/preflight.sh` checks the mode, owner, tunnel id and that uid 65532 is in no administrative group. It is not in an environment variable (`docker inspect`, `/proc`), the image or Git. The account's `cert.pem`, which can manage every tunnel and DNS record of the zone, never goes on the server (`deploy/preflight.sh` fails if it finds one). If the credentials leak, delete and recreate the tunnel from the administration machine. |
| Route the tunnel somewhere else | Its routes are the versioned `deploy/cloudflared/config.yml` (three hostnames, then a 404), not dashboard settings; `cloudflared tunnel ingress validate` checks it. |

## The miner link (Tailscale)

| An attacker tries to | What stops it |
|---|---|
| Connect to a producer's peer port | Nothing outside the `p2p` network reaches it: the relays lead to the mining port only. |
| Connect to a producer's mining port from anywhere but the tailnet | The relays are published on the VPS's Tailscale address only, and the host firewall drops any packet aimed at them that did not come in on `tailscale0` (Docker's DNAT matches the destination, not the interface). |
| Out-mine our miners and rewrite the chain (our difficulty is tiny) | Blocks come in through the mining port or the peer port only. The mining port asks for a password, of which the server holds a salted hash (256 random bits: reading the hash gives nothing), and only the miner's host reaches it (tailnet ACL and host firewall). The producers build the blocks themselves: a stolen password lets its holder mine, with more hash power than ours, and choose who is paid, not write transactions. |
| Read the mining password | It is in one file on the miner's host, mode 400, owned by the container's uid, mounted as a compose secret; not in an environment variable, a command line or Git. It crosses the network in clear HTTP, inside Tailscale's encryption. |
| Reach the VPS's services, or the relays, from another tailnet device | Shields-up is off (it would refuse the miner too). In its place, the host firewall accepts from `tailscale0` only replies, ICMP, and new connections from `MINER_TAILSCALE_IP` to the relays' ports, and nothing new over the tailnet's IPv6. The rule is in `mangle` PREROUTING because the relays' ports are DNATed and forwarded, out of INPUT's reach. The service refuses to start without the miner's address, and a timer puts the rules back every minute (tested with a simulated tailnet peer). |
| Use a compromised relay to go anywhere | The firewall lets the relays' bridge (`spq-miner`) open no connection at all. |
| Reach the miner's host, its LAN or the tailnet from the miner | On the miner's host, `deploy/firewall/miner-host.sh` lets the miner's bridge reach the relays' address and ports and nothing else: not the host, not its LAN, not the rest of the tailnet, not the Internet (tested). The miners publish no port and run non-root, read only, no capabilities, 0.25 CPU in all. |
| Start a miner on the VPS by mistake | `deploy/miner/compose.yml` starts nothing without `--profile miner-host` and `MINER_HOST` set; `deploy/compose.yml` runs no `spq-miner`. |

## Supply chain and repository

- Node image: upstream's own `Dockerfile` at a pinned commit, built in GitHub Actions with provenance.
- Application images: base images pinned by digest, `npm ci --ignore-scripts` from the lockfile; the signer's
  WebAssembly is vendored and its SHA-256 checked in CI (`packages/wallet-core/signer/SHA256SUMS`).
- Images loaded without a registry are named `spq.invalid/...` (a reserved domain no registry serves) and compose
  never pulls them (`pull_policy: never`), so a missing image cannot be fetched from Docker Hub. Before loading,
  the archive and its lock are checked against SHA-256 sums read from the administration machine, not shipped
  with them; `deploy/preflight.sh` then compares each loaded image id with the lock.
- Third-party images are pinned by digest; Actions are pinned by commit SHA, workflows declare read-only
  permissions, and the repository only allows SHA-pinned actions from GitHub and Docker.
- `main` is protected: a reviewed pull request (code owners on `deploy/`, `.github/` and the gateway), the CI
  check, no force-push, no deletion. Deployments check out a reviewed tag, not `main`.

## Containers and the host

- Caps: 1.02 CPU and ~1.9 GB of memory in total, logs capped at 30 MB per container.
- No container shares the host's network, PID or IPC namespace; none is privileged; all drop every capability,
  set `no-new-privileges` and have a read-only root filesystem.
- Internal networks have no route to the Internet, but they are still Docker bridges with a host address: without
  the host firewall, any container (internal networks included) reaches every host service bound on `0.0.0.0`
  through its bridge's gateway. Tested both ways; the firewall closes it.

## Risks left open

1. **The host firewall is not optional.** Without `deploy/firewall/vps.sh` (and `miner-host.sh` on the miner's
   host), the protections above that mention it do not exist. It needs root. Its rules sit in a chain of their
   own in the `mangle` table, which Docker and Tailscale do not rewrite; the systemd unit applies them at every
   boot, and a timer re-applies them every minute. On the VPS, they also replace Tailscale's shields-up: if the
   service is stopped, the tailnet reaches the host's services.
2. **Whoever controls the stack's account controls Docker**, which is root on the host. The account must be
   dedicated to the stack and hold nothing else.
3. **Peer protocol.** No authentication or encryption upstream: only the containers of the `p2p` network speak it.
   One of them taken over (a node, or a relay) could feed blocks to the producers.
4. **The node is unaudited** (upstream says so): a crafted transaction or block could crash or stall a node.
   Containers restart, and nothing outside the devnet depends on it.
5. **Repository administrators can bypass branch protection.** Keep that group small and human.
6. **Security releases** of Next.js, Caddy, cloudflared, Node and the node image are bumped by hand.
7. **Free block filling.** The funded accounts' keys are public: within the faucet rules and the per-client
   limits, anyone can fill blocks with small transfers. It costs the devnet nothing but noise.
