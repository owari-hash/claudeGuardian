#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Please run as root: sudo bash install.sh"
  exit 1
fi

INSTALL_DIR="/opt/claude-guardian"
CONFIG_DIR="/etc/claude-guardian"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "=== 1. Checking Node.js ==="
if ! command -v node >/dev/null 2>&1; then
  echo "Installing Node.js 20 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
echo "Node version: $(node -v)"

echo "=== 2. Installing Claude Code CLI & PM2 ==="
npm install -g @anthropic-ai/claude-code
if ! command -v pm2 >/dev/null 2>&1; then
  npm install -g pm2
fi
echo "Claude version: $(claude --version || true)"
echo "PM2 version: $(pm2 -v || true)"

echo "=== 3. Creating claude-guard user & directories ==="
if ! id claude-guard >/dev/null 2>&1; then
  useradd -m -s /bin/bash claude-guard
fi
echo "claude-guard ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/claude-guard
chmod 440 /etc/sudoers.d/claude-guard

mkdir -p "$INSTALL_DIR" "$CONFIG_DIR" /var/backups/nginx
cp "$SCRIPT_DIR/package.json" "$INSTALL_DIR/"
cp "$SCRIPT_DIR/discord-bot.js" "$INSTALL_DIR/"
cp "$SCRIPT_DIR/guardian-monitor.sh" "$INSTALL_DIR/"
cp "$SCRIPT_DIR/fast-critical-probe.sh" "$INSTALL_DIR/"
cp "$SCRIPT_DIR/mongo-failover.js" "$INSTALL_DIR/"
cp "$SCRIPT_DIR/ecosystem.config.js" "$INSTALL_DIR/"
chmod +x "$INSTALL_DIR/guardian-monitor.sh" "$INSTALL_DIR/fast-critical-probe.sh" "$INSTALL_DIR/mongo-failover.js"

# Fix potential CRLF line endings if copied from Windows
sed -i 's/\r$//' "$INSTALL_DIR/guardian-monitor.sh" "$INSTALL_DIR/fast-critical-probe.sh" "$INSTALL_DIR/mongo-failover.js"

echo "=== 4. Installing Node dependencies (discord.js, dotenv) ==="
cd "$INSTALL_DIR"
npm install --production

echo "=== 5. Installing config & policy ==="
cp "$SCRIPT_DIR/POLICY.md" "$CONFIG_DIR/POLICY.md"
if [[ ! -f "$CONFIG_DIR/env" ]]; then
  cp "$SCRIPT_DIR/env.example" "$CONFIG_DIR/env"
  chmod 600 "$CONFIG_DIR/env"
  echo "Created $CONFIG_DIR/env — EDIT THIS FILE with your keys!"
fi
if [[ ! -f "$CONFIG_DIR/whitelist.ips" ]]; then
  cp "$SCRIPT_DIR/whitelist.ips.example" "$CONFIG_DIR/whitelist.ips"
fi

touch /var/log/claude-guardian.log
chmod 640 /var/log/claude-guardian.log

echo "=== 6. PM2 ready ==="
echo ""
echo "============================================"
echo " Installation complete!"
echo " Next steps:"
echo " 1) Sign in Claude CLI (monthly plan): sudo -u claude-guard -H claude auth login"
echo "    (or run 'claude setup-token' and set CLAUDE_CODE_OAUTH_TOKEN in /etc/claude-guardian/env)"
echo " 2) Edit secrets:   sudo nano /etc/claude-guardian/env"
echo " 3) Add safe IPs:   sudo nano /etc/claude-guardian/whitelist.ips"
echo " 4) Start with PM2: pm2 start /opt/claude-guardian/ecosystem.config.js && pm2 save"
echo " 5) Check status:   pm2 status && pm2 logs claude-guardian-bot"
echo "============================================"
