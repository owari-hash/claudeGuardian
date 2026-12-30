#!/usr/bin/env bash
set -euo pipefail

# Lightweight 1-minute critical probe ($0 AI cost when healthy).
# Triggers guardian-monitor.sh immediately on outage OR recovery.

ENV_FILE="/etc/claude-guardian/env"
PAUSE_FILE="/tmp/claude-guardian-paused-until"
CRITICAL_STATE_FILE="/tmp/claude-guardian-parkease-critical"
MONITOR_SCRIPT="/opt/claude-guardian/guardian-monitor.sh"

if [[ -f "$PAUSE_FILE" ]]; then
  PAUSED_UNTIL=$(cat "$PAUSE_FILE" 2>/dev/null || echo "0")
  if [[ "$PAUSED_UNTIL" =~ ^[0-9]+$ ]] && (( $(date +%s) < PAUSED_UNTIL )); then
    exit 0
  fi
  rm -f "$PAUSE_FILE"
fi

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

PARKEASE_HEALTH_URL="${PARKEASE_HEALTH_URL:-http://127.0.0.1:8091/health}"
PARKEASE_DB_URL="${PARKEASE_DB_URL:-http://127.0.0.1:8091/baazTuluv}"
PARKEASE_WEB_URL="${PARKEASE_WEB_URL:-http://127.0.0.1:3011}"
REDIS_HOST_CHK="${REDIS_HOST:-127.0.0.1}"
REDIS_PORT_CHK="${REDIS_PORT:-6379}"

DOWN=0

H_CODE=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 3 "$PARKEASE_HEALTH_URL" 2>/dev/null; true)
[[ "${H_CODE:-000}" != "200" ]] && DOWN=1

if [[ "$DOWN" -eq 0 ]]; then
  D_CODE=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 3 "$PARKEASE_DB_URL" 2>/dev/null; true)
  [[ "${D_CODE:-000}" != "200" ]] && DOWN=1
fi

if [[ "$DOWN" -eq 0 ]]; then
  W_CODE=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 3 "$PARKEASE_WEB_URL" 2>/dev/null; true)
  [[ "${W_CODE:-000}" == "000" || "${W_CODE:-000}" -ge 500 ]] && DOWN=1
fi

if [[ "$DOWN" -eq 0 ]]; then
  node -e '
    const net = require("net");
    const s = net.connect({ host: process.argv[1], port: Number(process.argv[2]) });
    s.setTimeout(2500);
    s.on("connect", () => s.write("PING\r\n"));
    s.on("data", (d) => { if (d.toString().includes("PONG")) { s.destroy(); process.exit(0); } });
    s.on("timeout", () => { s.destroy(); process.exit(1); });
    s.on("error", () => process.exit(1));
  ' "$REDIS_HOST_CHK" "$REDIS_PORT_CHK" 2>/dev/null || DOWN=1
fi

# Auto-promote healthy MongoDB SECONDARY -> PRIMARY seamlessly if PRIMARY is down ($0 AI cost)
if [[ "${MONGO_AUTO_FAILOVER:-false}" == "true" && -f "/opt/claude-guardian/mongo-failover.js" ]]; then
  node /opt/claude-guardian/mongo-failover.js --check >/dev/null 2>&1 || DOWN=1
fi

# Trigger full monitor immediately if down, OR if previously down and now recovered
if [[ "$DOWN" -eq 1 || -f "$CRITICAL_STATE_FILE" ]]; then
  exec bash "$MONITOR_SCRIPT"
fi
