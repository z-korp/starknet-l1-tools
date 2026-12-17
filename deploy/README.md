# Deploying the public devnet

A public Starknet L1 **devnet** (no value, resettable): two block producers, an API node, the indexer, the
watchtower (dry run), the RPC gateway, the explorer and the wallet on one VPS, published only through a Cloudflare tunnel, and their miners on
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
                               ▲              ▲
                               └─ watchtower ─┘   (dry run: reads only, nothing reaches it)
   network p2p (internal)      │
                     producer-0 ◀──▶ producer-1
                         ▲               ▲
                  miner-relay-0    miner-relay-1   (network miner, published on the VPS's Tailscale IP, :9000/9001 only)
 ─────────────────────────┼───────────────┼───────────────────────────────────────────────────
                          └─── Tailscale ─┴──── miner host: miner-0, miner-1 (25 % of a core in all, outbound only)
```

## What is exposed, and what is not

| Reachable from | What | How |
|---|---|---|
| Internet (via Cloudflare) | Explorer pages (read only) | `l1.cdn-zkorp.xyz` → `explorer:3000` |
| Internet (via Cloudflare) | Wallet static files | `l1-wallet.cdn-zkorp.xyz` → `wallet:8080` |
| Internet (via Cloudflare) | `POST /v0` with the six `spq_*` methods; `GET /api/...` read-only indexer routes; browsers may call it from the wallet's origin only (CORS) | `l1-rpc.cdn-zkorp.xyz` → `gateway:8080` |
| Miner's host only, over the tailnet | The producers' mining port (password), through two TCP relays | `$TAILSCALE_IP:9000`, `:9001` |
| Nobody outside Docker | The node API (`api:9545`), the peer ports, the indexer (`indexer:8787`), the watchtower (it listens on nothing), any metrics (none enabled) | internal networks, no published port |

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

Six images are ours (`spq-node`, `spq-indexer`, `spq-watchtower`, `spq-gateway`, `spq-explorer`, `spq-wallet`); the others
(cloudflared, socat) are public images pinned by digest in `compose.yml`. The `Images` workflow builds ours and
lists their digests in its summary. The wallet is built for the hostnames in the repository variables
`SPQ_RPC_URL` and `SPQ_EXPLORER_URL` (default `https://l1-rpc.cdn-zkorp.xyz` and `https://l1.cdn-zkorp.xyz`).

**From the registry**, if the `spq-*` packages are public: put the `ghcr.io/...@sha256:...` references in
`deploy/.env` with `SPQ_PULL_POLICY=missing`. This is the simplest path, and it needs no secret anywhere: the
images hold only code that is public in this repository and upstream. Take the digests from the summary of the
`Images` run on the reviewed commit, then pull before checking (preflight reads the labels of the node and wallet images):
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
looked up on Docker Hub. The script then saves the six images into one archive and writes `images.lock`, with
each image's id, its config digest and its registry reference. Finally it prints the registry digests (compare
them with the `Images` workflow's summary) and the SHA-256 of the archive and of the lock.

Copy both files into a directory of your own on the server (`install -d -m 700 ~/xfer`, then `scp` into it),
never into `/tmp`. Then, before loading anything:
```bash
cd ~/xfer
printf '%s  spq-images.tar\n%s  images.lock\n' <sum of the archive> <sum of the lock> | sha256sum -c   # typed from the admin screen
tar -xOf spq-images.tar manifest.json | grep -o '"RepoTags":\[[^]]*\]'    # only the six spq.invalid/ names
```
Then, as the account that runs the stack:
```bash
docker load -i <archive>
install -m 600 <lock> deploy/images.lock
# in deploy/.env: the six SPQ_*_IMAGE lines from images.lock, and SPQ_PULL_POLICY=never
sh deploy/preflight.sh deploy/.env deploy/images.lock
```
The lock is trusted because its checksum was compared with the administration machine's screen, not because
it travelled with the archive. `preflight.sh` checks that each name in `deploy/.env` is exactly the exported
image: its id after `docker load` must be the one recorded in the lock, which is the registry digest with a
containerd image store or the config digest with the classic store. A different image under the same name
fails.

`pull_policy` defaults to `never`, here and in `deploy/miner/compose.yml`. The miner's host loads the node
image the same way.

## Mining credential

The producers' mining port asks for a password. The server only gets a salted hash of it, the miner's host the
password itself. On the miner's host, in a directory of your own (mode 700):
```bash
umask 077
password=$(openssl rand -hex 32); salt=$(openssl rand -hex 16)
hash=$(printf '%s' "$password" | openssl dgst -sha256 -hmac "$salt" -r | cut -d' ' -f1)
printf 'miner:%s' "$password" > cookie                       # stays on this machine
printf "SPQ_MINING_AUTH='miner:%s\$%s'\n" "$salt" "$hash"     # this line goes in the server's deploy/.env
sudo install -D -o 10001 -g 10001 -m 400 cookie /etc/spq-miner/cookie && rm cookie
```
Keep the single quotes in `deploy/.env`: without them compose reads what follows `$` as a variable, and every
miner is refused. To change the password, do this again, then `up -d` on the server and
`up -d --force-recreate` on the miner's host (a miner reads the file once, when it starts).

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
   cp deploy/.env.example deploy/.env   # then fill in images, hostnames, tunnel id, SPQ_MINING_AUTH, TAILSCALE_IP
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
   - the form of the mining credential's hash;
   - the watchtower's mode, dry-run or live;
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
8. **On the miner's host**: copy `deploy/miner/`, fill `deploy/miner/.env` from `.env.example`, place the
   mining credential (see "Mining credential"), and install `deploy/firewall/miner-host.sh` the same way (with `VPS_TAILSCALE_IP`): the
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

Check: `https://l1-rpc.cdn-zkorp.xyz/health` answers `{"status":"ok","submissions":true}`, the explorer shows
a growing height, and `docker compose ... logs --tail 5 producer-0` shows `new tip` lines. The gateway answers reads
within seconds of the node. It takes no transaction, and says `"submissions":false`, until it has derived the 256
faucet addresses: 3 to 5 minutes at its CPU cap in trial runs, longer on a slower server. Meanwhile the wallet shows
balances, and its faucet and transfers are refused with "the gateway is starting".

If the indexer's log says its database `was written by an older version`, the release changed the index's layout.
Remove the index alone; it is read again from the node, and the chain is not touched:
```bash
docker compose -f deploy/compose.yml --env-file deploy/.env rm -sf indexer
docker volume rm spq-devnet_indexer
docker compose -f deploy/compose.yml --env-file deploy/.env up -d
```

## Roll back

Images are pinned in `deploy/.env` (and `deploy/images.lock` for loaded images), both kept out of the
repository: keep the previous files, and keep the previous images loaded.
```bash
cp deploy/.env.previous deploy/.env && cp deploy/images.lock.previous deploy/images.lock
docker compose -f deploy/compose.yml --env-file deploy/.env up -d
```
Chain data lives in named volumes and survives a rollback, as long as the node image reads the same storage
format. Upstream refuses a database file of another format version: if a node does not start after an image
change, reset the chain. Between two tags whose nodes differ in format, the way back is in "Move to a node with
another format", "To go back".

## Reset the chain

A new chain from genesis (all balances and history gone, which is fine on a devnet). **First raise `SPQ_NETWORK`** in
`deploy/.env`, at every reset, to a number this devnet never had. Nothing else has to follow: the gateway, the
watchtower, the explorer and the wallet read it from the node, and the miners do not use it. Then:
```bash
docker compose -f deploy/compose.yml --env-file deploy/.env down
docker volume rm spq-devnet_producer-0 spq-devnet_producer-1 spq-devnet_api spq-devnet_indexer
docker compose -f deploy/compose.yml --env-file deploy/.env up -d
```
The miners keep no chain data and need nothing: they take up the new chain by themselves. Changing
`SPQ_BLOCK_INTERVAL_SECS` or `SPQ_DIFFICULTY` needs a reset too.

## Move to a node with another format: restart from genesis

A node refuses a database written by an older format (`the storage has an incompatible format marker`, in its log),
and the chain itself changes: another genesis, other addresses for the same keys. This is the case from upstream
`e3c2130` (tag `devnet-2026-12-16`) to `394f72f` (`tx_format: "action_v1"`: no declaration in a transaction, an
address is the hash of its key, another peer protocol and another database format). Nothing carries over: balances
and history are gone, and old links in the explorer answer "not found". A wallet's recovery phrase still works but
opens an empty account at a new address: the address is made another way, and so is the key, which now follows
upstream's shared derivation. Say so before doing it.

**Before the outage** (the old chain keeps running):
1. Run the `Images` workflow on the reviewed commit, load or pull the new images on the server, and the new
   node image on the miner's host ("Images"). The old images stay: they are the way back.
2. On the server. The running containers do not change until the outage; until then, no `up -d`:
   ```bash
   cp -pn deploy/.env deploy/.env.devnet-2026-12-16        # the way back: -n, so that doing this again keeps it
   cp -pn deploy/images.lock deploy/images.lock.devnet-2026-12-16      # only if images are loaded by hand
   git fetch --tags && git checkout <reviewed tag>
   ```
3. In `deploy/.env`, put the six new `SPQ_*_IMAGE` lines, `SPQ_NODE_IMAGE` included, and put the new
   `deploy/images.lock` in place. Nothing else changes there: for this move, `SPQ_NETWORK` stays too. Then
   `sh deploy/preflight.sh deploy/.env [deploy/images.lock]`: 0 failed check(s).
4. Copy the new `deploy/miner/` to the miner's host **beside** the old one, with a copy of the old `.env` where only
   `SPQ_NODE_IMAGE` changes. The mining credential stays as it is, on both machines. The new files run the node image's
   `spq-miner`, which the old image does not have; the old files run `spq-devnet miner`, which the new image does not
   have: neither works with the other's image.

**The outage** starts here:
1. On the miner's host, with the **old** files:
   ```bash
   docker compose -f deploy/miner/compose.yml --env-file deploy/miner/.env --profile miner-host down
   ```
2. On the server, as one command, which stops and removes nothing unless preflight passes (without
   `deploy/images.lock` when the images come from the registry):
   ```bash
   sh deploy/preflight.sh deploy/.env deploy/images.lock \
     && docker compose -f deploy/compose.yml --env-file deploy/.env down --remove-orphans \
     && docker volume rm -f spq-devnet_producer-0 spq-devnet_producer-1 spq-devnet_api spq-devnet_indexer \
     && docker compose -f deploy/compose.yml --env-file deploy/.env up -d
   ```
   Removing the volumes is the point of no return for the old chain. To be able to bring it back later, copy the four
   volumes elsewhere between `down` and `docker volume rm`.

   **If it stops on the way**, `up -d` included, fix the cause and run the whole command again: `-f` passes over the
   volumes already gone. `up -d` alone is not enough, it can leave services `Created`, not started. Once the new chain
   is in use, do not run it again: it would erase it.
3. On the miner's host, with the new files:
   ```bash
   docker compose -f deploy/miner/compose.yml --env-file deploy/miner/.env --profile miner-host up -d
   ```
4. Check, in this order: in `docker logs spq-miner-miner-0-1` and `...-miner-1-1`, `proofs accepted` grows and
   `polls failed` does not (a few failures while the producers start are normal; `HttpStatus(401)` is a wrong
   password); the explorer's height grows and its blocks come from both producers (`0x…01`, `0x…02`);
   `/health` says `"submissions":true`; the wallet creates an account, gets coins from the faucet and sends some.

**To go back** to `devnet-2026-12-16`:
1. On the miner's host, with the new files if they were started: `docker compose ... --profile miner-host down`.
2. On the server:
   ```bash
   docker compose -f deploy/compose.yml --env-file deploy/.env down --remove-orphans
   git checkout devnet-2026-12-16
   cp -p deploy/.env.devnet-2026-12-16 deploy/.env            # and deploy/images.lock, if images are loaded by hand
   ```
   - **The volumes were not removed:** `docker compose -f deploy/compose.yml --env-file deploy/.env up -d`. The old chain
     goes on where it was.
   - **They were:** the old node refuses the new node's data, so the four volumes go a second time, and the old devnet
     starts again from genesis. It is a reset: raise `SPQ_NETWORK` in `deploy/.env` first. Then:
     ```bash
     sh deploy/preflight.sh deploy/.env deploy/images.lock \
       && docker volume rm -f spq-devnet_producer-0 spq-devnet_producer-1 spq-devnet_api spq-devnet_indexer \
       && docker compose -f deploy/compose.yml --env-file deploy/.env up -d
     ```
     With copies of the old volumes, leave `SPQ_NETWORK` as it was, and put them back before `up -d`.
3. On the miner's host, with the **old** files, whose `.env` names the old node image: `up -d`.

The firewall, the tunnel, the relays' ports and the tailnet rules do not change. In two trial runs
of this move, with these limits and both hosts on one machine, the containers were up in 1 to 3 s, the RPC
answered after 65 and 81 s (the API node's own start), and the gateway took transactions after 4 min 16 s and
5 min 55 s. A slower server takes longer. Announce 10 minutes of outage, 30 if something needs a look.

## Move from `devnet-2026-12-15` to `devnet-2026-12-16`: the chain stays

The node does not change (upstream `e3c2130` still): **the chain is not reset**, and neither the producers, the API
node, the relays, the tunnel nor the miner's host is touched. What changes: a new gateway, explorer and wallet, the
new watchtower (dry run), and an indexer whose database has another layout. Its volume, `spq-devnet_indexer`, is the
**only** one to remove: it is read again from the node.

**Before the outage** (everything keeps running):
1. Run the `Images` workflow on the reviewed commit, if the merge did not.
2. On the server:
   ```bash
   cp -pn deploy/.env deploy/.env.devnet-2026-12-15        # the way back: -n, so that doing this again keeps it
   cp -pn deploy/images.lock deploy/images.lock.devnet-2026-12-15      # only if images are loaded by hand
   docker volume ls -q | grep spq-devnet_                  # four volumes: producer-0, producer-1, api, indexer
   git fetch --tags && git checkout <reviewed tag>
   ```
   Not `.env.previous`: the move before this one may have left its own there.
3. In `deploy/.env`: the new `SPQ_GATEWAY_IMAGE`, `SPQ_INDEXER_IMAGE`, `SPQ_EXPLORER_IMAGE` and `SPQ_WALLET_IMAGE`, and
   two new lines, `SPQ_WATCHTOWER_IMAGE` and `SPQ_WATCHTOWER_MODE=dry-run`. **Leave `SPQ_NODE_IMAGE` as it is**, even if
   the workflow lists another digest: a new one would restart the producers for nothing.
4. Pull or load the images ("Images"), then `sh deploy/preflight.sh deploy/.env [deploy/images.lock]`: 0 failed check(s).
   Loaded by hand: `export.sh` wants the node's image too. Give it the **old** one, whose `ghcr.io/...@sha256:...`
   reference ends the `SPQ_NODE_IMAGE` line of the server's current `deploy/images.lock`. With another, the new lock
   does not match `deploy/.env` and preflight refuses.

**The outage**, as one command, which removes nothing unless preflight passes:
```bash
sh deploy/preflight.sh deploy/.env deploy/images.lock \
  && docker compose -f deploy/compose.yml --env-file deploy/.env rm -sf indexer \
  && docker volume rm spq-devnet_indexer \
  && docker compose -f deploy/compose.yml --env-file deploy/.env up -d
```

If it stops **after** the volume is removed (`up -d` failed), do not run it again as it is: it would stop at `docker
volume rm`, as the volume is gone. Fix the cause, then remove what the failed start left half made and start it:
```bash
docker compose -f deploy/compose.yml --env-file deploy/.env rm -sf indexer watchtower gateway explorer wallet
docker compose -f deploy/compose.yml --env-file deploy/.env up -d
```
`up -d` alone is not enough: it can leave the new gateway and wallet `Created`, not started.

**Expect** blocks to go on throughout, the RPC (so the wallet's data) to be away while the new gateway starts at
0.10 CPU (this tag's derives the 256 faucet addresses before it answers anything), and the explorer's and wallet's
pages for about 15 seconds. **Announce 10 minutes**: on the server, the RPC was away for 6 min 40 s; a local run with
the same limits had taken 2 minutes. Locally too, a chain of 460 blocks and 4,500 payments of 16 transfers each was
read again in 30 seconds. A longer or busier chain takes longer, and the explorer's lists stay incomplete meanwhile.

**Check:**
- `docker compose ... ps -a`: every service is `Up` (none `Created`), the producers and `api` were not recreated, and
  `watchtower` becomes `healthy`;
- the explorer's height continues from where it was, and its indexer catches up with it;
- `docker compose ... logs watchtower` starts with `DRY RUN: nothing is sent`;
- `/health` answers, and the wallet sends a transfer.

**To go back**, check out the old tag, then:
```bash
cp -p deploy/.env.devnet-2026-12-15 deploy/.env            # and deploy/images.lock, if images are loaded by hand
docker compose -f deploy/compose.yml --env-file deploy/.env rm -sf indexer
docker volume rm spq-devnet_indexer
docker compose -f deploy/compose.yml --env-file deploy/.env up -d --remove-orphans     # stops the watchtower
```
If this `up -d` fails, fix the cause, run `docker compose ... rm -sf indexer gateway explorer wallet` (the old tag knows no
`watchtower`), then the same `up -d` line again.

The old indexer reads a busy chain again much more slowly, each block costing more than the last: nearly 4 minutes for
710 blocks and the same payments. Until it is done, the explorer and `/api/status` time out on and off.

## The miner

- **Where:** only on its own host, never on the VPS. Two processes, one per producer: a miner works for a
  single producer, and a producer nobody mines on makes no block. They call the two relays on the VPS's
  Tailscale address; they listen on nothing, publish no port, and have no other way in.
- **Protocol:** Bitcoin's merged-mining calls (`createauxblock`, `submitauxblock`) over plain HTTP, on port 9550 of
  each producer, behind a password (see "Mining credential"). The password travels unencrypted: the port must
  never be reachable from the Internet. Tailscale encrypts it. The producers' peer port, which has neither
  password nor encryption, is no longer reachable from the miner's host at all.
- **When it is away** (its host restarts): the producers stop making blocks, cleanly. The API, the
  explorer and the wallet keep answering, transactions wait in the pool, and the chain resumes by itself when
  the miner reconnects (tested: 3 minutes without a miner, then the pending transaction was in the first new
  block, 36 s after the restart). There is no catching up to do: with `--fixed-difficulty`, the next blocks
  come at the usual pace.
- **Pace:** each miner hashes on one thread capped at an eighth of a core, a quarter in all. With
  `--fixed-difficulty`, the block interval is `SPQ_DIFFICULTY / hash rate`, both miners together. To calibrate on
  their host, read two status lines of each a minute apart (`docker logs ... | grep hashes`): `SPQ_DIFFICULTY ≈
  hashes per second of the two × 20` for 20 s blocks. Proof of work is random: intervals spread around the mean (often 2 to 60 s).

## Resources

| Service | CPU | Memory |
|---|---|---|
| producer-0, producer-1, api | 0.15 each | 256 MB each |
| indexer | 0.10 | 256 MB |
| watchtower | 0.05 | 128 MB |
| gateway | 0.10 | 128 MB |
| explorer | 0.15 | 384 MB |
| wallet (Caddy) | 0.03 | 64 MB |
| cloudflared | 0.10 | 128 MB |
| two relays | 0.02 each | 32 MB each |
| **Total** | **1.02 CPU** | **≈ 1.9 GB** |

Logs are capped at 3 × 10 MB per container. Storage was not measured over a long run: a fresh chain of 52
blocks takes 240 KB per node (mostly the database's fixed overhead) and each transaction keeps its ~8 KB
signature. Watch `docker system df -v` the first weeks; reset the chain if it grows past a few GB.
