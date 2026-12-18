#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
die() { echo "$*" >&2; exit 1; }
# v0.8.0 operator consent. No files, network calls or service changes before acceptance.
cat <<'TERMS'
HeyMom.me Attribution License 1.0 | v0.8.0
Keep visible, clickable links to https://cnerd.ai/ and https://heyshow.me/
where people start or join calls, even if you rename the app or charge for it.
Keep the license, release record and linked credits with copies.
Review ../LICENSE and ../RELEASE.md or open ../public/credits.html
https://github.com/mkintner/heymom/blob/v0.8.0/LICENSE
https://github.com/mkintner/heymom/blob/v0.8.0/RELEASE.md
TERMS
answer=${HEYMOM_ACCEPT_LICENSE:-}
if [[ -z "$answer" ]]; then
  read -r -p 'Type ACCEPT to agree as operator, or press Enter to cancel: ' answer || die "Installation cancelled."
  [[ "$answer" == ACCEPT ]] || die "Installation cancelled."
else
  [[ "$answer" == '0.8.0/1.0' ]] || die "Incorrect release or license version."
fi
[[ $EUID == 0 ]] || die "Run as root on a dedicated Linux VPS."
for tool in docker openssl getent ip curl ss; do
  command -v "$tool" >/dev/null || die "Install $tool first."
done
docker compose version >/dev/null
docker info >/dev/null
domain=${1:-}
[[ "$domain" =~ ^([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$ ]] || die "Supply a hostname such as call.example.org."
address=$(getent ahostsv4 "$domain" | awk '{print $1}' | sort -u)
[[ "$address" != *$'\n'* && -n "$address" ]] || die "Use one direct IPv4 A record."
ip -4 -o addr show scope global | awk '{split($4,a,"/"); print a[1]}' | grep -Fxq "$address" ||
  die "Point $domain directly at this server's public IPv4 address first. Disable DNS proxying."
[[ ! -e .env && ! -e private ]] || die "Existing configuration found. Keep it and use docker compose up -d --build --wait."
[[ -z $(docker ps -aq --filter label=com.docker.compose.project=heymom-selfhost) ]] || die "A self-hosted project already exists."
[[ -z $(ss -H -lntu 'sport = :80 or sport = :443 or sport = :3478 or ( sport >= :55000 and sport <= :55063 )') ]] ||
  die "A required port is occupied. Use a fresh VPS."
mkdir -m 700 private
printf 'Accepted HeyMom.me v0.8.0 Attribution License 1.0 %s\n' "$(date -u +%FT%TZ)" > private/license-acceptance.txt
secret=$(openssl rand -hex 32)
printf 'DOMAIN=%s\nTURN_SECRET=%s\n' "$domain" "$secret" > .env
cat > private/turnserver.conf <<CONFIG
listening-ip=$address
relay-ip=$address
listening-port=3478
min-port=55000
max-port=55063
realm=$domain
use-auth-secret
static-auth-secret=$secret
fingerprint
no-cli
no-tls
no-dtls
no-tcp-relay
no-multicast-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
user-quota=8
total-quota=32
log-file=stdout
pidfile=/tmp/turnserver.pid
CONFIG
chown 65534:65534 private/turnserver.conf
chmod 400 private/turnserver.conf
docker compose up -d --build --wait
curl -fsS --retry 12 --retry-delay 5 --retry-all-errors --max-time 8 "https://$domain/healthz"
ss -H -lun 'sport = :3478' | grep -Fq "$address:3478" || die "Check docker compose logs relay"
echo
echo "Open https://$domain/ on two networks and try a call. Keep private/ and .env confidential."
