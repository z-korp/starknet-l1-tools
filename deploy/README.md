# Deploying the public devnet

A public Starknet L1 **devnet** (no value, resettable): two block producers, an API node, the indexer, the RPC
gateway, the explorer and the wallet on one VPS, published only through a Cloudflare tunnel, and one miner on
another machine, reaching the producers over Tailscale. Nothing is compiled on the VPS: images are built by the
`Images` workflow (`.github/workflows/images.yml`), pinned by digest, and either pulled from ghcr.io or loaded by
hand (see "Images"). Read [`THREATS.md`](THREATS.md) before deploying.

The public hostnames are variables (`SPQ_EXPLORER_HOST`, `SPQ_WALLET_HOST`, `SPQ_RPC_HOST` in `deploy/.env`); the
examples below use the defaults, one level under `cdn-zkorp.xyz` so that the zone's universal certificate
(`*.cdn-zkorp.xyz`) covers them.

```
 Internet ──HTTPS──▶ Cloudflare ──tunnel (outbound from the VPS)──┐
                                                                  │
 VPS ─────────────────────────────────────────────────────────────┼──────────────────────────
   network egress (bridge)       cloudflared ◀────────────────────┘
   network edge (internal)        │      │         │
                                  ▼      ▼         ▼
                            explorer   wallet   gateway         l1.cdn-zkorp.xyz → explorer:3000
                               │      (static)     │            l1-wallet.cdn-zkorp.xyz → wallet:8080
   network rpc (internal)      ├──────────────┬────┤            l1-rpc.cdn-zkorp.xyz → gateway:8080
                               ▼              ▼    ▼
                              api ◀──────── indexer
   network p2p (internal)      │
                     producer-0 ◀──▶ producer-1
                         ▲               ▲
                  miner-relay-0    miner-relay-1   (network miner, published on the VPS's Tailscale IP, :9000/9001 only)
 ─────────────────────────┼───────────────┼───────────────────────────────────────────────────
                          └─── Tailscale ─┴──── miner host: miner (1 thread, 25 % of a core, outbound only)
```

## What is exposed, and what is not

| Reachable from | What | How |
|---|---|---|
| Internet (via Cloudflare) | Explorer pages (read only) | `l1.cdn-zkorp.xyz` → `explorer:3000` |
| Internet (via Cloudflare) | Wallet static files | `l1-wallet.cdn-zkorp.xyz` → `wallet:8080` |
| Internet (via Cloudflare) | `POST /v0` with the six `spq_*` methods; `GET /api/...` read-only indexer routes; browsers may call it from the wallet's origin only (CORS) | `l1-rpc.cdn-zkorp.xyz` → `gateway:8080` |
| Tailnet only | The producers' peer port, through two TCP relays | `$TAILSCALE_IP:9000`, `:9001` |
| Nobody outside Docker | The node API (`api:9545`), the peer ports, the indexer (`indexer:8787`), any metrics (none enabled) | internal networks, no published port |

No container publishes a port on `0.0.0.0`. cloudflared is the only container with Internet egress, and it
sits on the `edge` network only: even a misconfigured tunnel route cannot reach a node or the indexer.

Docker networks, internal ones included, do not keep containers away from the host: the host has an address on
every bridge. The host firewall in `deploy/firewall/` does that, and is part of the deployment, not an option:
- no container may open a connection to the host itself (any bridge), nor reach it through a broadcast or
  multicast address;
- cloudflared may only reach Cloudflare's tunnel ports (tcp 7844 and 443, udp 7844), never a private, CGNAT
  (tailnet) or link-local address;
- the relays never open a connection;
- the relays' ports only accept traffic that came in on `tailscale0`;
- from the tailnet, only the miner's host may open a connection, and only to the relays (IPv4); nothing at all
  over the tailnet's IPv6. Tailscale's shields-up would refuse the miner too, so it must be off
  (`tailscale set --shields-up=false`): this rule replaces it, and nothing else on the tailnet, including an
  administrator's own devices, reaches the VPS's services through Tailscale.

It was tested on a Docker host: before it, every container reached a service bound on the host's `0.0.0.0`;
after it, none did, and the chain, the explorer and the wallet worked as before.

## Tunnel

