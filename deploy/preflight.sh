#!/bin/sh
# Checks the deployment before `docker compose up`. Read only. Run from the repository root, as the
# account that runs the stack:
#   sh deploy/preflight.sh deploy/.env deploy/images.lock     # images loaded by hand (the default)
#   sh deploy/preflight.sh deploy/.env                        # images from ghcr.io, after `docker compose pull`
# Exits with the number of failed checks.
set -u
env=$1
lock=${2:-}
fails=0
get() { sed -n "s/^$1=//p" "$env" | tail -n 1; }
ok() { echo "ok    $1"; }
ko() { echo "FAIL  $1"; fails=$((fails + 1)); }
re() { printf '%s' "$1" | sed 's/[.[\*^$/]/\\&/g'; }   # a literal inside a regular expression

echo "== repository"
tag=$(git describe --exact-match --tags HEAD 2>/dev/null)
[ -n "$tag" ] && ok "the clone is exactly at tag $tag (compare with the reviewed tag)" || ko "HEAD is not exactly at a tag: check out the reviewed tag"
[ -z "$(git status --porcelain -- deploy/)" ] && ok "deploy/ is as the tag has it" || ko "deploy/ differs from the tag: $(git status --porcelain -- deploy/ | tr '\n' ' ')"

echo "== environment"
# Shell variables would override deploy/.env for compose, while this script reads the file.
over=$(env | grep -E '^(SPQ_[A-Z_]*|TAILSCALE_IP)=' | cut -d= -f1 | tr '\n' ' ')
[ -z "$over" ] && ok "no SPQ_* variable in the shell" || ko "shell variables override deploy/.env: $over(unset them)"

echo "== hostnames and ingress"
cfg=deploy/cloudflared/config.yml
for var in SPQ_EXPLORER_HOST SPQ_WALLET_HOST SPQ_RPC_HOST; do
  h=$(get "$var")
  [ -n "$h" ] && grep -Eq "^[[:space:]]*- hostname: $(re "$h")[[:space:]]*$" "$cfg" \
    && ok "$var=$h is routed by $cfg" || ko "$var='$h' is not a hostname in $cfg"
done
[ "$(grep -c 'hostname:' "$cfg")" -eq 3 ] && ok "the ingress has exactly three hostnames" || ko "the ingress does not have exactly three hostnames"
bad=$(grep -E '^[[:space:]]*-?[[:space:]]*service:' "$cfg" | sed 's/.*service:[[:space:]]*//' \
  | grep -vxE 'http://explorer:3000|http://wallet:8080|http://gateway:8080|http_status:404')
[ -z "$bad" ] && ok "the ingress reaches only explorer, wallet, gateway, then 404" || ko "unexpected ingress services: $bad"

echo "== tunnel"
grep -Eq '^[[:space:]]*user: "65532:65532"' deploy/compose.yml && ok "cloudflared runs as 65532:65532" || ko "cloudflared does not run as 65532:65532"
acct=$(getent passwd 65532 | cut -d: -f1)
if [ -n "$acct" ] && id -nG "$acct" | tr ' ' '\n' | grep -qxE 'docker|sudo|adm|lxd'; then
  ko "uid 65532 is the host account $acct, which has administrative groups"
else
  ok "uid 65532 has no administrative group on this host"
fi
cred=$(get SPQ_TUNNEL_CREDENTIALS_FILE)
if [ -f "$cred" ]; then
  [ "$(stat -c '%a %u %g' "$cred")" = "440 65532 $(id -g)" ] && ok "credentials file is mode 440, owner 65532, group $(id -gn)" \
    || ko "credentials file is $(stat -c '%a, owner %u, group %g' "$cred"), expected 440, owner 65532, group $(id -g)"
  id=$(get SPQ_TUNNEL_ID)
  grep -Eq "\"TunnelID\"[[:space:]]*:[[:space:]]*\"$(re "$id")\"" "$cred" && ok "credentials file is the tunnel $id's" || ko "credentials file does not belong to SPQ_TUNNEL_ID=$id"
else
  ko "credentials file '$cred' not found"
fi
# The account certificate can manage every tunnel of the account: it belongs on the administration machine.
for c in "$(dirname "$cred")/cert.pem" "$HOME/.cloudflared/cert.pem" $(find "$HOME" -maxdepth 4 -name cert.pem 2>/dev/null); do
  [ -e "$c" ] && ko "$c is on this server: the account certificate belongs on the administration machine only"
