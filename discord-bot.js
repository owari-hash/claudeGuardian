require("dotenv").config({ path: "/etc/claude-guardian/env", override: true });

const { Client, GatewayIntentBits, Partials } = require("discord.js");
const { exec, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");

const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const ALLOWED_USER_IDS = (process.env.ALLOWED_DISCORD_USER_ID || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const ALLOW_ALL_IN_CONTROL_CHANNEL = ALLOWED_USER_IDS.includes("*");
const CONTROL_CHANNEL_ID = (process.env.DISCORD_CONTROL_CHANNEL_ID || "").trim();
const COMMAND_MODEL = (process.env.CLAUDE_COMMAND_MODEL || "haiku").trim();
const HEAVY_MODEL = (process.env.CLAUDE_HEAVY_MODEL || "sonnet").trim();
const MAX_TURNS = String(process.env.CLAUDE_COMMAND_MAX_TURNS || "12").trim();
const LOG_FILE = "/var/log/claude-guardian.log";
const HEAVY_TASK_RE = /\b(nginx|ssl|certbot|code|debug|fix|create|build|deploy|mongo|database|redis|sonnet)\b/i;

if (!BOT_TOKEN || ALLOWED_USER_IDS.length === 0) {
  console.error("Missing DISCORD_BOT_TOKEN or ALLOWED_DISCORD_USER_ID in /etc/claude-guardian/env");
  process.exit(1);
}

let isBusy = false;

function appendLog(text) {
  const line = `[${new Date().toISOString()}] ${text}\n`;
  fs.appendFile(LOG_FILE, line, () => {});
}

async function sendChunked(channel, text) {
  const content = (text || "(empty output)").trim();
  const maxLen = 1900;
  for (let i = 0; i < content.length; i += maxLen) {
    const chunk = content.slice(i, i + maxLen);
    await channel.send(chunk);
  }
}

function runShell(cmd) {
  return new Promise((resolve) => {
    exec(cmd, { timeout: 15000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve([stdout, stderr, err ? `Exit: ${err.code}` : ""].filter(Boolean).join("\n"));
    });
  });
}

function runClaudeCommand(userInstruction) {
  return new Promise((resolve) => {
    const model = HEAVY_TASK_RE.test(userInstruction) ? HEAVY_MODEL : COMMAND_MODEL;
    const prompt = `You are Server Guardian on Ubuntu host ${os.hostname()} running as claude-guard (passwordless sudo).
Rules:
- Reply in the SAME language as the user (Mongolian if Mongolian, English if English).
- If casual greeting/chat, reply naturally and briefly without running tools.
- For root services (pm2, nginx, certbot, systemctl, ufw, reboot), use sudo (e.g. sudo pm2 list).
- Before editing /etc/nginx/*, back up to /var/backups/nginx/ and run sudo nginx -t (rollback if failed).
- Never drop DBs without explicit confirmation.

User message:
${userInstruction}`;

    const claudeArgs = [
      "-p",
      prompt,
      "--model",
      model,
      "--max-turns",
      MAX_TURNS,
      "--dangerously-skip-permissions",
    ];

    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const cmd = isRoot ? "runuser" : "claude";
    const args = isRoot
      ? [
          "-u",
          "claude-guard",
          "--",
          "env",
          `ANTHROPIC_API_KEY=${(process.env.ANTHROPIC_API_KEY || "").trim()}`,
          "HOME=/home/claude-guard",
          "claude",
          ...claudeArgs,
        ]
      : claudeArgs;

    const child = spawn(cmd, args, {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      output += "\n[Timed out after 5 minutes]";
    }, 5 * 60 * 1000);

    child.stdout.on("data", (d) => (output += d.toString()));
    child.stderr.on("data", (d) => (output += d.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(output.trim() || `Process exited with code ${code}`);
    });
  });
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

client.once("clientReady", () => {
  console.log(`Claude Server Guardian bot online as ${client.user.tag} on ${os.hostname()}`);
  appendLog(`BOT STARTED as ${client.user.tag}`);
});

client.on("messageCreate", async (message) => {
  if (message.author.bot) return;

  // If CONTROL_CHANNEL_ID is set, only accept messages in that channel or DMs
  if (CONTROL_CHANNEL_ID && message.guild && message.channel.id !== CONTROL_CHANNEL_ID) {
    return;
  }

  // Allow specific user ID(s), or "*" ONLY inside the designated guild control channel
  const isAllowedUser =
    ALLOWED_USER_IDS.includes(message.author.id) ||
    (ALLOW_ALL_IN_CONTROL_CHANNEL && Boolean(message.guild && CONTROL_CHANNEL_ID));

  if (!isAllowedUser) {
    console.log(
      `Ignored message from unauthorized user: ${message.author.id} (${message.author.username})`,
    );
    return;
  }

  const text = (message.content || "").trim();
  if (!text) return;

  const safeReply = async (msgText) => {
    try {
      return await message.reply(msgText);
    } catch (e) {
      console.error("Failed to reply in channel:", e.message);
      return null;
    }
  };

  if (text === "!help") {
    return sendChunked(
      message.channel,
      [
        "**Claude Server Guardian Commands:**",
        "- `!status` — Instant server health check ($0, <1s)",
        "- `!pm2` — Instant `pm2 list` ($0, <1s)",
        "- `!logs` — Last 30 lines of `/var/log/claude-guardian.log` ($0, <1s)",
        "- Any natural-language command — Executed by Claude (Haiku for fast ops, Sonnet for Nginx/SSL/debug)",
      ].join("\n")
    ).catch((e) => console.error("Send error:", e.message));
  }

  if (text === "!pm2") {
    const out = await runShell(`pm2 list --no-color`);
    return sendChunked(message.channel, "```\n" + out.slice(0, 1850) + "\n```").catch((e) =>
      console.error("Send error:", e.message)
    );
  }

  if (text === "!status") {
    const out = await runShell(
      `echo "=== UPTIME ===" && uptime && echo "=== DISK ===" && df -h / && echo "=== RAM ===" && free -m && (command -v pm2 >/dev/null && echo "=== PM2 ===" && pm2 list --no-color || true)`
    );
    return sendChunked(message.channel, "```\n" + out.slice(0, 1850) + "\n```").catch((e) =>
      console.error("Send error:", e.message)
    );
  }

  if (text === "!logs") {
    const out = await runShell(`tail -n 30 ${LOG_FILE} 2>/dev/null || echo "No logs yet."`);
    return sendChunked(message.channel, "```\n" + out.slice(0, 1850) + "\n```").catch((e) =>
      console.error("Send error:", e.message)
    );
  }

  if (isBusy) {
    return safeReply("⏳ Another command is currently running. Please wait for it to finish.");
  }

  isBusy = true;
  appendLog(`DISCORD COMMAND (${message.author.id}): ${text}`);
  const statusMsg = await safeReply("🤖 Running on server...");

  try {
    const result = await runClaudeCommand(text);
    appendLog(`DISCORD RESULT:\n${result}`);
    if (statusMsg) await statusMsg.edit("✅ Done:").catch(() => {});
    await sendChunked(message.channel, result);
  } catch (err) {
    appendLog(`DISCORD ERROR: ${err.message}`);
    if (statusMsg) await statusMsg.edit(`❌ Error: ${err.message}`).catch(() => {});
  } finally {
    isBusy = false;
  }
});

client.login(BOT_TOKEN);