The tunnel is **managed locally**: it is created, and its DNS names routed, from an administration machine; its
routes are the versioned [`deploy/cloudflared/config.yml`](cloudflared/config.yml), not settings in the
Cloudflare dashboard.

On the administration machine (logged in once with `cloudflared tunnel login`, which writes the account's
`cert.pem` there):
```bash
cloudflared tunnel create spq-devnet          # prints the tunnel's UUID, writes <uuid>.json
cloudflared tunnel route dns spq-devnet l1.cdn-zkorp.xyz
cloudflared tunnel route dns spq-devnet l1-wallet.cdn-zkorp.xyz
cloudflared tunnel route dns spq-devnet l1-rpc.cdn-zkorp.xyz
cloudflared tunnel --config deploy/cloudflared/config.yml ingress validate
```

- **What goes on the server:** the tunnel's credentials file, `<uuid>.json`, and nothing else from Cloudflare.
  It sits outside the repository, in a directory only the stack's account can enter (700), with mode 440,
  owner 65532, group of the stack's account. cloudflared runs as uid 65532, the image's own, which has no
  account and no rights on the host: the most exposed container never runs as the account that controls
  Docker. Compose mounts the file read only as a secret. Its UUID goes in `SPQ_TUNNEL_ID`.
- **How it travels:** never through `/tmp` or any directory another account can write to. Copy it into a
  directory of the administrator's own (mode 700), then `install -o 65532 -g <stack group> -m 440` it in place.
- **What never goes on the server:** the account's `cert.pem`. It can create and delete tunnels and DNS records
  for the whole zone; it stays on the administration machine. `deploy/preflight.sh` fails if it finds one.
- **Changing a hostname:** edit `deploy/cloudflared/config.yml` and `deploy/.env` together (preflight checks
  that they agree), route the new name with `cloudflared tunnel route dns`, and rebuild the wallet image, which
  bakes the RPC and explorer URLs in.

## Images

Five images are ours (`spq-node`, `spq-indexer`, `spq-gateway`, `spq-explorer`, `spq-wallet`); the others
(cloudflared, socat) are public images pinned by digest in `compose.yml`. The `Images` workflow builds ours and
lists their digests in its summary. The wallet is built for the hostnames in the repository variables
`SPQ_RPC_URL` and `SPQ_EXPLORER_URL` (default `https://l1-rpc.cdn-zkorp.xyz` and `https://l1.cdn-zkorp.xyz`).

