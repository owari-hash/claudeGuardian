# Claude Server Guardian (Autonomous Monitor + Discord Control)

24/7 autonomous server security, error recovery, and natural-language remote administration via Discord + Claude Code CLI.

## Features
- **Zero-cost pre-checks every 5 minutes:** Disk, RAM, PM2 status/crash loops, Nginx config/errors, SSH brute-force IPs. Only calls Claude when an anomaly is detected.
- **Autonomous healing (`MODE=monitor`):** Restarts crashed PM2 apps, bans brute-force IPs (respecting `whitelist.ips`), cleans old logs if disk >= 85%, sends warnings to `#server-alerts`, and routes critical outages + recovery cards to `#server-critical`.
- **Admin remote control (`MODE=command`):** Message `#server-control` from your verified Discord user ID to run `git pull && build && pm2 reload`, update Nginx + SSL (`nginx -t` + auto-rollback), create new projects, inspect errors, or `reboot`.
- **Built-in free commands:** `!status`, `!logs`, `!help` ($0 AI cost).

---

## Step 1: Create Your Discord Bot (2 minutes)
1. Go to [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** (e.g. `Server Guardian`).
2. Go to **Bot** → **Reset Token** → copy `DISCORD_BOT_TOKEN`.
3. Under **Bot → Privileged Gateway Intents**, enable **Message Content Intent** (required so the bot can read your commands!).
4. Go to **OAuth2 → URL Generator**:
   - Scopes: `bot`
   - Bot Permissions: `Send Messages`, `Read Message History`, `View Channels`
   - Open the generated URL and invite the bot to your private Discord server.
5. In Discord (enable **Settings → Advanced → Developer Mode**):
   - Right-click your own username → **Copy User ID** (`ALLOWED_DISCORD_USER_ID`)
   - Create `#server-control` → right-click → **Copy Channel ID** (`DISCORD_CONTROL_CHANNEL_ID`)
   - Create `#server-alerts` → right-click → **Copy Channel ID** (`DISCORD_ALERT_CHANNEL_ID`)
   - Create `#server-critical` → right-click → **Copy Channel ID** (`DISCORD_CRITICAL_CHANNEL_ID`)
   - Optional: Create `#server-dashboard` → right-click → **Copy Channel ID** (`DISCORD_DASHBOARD_CHANNEL_ID`) for a single pinned live status card updated every 2 minutes

---

## Step 2: Upload & Install on Your Ubuntu Server
From your Windows PC (PowerShell):
```powershell
scp -r c:\Users\user\Desktop\claude-server-guardian root@YOUR_SERVER_IP:/root/
```

On your Ubuntu server:
```bash
cd /root/claude-server-guardian
sudo bash install.sh
```

---

## Step 3: Configure & Start
1. Sign in Claude CLI with your monthly plan (Pro/Max) as the `claude-guard` user:
   ```bash
   sudo -u claude-guard -H claude auth login
   sudo -u claude-guard -H claude auth status
   ```
   *(Or run `claude setup-token` on a machine with a browser and put `CLAUDE_CODE_OAUTH_TOKEN=...` in `/etc/claude-guardian/env`.)*
2. Edit `/etc/claude-guardian/env` with your `DISCORD_BOT_TOKEN`, `ALLOWED_DISCORD_USER_ID`, `DISCORD_CONTROL_CHANNEL_ID`, `DISCORD_ALERT_CHANNEL_ID`, and `DISCORD_CRITICAL_CHANNEL_ID` (make sure `ANTHROPIC_API_KEY` is removed/not set):
   ```bash
   sudo nano /etc/claude-guardian/env
   ```
3. Add your home/office static IP (and any admin/Cloudflare IPs you never want banned) to `/etc/claude-guardian/whitelist.ips`:
   ```bash
   sudo nano /etc/claude-guardian/whitelist.ips
   ```
4. Start the Discord bot & 5-minute monitor with PM2:
   ```bash
   pm2 start /opt/claude-guardian/ecosystem.config.js
   pm2 save
   pm2 status
   pm2 logs claude-guardian-bot
   ```

5. Test in Discord `#server-control`:
   - Type `!status` (instant, $0)
   - Type `check pm2 status and nginx -t`
