require("dotenv").config({ path: "/etc/claude-guardian/env", override: true });

const { Client, GatewayIntentBits, Partials, EmbedBuilder } = require("discord.js");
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
const MAX_TURNS = String(process.env.CLAUDE_COMMAND_MAX_TURNS || "25").trim();
const LOG_FILE = "/var/log/claude-guardian.log";
const HEAVY_TASK_RE = /\b(use sonnet|#sonnet)\b/i;

if (!BOT_TOKEN || ALLOWED_USER_IDS.length === 0) {
  console.error("Missing DISCORD_BOT_TOKEN or ALLOWED_DISCORD_USER_ID in /etc/claude-guardian/env");
  process.exit(1);
}

let isBusy = false;
let activeChild = null;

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
- Never drop DBs without explicit confirmation, and never print .env / tokhirgoo/*.env secrets.
- ParkEase project (parkeasev2/parkEaseAI, parkease.zevtabs.mn): PM2 apps are parkeaseapi (back, port 8091, build via "npm run build:packages" at root) and parkeaseweb (web/, port 3011, build via "cd web && npm run build"). Keep DB tureesAI & Redis prefix "parkease" isolated; never install zevbackv2/parking-v2 from Verdaccio.
- Output ONLY a clean, short final result summary (what succeeded, what failed, and key status/ports). Do NOT paste long raw logs unless needed to show an error.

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
          "-w",
          "ANTHROPIC_API_KEY",
          "--",
          "env",
          "HOME=/home/claude-guard",
          "claude",
          ...claudeArgs,
        ]
      : claudeArgs;

    const child = spawn(cmd, args, {
      env: { ...process.env, ANTHROPIC_API_KEY: (process.env.ANTHROPIC_API_KEY || "").trim() },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    activeChild = child;

    let output = "";
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch {}
      }
      output += "\n[Timed out after 10 minutes]";
    }, 10 * 60 * 1000);

    child.stdout.on("data", (d) => (output += d.toString()));
    child.stderr.on("data", (d) => (output += d.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      activeChild = null;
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
  const flagFile = "/tmp/claude-guardian-updated-channel";
  if (fs.existsSync(flagFile)) {
    try {
      const chId = fs.readFileSync(flagFile, "utf8").trim();
      fs.unlinkSync(flagFile);
      if (chId) {
        client.channels.fetch(chId).then((ch) => ch?.send("✅ Guardian updated & back online!")).catch(() => {});
      }
    } catch {}
  }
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
        "- `!db` — Instant ParkEase Backend + Database check ($0, <1s)",
        "- `!pm2` — Instant `pm2 list` ($0, <1s)",
        "- `!logs` — Last 30 lines of `/var/log/claude-guardian.log` ($0, <1s)",
        "- `!update` — Git pull & restart Claude Guardian itself ($0)",
        "- Any natural-language command — Executed by Claude (Haiku for fast ops, Sonnet for Nginx/SSL/debug)",
      ].join("\n")
    ).catch((e) => console.error("Send error:", e.message));
  }

  if (text === "!db" || text === "!parkease") {
    const healthUrl = (process.env.PARKEASE_HEALTH_URL || "http://127.0.0.1:8091/health").trim();
    const dbUrl = (process.env.PARKEASE_DB_URL || "http://127.0.0.1:8091/baazTuluv").trim();
    const mongoNodes = (
      process.env.MONGO_NODES ||
      "103.236.194.89:27017,103.143.40.181:27017,202.170.69.130:27017"
    )
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const dbSshNodes = (process.env.DB_SSH_NODES || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const net = require("net");
    const checkTcp = (hostPort) =>
      new Promise((resolve) => {
        const [host, portStr] = hostPort.split(":");
        const port = Number(portStr) || 27017;
        const start = Date.now();
        const sock = new net.Socket();
        sock.setTimeout(2500);
        sock.on("connect", () => {
          const ms = Date.now() - start;
          sock.destroy();
          resolve(`✅ ${hostPort} (${ms}ms)`);
        });
        sock.on("timeout", () => {
          sock.destroy();
          resolve(`❌ ${hostPort} (timeout)`);
        });
        sock.on("error", (err) => {
          sock.destroy();
          resolve(`❌ ${hostPort} (${err.code || "err"})`);
        });
        sock.connect(port, host);
      });

    const checkSshNode = (target) =>
      runShell(
        `ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o ConnectTimeout=3 "${target}" '
          CPU=$(awk "/^cpu /{u=\\$2+\\$4;t=\\$2+\\$4+\\$5;printf \\"%.0f\\",u*100/t;exit}" /proc/stat)
          MEM=$(free -m | awk "NR==2{printf \\"%.0f%% (%.1f/%.1fG)\\",(\\$3/\\$2)*100,\\$3/1024,\\$2/1024}")
          DISK=$(df -BG -P / | awk "NR==2{gsub(/G/,\\"\\",\\$2);gsub(/G/,\\"\\",\\$3);gsub(/G/,\\"\\",\\$4);printf \\"%s (%s/%sG, %sG free)\\",\\$5,\\$3,\\$2,\\$4}")
          echo "CPU:\${CPU}% | RAM:\${MEM} | Disk:\${DISK}"
        ' 2>/dev/null || echo "SSH unreachable"`
      ).then((res) => `🖥️ **${target}:** ${res.trim() || "n/a"}`);

    const [out, nodeStatuses, sshStatuses] = await Promise.all([
      runShell(`
        H=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 4 "${healthUrl}" 2>/dev/null || echo "000")
        D=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 4 "${dbUrl}" 2>/dev/null || echo "000")
        echo "$H|$D"
      `),
      Promise.all(mongoNodes.map(checkTcp)),
      Promise.all(dbSshNodes.map(checkSshNode)),
    ]);

    const [hCode = "000", dCode = "000"] = out.trim().split("|");
    const anyNodeDown = nodeStatuses.some((s) => s.startsWith("❌"));
    let stateLabel = "🟢 ALL HEALTHY";
    let color = 0x22c55e;
    if (hCode !== "200") {
      stateLabel = "🔴 BACKEND DOWN (cannot query DB)";
      color = 0x990000;
    } else if (dCode !== "200") {
      stateLabel = "🗄️ DATABASE DOWN (backend is UP)";
      color = 0xef4444;
    } else if (anyNodeDown) {
      stateLabel = "🟡 DEGRADED (1+ DB node unreachable)";
      color = 0xf59e0b;
    }

    const fields = [
      { name: "Overall", value: stateLabel, inline: false },
      { name: "Backend (/health)", value: hCode === "200" ? "✅ 200 OK" : `❌ HTTP ${hCode}`, inline: true },
      { name: "Database (/baazTuluv)", value: hCode !== "200" ? "⚠️ Unknown (Backend down)" : dCode === "200" ? "✅ 200 OK" : `❌ HTTP ${dCode} (DB Down)`, inline: true },
      { name: "MongoDB Nodes (27017)", value: nodeStatuses.join("\n") || "n/a", inline: false },
    ];
    if (sshStatuses.length) {
      fields.push({ name: "DB Servers (CPU / RAM / Storage)", value: sshStatuses.join("\n").slice(0, 1000), inline: false });
    }

    const embed = new EmbedBuilder()
      .setTitle(`🅿️ ParkEase & DB Servers — ${os.hostname()}`)
      .setColor(color)
      .addFields(...fields)
      .setTimestamp();
    return message.channel.send({ embeds: [embed] }).catch((e) => console.error("Send error:", e.message));
  }

  if (text === "!pm2") {
    const out = await runShell(`pm2 list --no-color`);
    return sendChunked(message.channel, "```\n" + out.slice(0, 1850) + "\n```").catch((e) =>
      console.error("Send error:", e.message)
    );
  }

  if (text === "!status") {
    try {
      const raw = await runShell(`
        CPU=$(node -e 'const fs=require("fs");const r=()=>{const a=fs.readFileSync("/proc/stat","utf8").split("\\n")[0].trim().split(/\\s+/).slice(1).map(Number);return[a[3]+a[4],a.reduce((x,y)=>x+y,0)]};const[i1,t1]=r();setTimeout(()=>{const[i2,t2]=r();console.log(Math.round((1-(i2-i1)/(t2-t1))*100))},300)' 2>/dev/null || echo 0)
        CORES=$(nproc 2>/dev/null || echo 1)
        MEM_INFO=$(free -m | awk 'NR==2{printf "%.0f|%.1f/%.1f GB", ($3/$2)*100, $3/1024, $2/1024}' 2>/dev/null || echo "0|n/a")
        DISK_INFO=$(df -BG -P / | awk 'NR==2{gsub(/G/,"",$2);gsub(/G/,"",$3);gsub(/G/,"",$4);gsub(/%/,"",$5);printf "%s|%s/%s GB (%s GB free)", $5, $3, $2, $4}' 2>/dev/null || echo "0|n/a")
        UP=$(uptime -p 2>/dev/null || uptime | awk -F',' '{print $1}')
        PM2_OK=$(pm2 jlist 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{const l=JSON.parse(d||"[]").filter(p=>p.name!=="claude-guardian-monitor");console.log(l.filter(p=>p.pm2_env?.status==="online").length+"/"+l.length)}catch{console.log("n/a")}})' 2>/dev/null || echo "n/a")
        printf "%s|%s|%s|%s|%s|%s" "\${CPU:-0}" "\${CORES:-1}" "\${MEM_INFO:-0|n/a}" "\${DISK_INFO:-0|n/a}" "\${UP:-n/a}" "\${PM2_OK:-n/a}"
      `);
      const parts = raw.trim().split("|");
      const cpu = Number(parts[0]) || 0;
      const cores = parts[1] || "1";
      const mem = Number(parts[2]) || 0;
      const memDetail = parts[3] || "n/a";
      const disk = Number(parts[4]) || 0;
      const diskDetail = parts[5] || "n/a";
      const up = (parts[6] || "n/a").slice(0, 100);
      const pm2Ok = (parts[7] || "n/a").slice(0, 50);
      const bar = (pct) => {
        const n = Math.max(0, Math.min(10, Math.round(pct / 10)));
        return "█".repeat(n) + "░".repeat(10 - n) + ` ${pct}%`;
      };
      const chartCfg = {
        type: "bar",
        data: {
          labels: [`CPU % (${cores} cores)`, `RAM % (${memDetail})`, `Disk %`],
          datasets: [{ label: os.hostname(), data: [cpu, mem, disk], backgroundColor: ["#22c55e", "#3b82f6", "#f59e0b"] }],
        },
        options: { scales: { yAxes: [{ ticks: { beginAtZero: true, max: 100 } }] }, legend: { display: false } },
      };
      const embed = new EmbedBuilder()
        .setTitle(`📊 Server Status — ${os.hostname()}`)
        .setColor(cpu > 85 || disk > 85 ? 0xef4444 : 0x22c55e)
        .addFields(
          { name: `CPU (${cores} cores)`, value: `\`${bar(cpu)}\``, inline: true },
          { name: "RAM", value: `\`${bar(mem)}\`\n${memDetail}`, inline: true },
          { name: "Storage (/)", value: `\`${bar(disk)}\`\n${diskDetail}`, inline: true },
          { name: "PM2 Online", value: String(pm2Ok || "n/a"), inline: true },
          { name: "Uptime", value: String(up || "n/a"), inline: true }
        )
        .setImage("https://quickchart.io/chart?w=500&h=220&bkg=white&c=" + encodeURIComponent(JSON.stringify(chartCfg)))
        .setTimestamp();
      return await message.channel.send({ embeds: [embed] });
    } catch (e) {
      console.error("!status error:", e);
      return safeReply(`❌ Status error: ${e.message}`);
    }
  }

  if (text === "!update") {
    const repoDir = (process.env.GUARDIAN_REPO_DIR || "/root/claudeGuardian").trim();
    const out = await runShell(
      `cd "${repoDir}" && git pull && cp POLICY.md /etc/claude-guardian/ && cp discord-bot.js guardian-monitor.sh ecosystem.config.js /opt/claude-guardian/ && chmod +x /opt/claude-guardian/guardian-monitor.sh`
    );
    await sendChunked(message.channel, "🔄 **Guardian Update:**\n```\n" + out.slice(0, 1700) + "\n```\nRestarting bot now...").catch(() => {});
    try { fs.writeFileSync("/tmp/claude-guardian-updated-channel", message.channel.id); } catch {}
    const restartChild = spawn("sh", ["-c", "sleep 1 && pm2 restart claude-guardian-bot --update-env"], {
      detached: true,
      stdio: "ignore",
    });
    restartChild.unref();
    return;
  }

  if (text === "!logs") {
    const out = await runShell(`tail -n 30 ${LOG_FILE} 2>/dev/null || echo "No logs yet."`);
    return sendChunked(message.channel, "```\n" + out.slice(0, 1850) + "\n```").catch((e) =>
      console.error("Send error:", e.message)
    );
  }

  if (text === "!cancel" || text === "!stop") {
    if (!isBusy || !activeChild) {
      return safeReply("No command is currently running.");
    }
    try {
      process.kill(-activeChild.pid, "SIGKILL");
    } catch {
      try { activeChild.kill("SIGKILL"); } catch {}
    }
    isBusy = false;
    activeChild = null;
    return safeReply("🛑 Cancelled the running command.");
  }

  if (isBusy) {
    return safeReply("⏳ Another command is currently running. Type `!cancel` to stop it.");
  }

  isBusy = true;
  appendLog(`DISCORD COMMAND (${message.author.id}): ${text}`);
  const statusMsg = await safeReply("🤖 Running on server...");
  const startedAt = Date.now();
  const heartbeat = setInterval(() => {
    const secs = Math.round((Date.now() - startedAt) / 1000);
    if (statusMsg) {
      statusMsg.edit(`🤖 Running on server... (${secs}s) — type \`!cancel\` to stop`).catch(() => {});
    }
  }, 30000);

  try {
    const result = await runClaudeCommand(text);
    clearInterval(heartbeat);
    appendLog(`DISCORD RESULT:\n${result}`);
    if (statusMsg) await statusMsg.edit("✅ Done:").catch(() => {});
    await sendChunked(message.channel, result);
  } catch (err) {
    clearInterval(heartbeat);
    appendLog(`DISCORD ERROR: ${err.message}`);
    if (statusMsg) await statusMsg.edit(`❌ Error: ${err.message}`).catch(() => {});
  } finally {
    clearInterval(heartbeat);
    isBusy = false;
  }
});

client.login(BOT_TOKEN);