**From the registry**, if the `spq-*` packages are public: put the `ghcr.io/...@sha256:...` references in
`deploy/.env` with `SPQ_PULL_POLICY=missing`. This is the simplest path, and it needs no secret anywhere: the
images hold only code that is public in this repository and upstream. Take the digests from the summary of the
`Images` run on the reviewed commit, then pull before checking (preflight reads the wallet image's label):
```bash
docker compose -f deploy/compose.yml --env-file deploy/.env pull
sh deploy/preflight.sh deploy/.env     # each image must be ghcr.io/z-korp/spq-<name>@sha256:<digest>
```

**Without a registry** (the packages stay private, and no server holds a GitHub token). On an administration
machine, log in to ghcr.io with a **classic personal access token that has only the `read:packages` scope**
and the shortest expiry (delete it afterwards), never with a broader token such as the GitHub CLI's:
```bash
trap 'docker logout ghcr.io' EXIT
read -rs T && printf '%s' "$T" | docker login ghcr.io -u <user> --password-stdin; unset T
sh deploy/images/export.sh deploy/.env.registry out/     # the ghcr.io/...@sha256 references
```
`export.sh` pulls each image by digest and tags it `spq.invalid/<name>:sha256-<image id>`. The `.invalid` domain
is reserved (RFC 2606): no registry can ever serve that name, so a missing image fails at once instead of being
looked up on Docker Hub. The script then saves the five images into one archive and writes `images.lock`, with
each image's id, its config digest and its registry reference. Finally it prints the registry digests (compare
them with the `Images` workflow's summary) and the SHA-256 of the archive and of the lock.

Copy both files into a directory of your own on the server (`install -d -m 700 ~/xfer`, then `scp` into it),
never into `/tmp`. Then, before loading anything:
```bash
cd ~/xfer
printf '%s  spq-images.tar\n%s  images.lock\n' <sum of the archive> <sum of the lock> | sha256sum -c   # typed from the admin screen
tar -xOf spq-images.tar manifest.json | grep -o '"RepoTags":\[[^]]*\]'    # only the five spq.invalid/ names
```
Then, as the account that runs the stack:
```bash
docker load -i <archive>
install -m 600 <lock> deploy/images.lock
# in deploy/.env: the five SPQ_*_IMAGE lines from images.lock, and SPQ_PULL_POLICY=never
sh deploy/preflight.sh deploy/.env deploy/images.lock
```
The lock is trusted because its checksum was compared with the administration machine's screen, not because
it travelled with the archive. `preflight.sh` checks that each name in `deploy/.env` is exactly the exported
image: its id after `docker load` must be the one recorded in the lock, which is the registry digest with a
containerd image store or the config digest with the classic store. A different image under the same name
fails.

`pull_policy` defaults to `never`, here and in `deploy/miner/compose.yml`. The miner's host loads the node
image the same way.

## One-time setup

1. **Images**, as above.
2. **Tunnel**, as above.
3. **Cloudflare rules:** rate limiting on all three names. On the free plan there is one rule, counted over
   10 s: e.g. 20 requests per 10 s per IP on the three names together. The gateway and the explorer enforce
   their own per-IP limits too (IPv6 per /64).
4. **A dedicated account.** The stack runs as its own Unix account, `spq`, the only member of the `docker`
   group (membership of `docker` is root on the host). No other workload, agent or service runs as `spq`, and
   `spq` holds no key to any other machine.
5. **On the VPS**, as `spq`:
   ```bash
   git clone https://github.com/z-korp/starknet-l1-tools && cd starknet-l1-tools
   git checkout <reviewed tag>          # deploy a tag that was reviewed, not whatever main holds
   install -d -m 700 ~/.config/spq-devnet
   cp deploy/.env.example deploy/.env   # then fill in images, hostnames, tunnel id, TAILSCALE_IP
   ```
   The administrator places the credentials file (see "Tunnel"):
   `sudo install -o 65532 -g spq -m 440 ~/xfer/tunnel.json /home/spq/.config/spq-devnet/tunnel.json`.
   Then, as `spq`: `sh deploy/preflight.sh deploy/.env deploy/images.lock`.

   Preflight checks:
   - the clone is exactly at a tag, with `deploy/` unmodified;
   - no `SPQ_*` variable from the shell overrides the file;
   - the ingress (exact hostnames, only the three services);
   - the credentials file and cloudflared's uid;
   - that no `cert.pem` is present;
   - each loaded image;
   - the wallet image is built for these hostnames.
6. **Host firewall** (root): install `deploy/firewall/vps.sh` as `/usr/local/sbin/spq-firewall.sh`, and
   `deploy/firewall/spq-firewall.service`, `spq-firewall-refresh.service` and `spq-firewall-refresh.timer` in
   `/etc/systemd/system/`. Set `TAILSCALE_IP` and `MINER_TAILSCALE_IP` in the unit (it refuses to start
   without them), then `systemctl enable --now spq-firewall spq-firewall-refresh.timer`. The rules go in
   before the network, Tailscale and Docker start, and come out only after they stop. The timer re-applies
   them every minute, so they stay first even if something rewrites the mangle table; if the service has
   failed, it starts it again, and logs an error each minute while that fails. When all is well, nothing is logged. Apply a later
   change with `systemctl daemon-reload && systemctl reload spq-firewall`: the chain is replaced atomically,
   while a restart would leave the host unprotected for a moment. Check with
   `iptables -t mangle -S SPQ-GUARD` (18 lines) and `ip6tables -t mangle -S SPQ-GUARD` (4 lines).
7. **Tailscale:** shields-up off on the VPS (`tailscale set --shields-up=false`; the firewall above takes its
   place). The tailnet ACL lets the miner's host, and only it, reach `$TAILSCALE_IP:9000-9001/tcp`. No other
   rule from the VPS's tag towards the miner's host.
8. **On the miner's host**: copy `deploy/miner/` and fill `deploy/miner/.env` from `.env.example`, with the
   same chain values, and install `deploy/firewall/miner-host.sh` the same way (with `VPS_TAILSCALE_IP`): the
   miner's bridge may then reach the relays and nothing else (not the host, its LAN or the rest of the
   tailnet). Running the miner in a small dedicated VM is simpler still.

## Deploy

