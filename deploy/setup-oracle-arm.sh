#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# One-command LuckyNonce + Pruned Bitcoin Core 32.1 setup for Oracle Cloud
# Always-Free Ubuntu 24.04 ARM64 (VM.Standard.A1.Flex).
#
# Usage (as root / sudo on the VM inside APP_DIR, e.g. /opt/luckynonce):
#   sudo bash deploy/setup-oracle-arm.sh
# Or with a custom domain for automatic HTTPS:
#   sudo DOMAIN=luckynonce.com STRATUM_PUBLIC_HOST=luckynonce.com bash deploy/setup-oracle-arm.sh

set -euo pipefail

APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
DOMAIN="${DOMAIN:-:80}"
BITCOIN_VERSION="${BITCOIN_VERSION:-32.1}"
DBCACHE_MB="${DBCACHE_MB:-4096}"
ARCH="$(uname -m)"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Please run as root (e.g. sudo bash $0)" >&2
  exit 1
fi

if [[ "${ARCH}" != "aarch64" && "${ARCH}" != "arm64" && "${ARCH}" != "x86_64" ]]; then
  echo "Unsupported architecture: ${ARCH}" >&2
  exit 1
fi

BTC_ARCH="aarch64-linux-gnu"
if [[ "${ARCH}" == "x86_64" ]]; then
  BTC_ARCH="x86_64-linux-gnu"
fi

echo "[1/7] Installing system prerequisites & Docker..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg jq openssl tar iptables-persistent >/dev/null

if ! command -v docker >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-compose-plugin >/dev/null
fi
systemctl enable --now docker

echo "[2/7] Opening Oracle Ubuntu iptables rules (80/tcp, 443/tcp, 443/udp, 3333/tcp)..."
open_port() {
  local proto="$1" port="$2"
  if ! iptables -C INPUT -m state --state NEW -p "${proto}" --dport "${port}" -j ACCEPT >/dev/null 2>&1; then
    local reject_line
    reject_line="$(iptables -L INPUT --line-numbers -n | awk '/REJECT|DROP/ {print $1; exit}')"
    if [[ -n "${reject_line}" ]]; then
      iptables -I INPUT "${reject_line}" -m state --state NEW -p "${proto}" --dport "${port}" -j ACCEPT
    else
      iptables -A INPUT -m state --state NEW -p "${proto}" --dport "${port}" -j ACCEPT
    fi
  fi
}
open_port tcp 80
open_port tcp 443
open_port udp 443
open_port tcp 3333

open_local_rpc() {
  if ! iptables -C INPUT -s 172.28.0.0/24 -p tcp --dport 8332 -j ACCEPT >/dev/null 2>&1; then
    local reject_line
    reject_line="$(iptables -L INPUT --line-numbers -n | awk '/REJECT|DROP/ {print $1; exit}')"
    if [[ -n "${reject_line}" ]]; then
      iptables -I INPUT "${reject_line}" -s 172.28.0.0/24 -p tcp --dport 8332 -j ACCEPT
    else
      iptables -A INPUT -s 172.28.0.0/24 -p tcp --dport 8332 -j ACCEPT
    fi
  fi
}
open_local_rpc

netfilter-persistent save >/dev/null 2>&1 || true

PUBLIC_IP="${PUBLIC_IP:-$(curl -fsS --max-time 3 https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')}"
STRATUM_PUBLIC_HOST="${STRATUM_PUBLIC_HOST:-${PUBLIC_IP}}"

echo "[3/7] Installing Bitcoin Core ${BITCOIN_VERSION} (${BTC_ARCH})..."
if ! command -v bitcoind >/dev/null 2>&1 || ! bitcoind --version | grep -q "v${BITCOIN_VERSION}"; then
  TMP_BTC="$(mktemp -d)"
  trap 'rm -rf "${TMP_BTC}"' EXIT
  BASE_URL="https://bitcoincore.org/bin/bitcoin-core-${BITCOIN_VERSION}"
  TARBALL="bitcoin-${BITCOIN_VERSION}-${BTC_ARCH}.tar.gz"
  curl -fsSL "${BASE_URL}/SHA256SUMS" -o "${TMP_BTC}/SHA256SUMS"
  curl -fsSL "${BASE_URL}/${TARBALL}" -o "${TMP_BTC}/${TARBALL}"
  (cd "${TMP_BTC}" && grep " ${TARBALL}\$" SHA256SUMS | sha256sum -c -)
  tar -xzf "${TMP_BTC}/${TARBALL}" -C "${TMP_BTC}"
  install -m 0755 "${TMP_BTC}/bitcoin-${BITCOIN_VERSION}/bin/bitcoind" /usr/local/bin/bitcoind
  install -m 0755 "${TMP_BTC}/bitcoin-${BITCOIN_VERSION}/bin/bitcoin-cli" /usr/local/bin/bitcoin-cli
