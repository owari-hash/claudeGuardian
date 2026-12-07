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

echo "=== 2. Installing Claude Code CLI ==="
npm install -g @anthropic-ai/claude-code
echo "Claude version: $(claude --version || true)"

echo "=== 3. Copying files to $INSTALL_DIR ==="
mkdir -p "$INSTALL_DIR" "$CONFIG_DIR" /var/backups/nginx
cp "$SCRIPT_DIR/package.json" "$INSTALL_DIR/"
cp "$SCRIPT_DIR/discord-bot.js" "$INSTALL_DIR/"
cp "$SCRIPT_DIR/guardian-monitor.sh" "$INSTALL_DIR/"
chmod +x "$INSTALL_DIR/guardian-monitor.sh"

# Fix potential CRLF line endings if copied from Windows
sed -i 's/\r$//' "$INSTALL_DIR/guardian-monitor.sh"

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

echo "=== 6. Installing systemd services ==="
cp "$SCRIPT_DIR/systemd/claude-guardian-bot.service" /etc/systemd/system/
cp "$SCRIPT_DIR/systemd/claude-guardian-monitor.service" /etc/systemd/system/
cp "$SCRIPT_DIR/systemd/claude-guardian-monitor.timer" /etc/systemd/system/

systemctl daemon-reload
systemctl enable claude-guardian-monitor.timer
systemctl enable claude-guardian-bot.service

echo ""
echo "============================================"
echo " Installation complete!"
echo " Next steps:"
echo " 1) Edit secrets:   sudo nano /etc/claude-guardian/env"
echo " 2) Add safe IPs:   sudo nano /etc/claude-guardian/whitelist.ips"
echo " 3) Start services: sudo systemctl start claude-guardian-bot claude-guardian-monitor.timer"
echo " 4) Check status:   sudo systemctl status claude-guardian-bot"
echo "============================================"