```bash
cd ~/starknet-l1-tools && git fetch --tags && git checkout <reviewed tag>
sh deploy/preflight.sh deploy/.env [deploy/images.lock]      # must end with 0 failed check(s)
docker compose -f deploy/compose.yml --env-file deploy/.env pull   # pulls only what may be pulled
docker compose -f deploy/compose.yml --env-file deploy/.env up -d
docker compose -f deploy/compose.yml --env-file deploy/.env ps
```
On the miner's host: `docker compose -f deploy/miner/compose.yml --env-file deploy/miner/.env --profile miner-host up -d`.
Without `--profile miner-host` and `MINER_HOST` set, that file starts nothing: the miner cannot be started on
the VPS by mistake.

Check: `https://l1-rpc.cdn-zkorp.xyz/health` answers `{"status":"ok"}`, the explorer shows a growing height, and
`docker compose ... logs --tail 5 producer-0` shows `new tip` lines. The gateway takes about a minute and a
half to start at its CPU cap (it derives the 256 faucet addresses).

## Roll back

Images are pinned in `deploy/.env` (and `deploy/images.lock` for loaded images), both kept out of the
repository: keep the previous files, and keep the previous images loaded.
```bash
cp deploy/.env.previous deploy/.env && cp deploy/images.lock.previous deploy/images.lock
docker compose -f deploy/compose.yml --env-file deploy/.env up -d
```
Chain data lives in named volumes and survives a rollback, as long as the node image reads the same storage
format. Upstream refuses a database file of another format version: if a node does not start after an image
change, reset the chain.

## Reset the chain

A new chain from genesis (all balances and history gone, which is fine on a devnet):
```bash
docker compose -f deploy/compose.yml --env-file deploy/.env down
docker volume rm spq-devnet_producer-0 spq-devnet_producer-1 spq-devnet_api spq-devnet_indexer
docker compose -f deploy/compose.yml --env-file deploy/.env up -d
```
and on the miner's host `docker compose -f deploy/miner/compose.yml --env-file deploy/miner/.env --profile miner-host down -v`, then `up -d`.
Changing `SPQ_NETWORK`, `SPQ_BLOCK_INTERVAL_SECS` or `SPQ_DIFFICULTY` also needs a reset, on both machines.

## The miner

- **Where:** only on its own host, never on the VPS. It dials the two relays on the VPS's
  Tailscale address; it listens on nothing reachable, publishes no port, and has no other way in.
- **Protocol:** the node's own peer protocol over plain TCP (port 9000 of each producer). It has no
  authentication and no encryption yet upstream: it must never be reachable from the Internet. Tailscale
  gives it both.
- **When it is away** (its host restarts): the producers stop making blocks, cleanly. The API, the
  explorer and the wallet keep answering, transactions wait in the pool, and the chain resumes by itself when
  the miner reconnects (tested: 3 minutes without a miner, then the pending transaction was in the first new
  block, 36 s after the restart). There is no catching up to do: with `--fixed-difficulty`, the next blocks
  come at the usual pace.
- **Pace:** the miner hashes on one thread; `cpus: 0.25` caps it at a quarter of a core. With
  `--fixed-difficulty`, the block interval is `SPQ_DIFFICULTY / hash rate`. To calibrate on its host, read two
  of its status lines a minute apart (`docker logs ... | grep hashes=`): `SPQ_DIFFICULTY ≈ hashes per second ×
  20` for 20 s blocks. Proof of work is random: intervals spread around the mean (often 2 to 60 s).

## Resources

| Service | CPU | Memory |
|---|---|---|
| producer-0, producer-1, api | 0.15 each | 256 MB each |
| indexer | 0.10 | 256 MB |
| gateway | 0.10 | 128 MB |
| explorer | 0.15 | 384 MB |
| wallet (Caddy) | 0.03 | 64 MB |
| cloudflared | 0.10 | 128 MB |
| two relays | 0.02 each | 32 MB each |
| **Total** | **0.97 CPU** | **≈ 1.8 GB** |

Logs are capped at 3 × 10 MB per container. Storage was not measured over a long run: a fresh chain of 52
blocks takes 240 KB per node (mostly the database's fixed overhead) and each transaction keeps its ~8 KB
signature. Watch `docker system df -v` the first weeks; reset the chain if it grows past a few GB.
