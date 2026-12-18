#!/usr/bin/env bash
set -euo pipefail

# Watches OCI Ashburn ADs for an Always-Free VM.Standard.A1.Flex slot (4/24, 2/12, or 1/6)
# and automatically deploys & verifies LuckyNonce + Bitcoin Core once provisioned.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_SRC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
OCI_ENV_FILE="${OCI_ENV_FILE:-$HOME/.oci/luckynonce-catch.env}"

if [[ -f "$OCI_ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$OCI_ENV_FILE"
fi

for var in OCI_PROFILE OCI_TENANCY OCI_SUBNET_ID OCI_IMAGE_ID OCI_ADS SSH_PUB SSH_KEY; do
  if [[ -z "${!var:-}" ]]; then
    echo "ERROR: Missing required variable '$var' (set in $OCI_ENV_FILE or environment)." >&2
    exit 1
  fi
done

POLL_SECONDS="${POLL_SECONDS:-60}"
DISPLAY_NAME="${DISPLAY_NAME:-luckynonce-mainnet}"
read -r -a ADS_ARR <<< "$OCI_ADS"
if [[ ${#ADS_ARR[@]} -eq 0 ]]; then
  echo "ERROR: OCI_ADS is empty." >&2
  exit 1
fi

oci_cmd() {
  SUPPRESS_LABEL_WARNING=True oci --profile "$OCI_PROFILE" "$@"
}

ts() {
  date '+%Y-%m-%d %H:%M:%S'
}

extract_short_reason() {
  python3 -c '
import json, re, sys
raw = sys.stdin.read()
m = re.search(r"\{.*\}", raw, re.S)
if m:
    try:
        d = json.loads(m.group(0))
        code = d.get("code") or d.get("status") or "Error"
        msg = (d.get("message") or "").strip().rstrip(".")
        print(f"{code}: {msg}" if msg else str(code))
        sys.exit(0)
    except Exception:
        pass
lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
print(lines[-1][:140] if lines else "Unknown error")
'
}

is_fatal_oci_error() {
  local err="$1"
  if [[ "$err" == *'"status": 401'* ]] || [[ "$err" == *'NotAuthenticated'* ]] \
    || [[ "$err" == *'LimitExceeded'* ]] || [[ "$err" == *'QuotaExceeded'* ]] \
    || [[ "$err" == *'"status": 400'* ]] || [[ "$err" == *'"status": 404'* ]] \
    || [[ "$err" == *'NotAuthorizedOrNotFound'* ]]; then
    return 0
  fi
  return 1
}

launch_a1_instance() {
  local ad="$1"
  local ocpus="$2"
  local mem="$3"
  local shape_cfg="{\"ocpus\":${ocpus},\"memoryInGBs\":${mem}}"
  oci_cmd compute instance launch \
    --no-retry \
    --compartment-id "$OCI_TENANCY" \
    --availability-domain "$ad" \
    --display-name "$DISPLAY_NAME" \
    --shape "VM.Standard.A1.Flex" \
    --shape-config "$shape_cfg" \
    --subnet-id "$OCI_SUBNET_ID" \
    --assign-public-ip true \
    --image-id "$OCI_IMAGE_ID" \
    --boot-volume-size-in-gbs 100 \
    --ssh-authorized-keys-file "$SSH_PUB" \
    --query 'data.id' \
    --raw-output 2>&1
}

echo "[$(ts)] Starting Always-Free VM.Standard.A1.Flex auto-catcher (profile=$OCI_PROFILE, ADs=${#ADS_ARR[@]}, poll=${POLL_SECONDS}s)"

INSTANCE_ID=""
ATTEMPT=0

while true; do
  ATTEMPT=$((ATTEMPT + 1))

  set +e
  EXISTING_OUT=$(oci_cmd compute instance list \
    --no-retry \
    --compartment-id "$OCI_TENANCY" \
    --display-name "$DISPLAY_NAME" \
    --query 'data[?"lifecycle-state"!=`TERMINATED`]|[0].id' \
    --raw-output 2>&1)
  EXISTING_RC=$?
  set -e

  if [[ $EXISTING_RC -ne 0 ]]; then
    if is_fatal_oci_error "$EXISTING_OUT"; then
      echo "[$(ts)] FATAL error checking existing instances:" >&2
      echo "$EXISTING_OUT" >&2
      exit 1
    fi
  elif [[ -n "${EXISTING_OUT:-}" && "$EXISTING_OUT" != "None" && "$EXISTING_OUT" != "null" && "$EXISTING_OUT" == ocid1.instance.* ]]; then
    INSTANCE_ID="$EXISTING_OUT"
    echo "[$(ts)] Found existing active instance $INSTANCE_ID ($DISPLAY_NAME)"
    break
  fi

  BEST_SLOT=""
  BEST_RANK=99
  CAP_SUMMARY="OUT_OF_HOST_CAPACITY"

  for ad in "${ADS_ARR[@]}"; do
    set +e
    CAP_OUT=$(oci_cmd compute compute-capacity-report create \
      --no-retry \
      --compartment-id "$OCI_TENANCY" \
      --availability-domain "$ad" \
      --shape-availabilities '[{"instanceShape":"VM.Standard.A1.Flex","instanceShapeConfig":{"ocpus":4,"memoryInGBs":24}},{"instanceShape":"VM.Standard.A1.Flex","instanceShapeConfig":{"ocpus":2,"memoryInGBs":12}},{"instanceShape":"VM.Standard.A1.Flex","instanceShapeConfig":{"ocpus":1,"memoryInGBs":6}}]' 2>&1)
    CAP_RC=$?
    set -e

    if [[ $CAP_RC -ne 0 ]]; then
      if is_fatal_oci_error "$CAP_OUT"; then
        echo "[$(ts)] FATAL error querying capacity report for $ad:" >&2
        echo "$CAP_OUT" >&2
        exit 1
      fi
      CAP_SUMMARY="REPORT_ERR($(printf '%s' "$CAP_OUT" | extract_short_reason))"
      continue
    fi

    PARSED=$(printf '%s' "$CAP_OUT" | python3 -c '
import json, re, sys
raw = sys.stdin.read()
m = re.search(r"\{.*\}", raw, re.S)
if not m:
    sys.exit(0)
data = json.loads(m.group(0)).get("data", {})
best = None
for item in data.get("shape-availabilities", []):
    if item.get("availability-status") != "AVAILABLE":
        continue
    cfg = item.get("instance-shape-config") or {}
    ocpus = int(float(cfg.get("ocpus", 0)))
    mem = int(float(cfg.get("memory-in-gbs", 0)))
    rank = {4: 1, 2: 2, 1: 3}.get(ocpus, 99)
    if best is None or rank < best[0]:
        best = (rank, ocpus, mem)
if best:
    print(f"{best[0]} {best[1]} {best[2]}")
')
    if [[ -n "$PARSED" ]]; then
      read -r RANK OCPUS MEM <<< "$PARSED"
      if [[ "$RANK" -lt "$BEST_RANK" ]]; then
        BEST_RANK="$RANK"
        BEST_SLOT="${ad} ${OCPUS} ${MEM}"
      fi
      if [[ "$BEST_RANK" -eq 1 ]]; then
        break
      fi
    fi
  done

  if [[ -n "$BEST_SLOT" ]]; then
    read -r TARGET_AD TARGET_OCPUS TARGET_MEM <<< "$BEST_SLOT"
    CAP_SUMMARY="AVAILABLE(${TARGET_AD} ${TARGET_OCPUS}/${TARGET_MEM}GB)"
  else
    AD_IDX=$(( (ATTEMPT - 1) % ${#ADS_ARR[@]} ))
    TARGET_AD="${ADS_ARR[$AD_IDX]}"
    if (( ATTEMPT % 4 == 0 )); then
      TARGET_OCPUS=2
      TARGET_MEM=12
    else
      TARGET_OCPUS=4
      TARGET_MEM=24
    fi
  fi

  set +e
  LAUNCH_OUT=$(launch_a1_instance "$TARGET_AD" "$TARGET_OCPUS" "$TARGET_MEM")
  LAUNCH_RC=$?
  set -e

  if [[ $LAUNCH_RC -eq 0 && "$LAUNCH_OUT" == ocid1.instance.* ]]; then
    INSTANCE_ID="$LAUNCH_OUT"
    echo "[$(ts)] attempt=#${ATTEMPT} LAUNCHED $INSTANCE_ID in $TARGET_AD (${TARGET_OCPUS} OCPU / ${TARGET_MEM} GB)"
    break
  fi

  if is_fatal_oci_error "$LAUNCH_OUT"; then
    echo "[$(ts)] FATAL error on launch attempt=#${ATTEMPT} ($TARGET_AD ${TARGET_OCPUS}/${TARGET_MEM}GB):" >&2
    echo "$LAUNCH_OUT" >&2
    exit 1
  fi

  SHORT_REASON=$(printf '%s' "$LAUNCH_OUT" | extract_short_reason)
  echo "[$(ts)] attempt=#${ATTEMPT} cap=${CAP_SUMMARY} probe=${TARGET_AD} ${TARGET_OCPUS}/${TARGET_MEM}GB -> ${SHORT_REASON} | next check in ${POLL_SECONDS}s"
  sleep "$POLL_SECONDS"
done

echo "[$(ts)] Waiting for RUNNING state on $INSTANCE_ID..."
STATE=""
for _ in $(seq 1 60); do
  STATE=$(oci_cmd compute instance get --instance-id "$INSTANCE_ID" \
    --query 'data."lifecycle-state"' --raw-output 2>/dev/null || true)
  if [[ "$STATE" == "RUNNING" ]]; then
    break
  fi
  if [[ "$STATE" == "TERMINATED" || "$STATE" == "TERMINATING" ]]; then
    echo "[$(ts)] ERROR: Instance $INSTANCE_ID entered state $STATE" >&2
    exit 1
  fi
  sleep 5
done
if [[ "$STATE" != "RUNNING" ]]; then
  echo "[$(ts)] ERROR: Timed out waiting for RUNNING state on $INSTANCE_ID (last state=$STATE)" >&2
  exit 1
fi

INSTANCE_META=$(oci_cmd compute instance get --instance-id "$INSTANCE_ID" \
  --query 'data.{ad:"availability-domain",ocpus:"shape-config".ocpus,mem:"shape-config"."memory-in-gbs"}' 2>/dev/null)
read -r LAUNCHED_AD SHAPE_OCPUS SHAPE_MEM DBCACHE_MB <<< "$(printf '%s' "$INSTANCE_META" | python3 -c '
import json, re, sys
raw = sys.stdin.read()
m = re.search(r"\{.*\}", raw, re.S)
d = json.loads(m.group(0)) if m else {}
mem = int(round(float(d.get("mem", 6))))
ocpus = int(round(float(d.get("ocpus", 1))))
db = 4096 if mem >= 20 else (3072 if mem >= 10 else 2048)
print(d.get("ad", ""), ocpus, mem, db)
')"

PUBLIC_IP=$(oci_cmd compute instance list-vnics \
  --instance-id "$INSTANCE_ID" \
  --query 'data[0]."public-ip"' \
  --raw-output)

if [[ -z "${PUBLIC_IP:-}" || "$PUBLIC_IP" == "None" || "$PUBLIC_IP" == "null" ]]; then
  echo "[$(ts)] ERROR: Failed to obtain public IPv4 for $INSTANCE_ID" >&2
  exit 1
fi

echo "[$(ts)] Instance RUNNING: ip=$PUBLIC_IP ad=$LAUNCHED_AD shape=${SHAPE_OCPUS}OCPU/${SHAPE_MEM}GB dbcache=${DBCACHE_MB}MB"

SSH_OPTS=(-i "$SSH_KEY" -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=10)

echo "[$(ts)] Waiting for SSH on ubuntu@${PUBLIC_IP}..."
SSH_UP=0
for i in $(seq 1 36); do
  if ssh "${SSH_OPTS[@]}" "ubuntu@${PUBLIC_IP}" 'echo SSH_READY' >/dev/null 2>&1; then
    SSH_UP=1
    break
  fi
  sleep 5
done

if [[ $SSH_UP -ne 1 ]]; then
  echo "[$(ts)] ERROR: Timed out waiting for SSH on ubuntu@${PUBLIC_IP}" >&2
  exit 1
fi
echo "[$(ts)] SSH ready on ubuntu@${PUBLIC_IP}"

echo "[$(ts)] Uploading LuckyNonce workspace to /opt/luckynonce..."
ssh "${SSH_OPTS[@]}" "ubuntu@${PUBLIC_IP}" "sudo mkdir -p /opt/luckynonce && sudo chown -R ubuntu:ubuntu /opt/luckynonce"
COPYFILE_DISABLE=1 tar \
  --exclude='.git' \
  --exclude='.env' \
  --exclude='data' \
  --exclude='node_modules' \
  --exclude='.DS_Store' \
  --exclude='regtest-data' \
  --exclude='miner/luckynonce-miner' \
  --exclude='miner/luckynonce-miner.exe' \
  -czf - -C "$APP_SRC_DIR" . | ssh "${SSH_OPTS[@]}" "ubuntu@${PUBLIC_IP}" "tar -xzf - -C /opt/luckynonce"

echo "[$(ts)] Running deploy/setup-oracle-arm.sh on remote host..."
ssh "${SSH_OPTS[@]}" "ubuntu@${PUBLIC_IP}" \
  "sudo APP_DIR=/opt/luckynonce DOMAIN=':80' STRATUM_PUBLIC_HOST='${PUBLIC_IP}' DBCACHE_MB='${DBCACHE_MB}' bash /opt/luckynonce/deploy/setup-oracle-arm.sh"

echo "[$(ts)] Verifying live external endpoints..."
HEALTH_JSON=$(curl -fsS "http://${PUBLIC_IP}/api/health")
printf '%s' "$HEALTH_JSON" | node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync(0, "utf8"));
if (!d.ok || d.chain !== "mainnet") {
  console.error("Health check failed:", d);
  process.exit(1);
}
console.log("Health verified:", JSON.stringify(d));
'

STATE_JSON=$(curl -fsS "http://${PUBLIC_IP}/api/state")
printf '%s' "$STATE_JSON" | node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync(0, "utf8"));
if (!d.node?.ok || !d.stratum?.enabled || d.stratum?.port !== 3333) {
  console.error("State check failed:", { node: d.node, stratum: d.stratum });
  process.exit(1);
}
console.log("State verified:", JSON.stringify({ node: d.node, stratum: d.stratum }));
'

PUBLIC_IP="$PUBLIC_IP" node -e '
const net = require("net");
const host = process.env.PUBLIC_IP;
const sock = net.createConnection({ host, port: 3333 });
sock.setTimeout(10000);
let buf = "";
sock.on("connect", () => {
  sock.write(JSON.stringify({ id: 1, method: "mining.subscribe", params: ["probe/1.0"] }) + "\n");
});
sock.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const nl = buf.indexOf("\n");
  if (nl === -1) return;
  const line = buf.slice(0, nl).trim();
  const msg = JSON.parse(line);
  if (msg.error !== null || !Array.isArray(msg.result) || !msg.result[1]) {
    console.error("Stratum subscribe failed:", msg);
    process.exit(1);
  }
  console.log("Stratum verified: extranonce1=" + msg.result[1]);
  sock.destroy();
  process.exit(0);
});
sock.on("timeout", () => { console.error("Stratum TCP timeout"); process.exit(1); });
sock.on("error", (err) => { console.error("Stratum TCP error:", err.message); process.exit(1); });
'

echo "[$(ts)] Checking initial Mainnet bitcoind IBD status..."
BTC_INFO=$(ssh "${SSH_OPTS[@]}" "ubuntu@${PUBLIC_IP}" \
  "sudo -u bitcoin bitcoin-cli -conf=/etc/bitcoin/bitcoin.conf -datadir=/var/lib/bitcoin getblockchaininfo" 2>&1 || true)
echo "$BTC_INFO"

cat <<EOF

DEPLOY_COMPLETE
  INSTANCE_ID: $INSTANCE_ID
  PUBLIC_IP:   $PUBLIC_IP
  AD:          $LAUNCHED_AD
  SHAPE:       VM.Standard.A1.Flex (${SHAPE_OCPUS} OCPU / ${SHAPE_MEM} GB RAM / 100 GB boot)
  HTTP_URL:    http://${PUBLIC_IP}/
  STRATUM:     stratum+tcp://${PUBLIC_IP}:3333
  HTTPS_CMD:   ssh -i ${SSH_KEY} ubuntu@${PUBLIC_IP} "cd /opt/luckynonce && sudo sed -i 's|^DOMAIN=.*|DOMAIN=luckynonce.com|' .env && sudo docker compose up -d caddy"
EOF