fi

echo "[4/7] Configuring /etc/bitcoin/bitcoin.conf & RPC credentials..."
id -u bitcoin >/dev/null 2>&1 || useradd --system --home /var/lib/bitcoin --shell /usr/sbin/nologin bitcoin
install -d -o bitcoin -g bitcoin -m 0750 /etc/bitcoin /var/lib/bitcoin

RPC_PASS=""
if [[ -f /etc/bitcoin/bitcoin.conf ]]; then
  RPC_PASS="$(awk -F= '/^rpcpassword=/{print $2; exit}' /etc/bitcoin/bitcoin.conf || true)"
fi
if [[ -z "${RPC_PASS}" ]]; then
  RPC_PASS="$(openssl rand -hex 24)"
fi

cat > /etc/bitcoin/bitcoin.conf <<EOF
server=1
prune=550
blockmaxweight=3990000
dbcache=${DBCACHE_MB}
listen=1
maxconnections=40
printtoconsole=0
disablewallet=1

rpcuser=luckynonce
rpcpassword=${RPC_PASS}

[main]
rpcbind=127.0.0.1
rpcbind=172.28.0.1
rpcallowip=127.0.0.1
rpcallowip=172.28.0.0/24
rpcport=8332
EOF
chown bitcoin:bitcoin /etc/bitcoin/bitcoin.conf
chmod 0640 /etc/bitcoin/bitcoin.conf

echo "[5/7] Writing ${APP_DIR}/.env & launching Docker Compose (creates 172.28.0.1 gateway)..."
cat > "${APP_DIR}/.env" <<EOF
ALLOW_MAINNET=true
BITCOIN_NETWORK=mainnet
BITCOIN_RPC_MOCK=false
BITCOIN_RPC_URL=http://host.docker.internal:8332
BITCOIN_RPC_USER=luckynonce
BITCOIN_RPC_PASSWORD=${RPC_PASS}

HOST=0.0.0.0
PORT=8080
TRUST_PROXY=true
DOMAIN=${DOMAIN}

STRATUM_ENABLED=true
STRATUM_PORT=3333
STRATUM_PUBLIC_HOST=${STRATUM_PUBLIC_HOST}

ROOM_CAPACITY=15
ROUND_SECONDS=600
LOBBY_SECONDS=45
EOF
chmod 0600 "${APP_DIR}/.env"

(cd "${APP_DIR}" && docker compose up -d --build)

echo "[6/7] Installing & starting bitcoind systemd service..."
cat > /etc/systemd/system/bitcoind.service <<'EOF'
[Unit]
Description=Bitcoin Core Daemon (Pruned Mainnet for LuckyNonce)
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=bitcoin
Group=bitcoin
ExecStart=/usr/local/bin/bitcoind -conf=/etc/bitcoin/bitcoin.conf -datadir=/var/lib/bitcoin
Restart=always
RestartSec=10
TimeoutStopSec=120
PrivateTmp=true
ProtectSystem=full
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now bitcoind

echo "[7/7] Verifying LuckyNonce + bitcoind..."
sleep 2
curl -fsS http://127.0.0.1/api/health || echo "(Caddy still starting — check 'docker compose logs')"
echo ""
echo "LuckyNonce Web UI : http://${PUBLIC_IP}/  (or https://${DOMAIN} when DOMAIN is set)"
echo "Stratum v1 TCP    : stratum+tcp://${STRATUM_PUBLIC_HOST}:3333"
echo "Node sync status  : sudo -u bitcoin bitcoin-cli -conf=/etc/bitcoin/bitcoin.conf -datadir=/var/lib/bitcoin getblockchaininfo"