done

echo "== mining credential"
grep -Eq "^SPQ_MINING_AUTH='miner:[0-9a-f]{32}[$][0-9a-f]{64}'$" "$env" && ok "SPQ_MINING_AUTH is a user with a salted hash, in single quotes" \
  || ko "SPQ_MINING_AUTH must be 'miner:<salt>\$<hash>', single quotes included (deploy/README.md, \"Mining credential\")"

echo "== watchtower"
# The command compose will run, not the line in the file: compose also reads "export X=", "X: " and "X = ".
mode=$(docker compose -f deploy/compose.yml --env-file "$env" config 2>/dev/null \
  | grep -A 1 'apps/watchtower/src/main\.ts' | sed -n '2s/^[^-]*- *["'\'']\{0,1\}--\([^"'\'']*\).*$/\1/p')
case "$mode" in
  dry-run) ok "the watchtower runs dry: it sends nothing" ;;
  live) ok "the watchtower is LIVE: it will send alerts (apps/watchtower/README.md, \"Before live mode\")" ;;
  "") ko "docker compose config does not give the watchtower's command: run it to see why" ;;
  *) ko "SPQ_WATCHTOWER_MODE='$mode' is neither dry-run nor live" ;;
esac

echo "== images"
policy=$(get SPQ_PULL_POLICY); policy=${policy:-never}
for var in SPQ_NODE_IMAGE SPQ_INDEXER_IMAGE SPQ_WATCHTOWER_IMAGE SPQ_GATEWAY_IMAGE SPQ_EXPLORER_IMAGE SPQ_WALLET_IMAGE; do
  ref=$(get "$var")
  if [ "$policy" = never ]; then
    [ -n "$lock" ] || { ko "SPQ_PULL_POLICY=never needs the images.lock written by deploy/images/export.sh"; break; }
    line=$(grep "^$var=" "$lock" | tail -n 1)
    want_ref=$(echo "$line" | cut -d' ' -f1 | cut -d= -f2-)
    want_id=$(echo "$line" | cut -d' ' -f2)
    want_cfg=$(echo "$line" | cut -d' ' -f3)
    have_id=$(docker image inspect -f '{{.Id}}' "$ref" 2>/dev/null)
    case "$ref" in spq.invalid/*) ;; *) ko "$var=$ref: a loaded image must be named spq.invalid/... (never resolvable on a registry)"; continue;; esac
    if [ "$ref" != "$want_ref" ]; then ko "$var=$ref, but the lock says $want_ref"
    elif [ -z "$have_id" ]; then ko "$var: $ref is not loaded (docker load)"
    elif [ "$have_id" != "$want_id" ] && [ "$have_id" != "$want_cfg" ]; then ko "$var: loaded image is $have_id, expected $want_id or $want_cfg"
    else ok "$var: $ref is the exported image (from $(echo "$line" | cut -d' ' -f4))"
    fi
  else
    echo "$ref" | grep -Eq '^ghcr\.io/z-korp/spq-[a-z]+@sha256:[0-9a-f]{64}$' && ok "$var is ours, pinned by digest" \
      || ko "$var='$ref' is not ghcr.io/z-korp/spq-<name>@sha256:<digest>"
  fi
done
# Another version of the node may not read this tag's format: it must be the commit the tag's own workflow builds.
want=$(sed -n 's/^  UPSTREAM_COMMIT: *//p' .github/workflows/images.yml)
built=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$(get SPQ_NODE_IMAGE)" 2>/dev/null)
[ -n "$want" ] && [ "$built" = "$want" ] && ok "the node image was built from upstream $want" \
  || ko "the node image was built from upstream '${built:-unknown}', not $want: take SPQ_NODE_IMAGE from this tag's Images run (or pull it first)"
# The wallet is built for given URLs (it calls the RPC from the browser): they must be these hostnames.
wallet=$(get SPQ_WALLET_IMAGE)
built=$(docker image inspect -f '{{index .Config.Labels "org.zkorp.spq.rpc-url"}}' "$wallet" 2>/dev/null)
[ "$built" = "https://$(get SPQ_RPC_HOST)" ] && ok "the wallet image was built for https://$(get SPQ_RPC_HOST)" \
  || ko "the wallet image was built for '${built}', not https://$(get SPQ_RPC_HOST) (rebuild it, or pull it first)"

echo "== $fails failed check(s)"
exit "$fails"
