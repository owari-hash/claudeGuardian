#!/usr/bin/env bash
set -euo pipefail

ENV_FILE="/etc/claude-guardian/env"
POLICY_FILE="/etc/claude-guardian/POLICY.md"
WHITELIST_FILE="/etc/claude-guardian/whitelist.ips"
LOG_FILE="/var/log/claude-guardian.log"
LOCK_FILE="/var/lock/claude-guardian-monitor.lock"

# Prevent overlapping runs
exec 200>"$LOCK_FILE"
flock -n 200 || exit 0

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

MONITOR_MODEL="${CLAUDE_MONITOR_MODEL:-haiku}"
MAX_TURNS="${CLAUDE_MONITOR_MAX_TURNS:-8}"

ISSUES=()
SNAPSHOT=""

# 1. Disk check (>= 85%)
DISK_WARN=$(df -P / | awk 'NR==2 {gsub(/%/,"",$5); if ($5+0 >= 85) print $5"% used on "$6}')
if [[ -n "$DISK_WARN" ]]; then
  ISSUES+=("DISK: $DISK_WARN")
  SNAPSHOT+=$'\n=== DISK ===\n'"$(df -h /)"
fi

# 2. Memory check (available < 10%)
MEM_WARN=$(free -m | awk 'NR==2 { if ($2>0 && ($7/$2)*100 < 10) printf "Low RAM: %dMB available / %dMB total\n", $7, $2 }')
if [[ -n "$MEM_WARN" ]]; then
  ISSUES+=("MEMORY: $MEM_WARN")
  SNAPSHOT+=$'\n=== MEMORY ===\n'"$(free -m)"
fi

# 3. PM2 process health
if command -v pm2 >/dev/null 2>&1; then
  PM2_BAD=$(pm2 jlist 2>/dev/null | node -e '
    let d=""; process.stdin.on("data",c=>d+=c); process.stdin.on("end",()=>{
      try {
        const list = JSON.parse(d || "[]");
        const bad = list.filter(p => p.name !== "claude-guardian-monitor" && p.pm2_env?.status !== "online")
          .map(p => `${p.name}:${p.pm2_env?.status}(restarts=${p.pm2_env?.restart_time})`);
        if (bad.length) console.log(bad.join(", "));
      } catch {}
    });
  ' || true)
  if [[ -n "$PM2_BAD" ]]; then
    ISSUES+=("PM2: $PM2_BAD")
    SNAPSHOT+=$'\n=== PM2 ===\n'"$(pm2 list --no-color 2>/dev/null || true)"
    SNAPSHOT+=$'\n=== PM2 ERR LOGS (last 60 lines) ===\n'"$(pm2 logs --err --lines 60 --nostream --raw 2>/dev/null | tail -n 60 || true)"
  fi
fi

# 4. Nginx error spike / config check
if command -v nginx >/dev/null 2>&1; then
  if ! nginx -t >/dev/null 2>&1; then
    ISSUES+=("NGINX: nginx -t failed")
    SNAPSHOT+=$'\n=== NGINX TEST ===\n'"$(nginx -t 2>&1 || true)"
  fi
  if [[ -f /var/log/nginx/error.log ]]; then
    ERR_COUNT=$(tail -n 200 /var/log/nginx/error.log 2>/dev/null | grep -cE "\[(emerg|alert|crit|error)\]" || true)
    if [[ "${ERR_COUNT:-0}" -ge 15 ]]; then
      ISSUES+=("NGINX_ERRORS: $ERR_COUNT recent errors in error.log")
      SNAPSHOT+=$'\n=== NGINX ERROR LOG (last 40) ===\n'"$(tail -n 40 /var/log/nginx/error.log 2>/dev/null || true)"
    fi
  fi
fi

# 5. SSH brute-force check (>= 15 failed attempts in last 500 auth.log lines)
if [[ -f /var/log/auth.log ]]; then
  BRUTE_IPS=$(tail -n 500 /var/log/auth.log 2>/dev/null \
    | grep -E "Failed password|Invalid user" \
    | grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3}' \
    | sort | uniq -c | awk '$1 >= 15 {print $2"("$1")"}' || true)
  if [[ -n "$BRUTE_IPS" ]]; then
    ISSUES+=("SSH_BRUTEFORCE: $BRUTE_IPS")
    SNAPSHOT+=$'\n=== SSH FAILED TOP IPS ===\n'"$BRUTE_IPS"
  fi
fi

# Exit silently with $0 AI cost if server is healthy
if [[ ${#ISSUES[@]} -eq 0 ]]; then
  exit 0
fi

TIMESTAMP=$(date '+%Y-%m-%d %H:%M:%S')
ISSUE_SUMMARY=$(printf '%s; ' "${ISSUES[@]}")
echo "[$TIMESTAMP] ANOMALY DETECTED: $ISSUE_SUMMARY" >> "$LOG_FILE"

PROMPT="MODE=monitor
Read and strictly follow $POLICY_FILE.
Whitelist file (never ban these IPs): $WHITELIST_FILE

Detected anomalies at $TIMESTAMP:
$ISSUE_SUMMARY

Bounded system snapshot:
$SNAPSHOT

Diagnose the issue, take ONLY safe autonomous actions allowed in MODE=monitor, and output a concise summary (max 15 lines) of:
1. What happened
2. What action you took
3. Current status"

if [[ $EUID -eq 0 ]]; then
  AI_OUTPUT=$(runuser -u claude-guard -- env \
    "ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY:-}" \
    "HOME=/home/claude-guard" \
    claude -p "$PROMPT" \
    --model "$MONITOR_MODEL" \
    --max-turns "$MAX_TURNS" \
    --dangerously-skip-permissions 2>&1 || true)
else
  AI_OUTPUT=$(claude -p "$PROMPT" \
    --model "$MONITOR_MODEL" \
    --max-turns "$MAX_TURNS" \
    --dangerously-skip-permissions 2>&1 || true)
fi

echo "[$TIMESTAMP] CLAUDE RESPONSE:" >> "$LOG_FILE"
echo "$AI_OUTPUT" >> "$LOG_FILE"
echo "----------------------------------------" >> "$LOG_FILE"

# Send alert to Discord if configured
if [[ -n "${DISCORD_BOT_TOKEN:-}" && -n "${DISCORD_ALERT_CHANNEL_ID:-}" ]]; then
  SHORT_MSG=$(printf "🚨 **Server Alert (%s)**\n**Detected:** %s\n\n%s" "$(hostname)" "$ISSUE_SUMMARY" "$AI_OUTPUT" | head -c 1900)
  PAYLOAD=$(node -e 'console.log(JSON.stringify({content: process.argv[1]}))' "$SHORT_MSG")
  curl -sS -X POST "https://discord.com/api/v10/channels/${DISCORD_ALERT_CHANNEL_ID}/messages" \
    -H "Authorization: Bot ${DISCORD_BOT_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "$PAYLOAD" >/dev/null || true
fi
