require("dotenv").config({ path: "/etc/claude-guardian/env", override: true });

const {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require("discord.js");
const { exec, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const ALLOWED_USER_IDS = (process.env.ALLOWED_DISCORD_USER_ID || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const ALLOW_ALL_IN_CONTROL_CHANNEL = ALLOWED_USER_IDS.includes("*");
const CONTROL_CHANNEL_ID = (process.env.DISCORD_CONTROL_CHANNEL_ID || "").trim();
const DASHBOARD_CHANNEL_ID = (process.env.DISCORD_DASHBOARD_CHANNEL_ID || CONTROL_CHANNEL_ID || "").trim();
const DASHBOARD_REFRESH_SEC = Math.max(30, Number(process.env.DASHBOARD_REFRESH_SEC) || 120);
const DASHBOARD_STATE_FILE = "/tmp/claude-guardian-dashboard-msg.json";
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

const makeBar = (pct) => {
  const v = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const n = Math.round(v / 10);
  return "█".repeat(n) + "░".repeat(10 - n) + ` ${String(v).padStart(2, " ")}%`;
};

const darkChartUrl = (chartCfg, w = 620, h = 260) =>
  `https://quickchart.io/chart?w=${w}&h=${h}&bkg=${encodeURIComponent("#2b2d31")}&c=` +
  encodeURIComponent(JSON.stringify(chartCfg));

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(v);
}

function shortModelName(model) {
  const m = String(model || "").toLowerCase();
  if (m.includes("opus")) return "opus";
  if (m.includes("sonnet")) return "sonnet";
  if (m.includes("haiku")) return "haiku";
  return m || "unknown";
}

function getClaudeUsageSummary() {
  const now = Date.now();
  const h5Cutoff = now - 5 * 3600 * 1000;
  const d = new Date(now);
  const todayCutoff = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const monthCutoff = new Date(d.getFullYear(), d.getMonth(), 1).getTime();

  const roots = Array.from(
    new Set([
      "/home/claude-guard/.claude/projects",
      path.join(os.homedir(), ".claude", "projects"),
    ])
  );

  const msgMap = new Map();
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (st.mtimeMs < monthCutoff) continue;
        let content;
        try {
          content = fs.readFileSync(full, "utf8");
        } catch {
          continue;
        }
        for (const line of content.split(/\r?\n/)) {
          if (!line || !line.includes('"usage"')) continue;
          let obj;
          try {
            obj = JSON.parse(line);
          } catch {
            continue;
          }
          const usage = obj?.message?.usage;
          if (!usage || obj?.type !== "assistant") continue;
          const ts = Date.parse(obj.timestamp || "");
          if (!Number.isFinite(ts) || ts < monthCutoff) continue;
          const key = obj.message?.id || obj.uuid || `${ts}:${obj.sessionId || ""}`;
          const prev = msgMap.get(key);
          const input = Number(usage.input_tokens) || 0;
          const output = Number(usage.output_tokens) || 0;
          const cacheCreate = Number(usage.cache_creation_input_tokens) || 0;
          const cacheRead = Number(usage.cache_read_input_tokens) || 0;
          const total = input + output + cacheCreate + cacheRead;
          if (!prev || total >= prev.total) {
            msgMap.set(key, {
              ts,
              sessionId: obj.sessionId || full,
              model: shortModelName(obj.message?.model),
              input,
              output,
              cacheCreate,
              cacheRead,
              total,
            });
          }
        }
      }
    }
  };

  for (const r of roots) walk(r);

  const mkBucket = () => ({
    reqs: 0,
    input: 0,
    output: 0,
    cacheCreate: 0,
    cacheRead: 0,
    sessions: new Set(),
    models: {},
  });
  const h5 = mkBucket();
  const today = mkBucket();
  const month = mkBucket();
  let lastUsedTs = 0;

  const add = (b, rec) => {
    b.reqs += 1;
    b.input += rec.input;
    b.output += rec.output;
    b.cacheCreate += rec.cacheCreate;
    b.cacheRead += rec.cacheRead;
    b.sessions.add(rec.sessionId);
    b.models[rec.model] = (b.models[rec.model] || 0) + 1;
  };

  for (const rec of msgMap.values()) {
    if (rec.ts > lastUsedTs) lastUsedTs = rec.ts;
    add(month, rec);
    if (rec.ts >= todayCutoff) add(today, rec);
    if (rec.ts >= h5Cutoff) add(h5, rec);
  }

  return { h5, today, month, lastUsedTs };
}

let claudeQuotaCache = { ts: 0, data: null, err: null };

function readClaudeOAuthInfo() {
  const credPaths = Array.from(
    new Set([
      "/home/claude-guard/.claude/.credentials.json",
      path.join(os.homedir(), ".claude", ".credentials.json"),
    ])
  );
  for (const p of credPaths) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      const oauth = raw?.claudeAiOauth;
      if (oauth?.accessToken) {
        return {
          token: String(oauth.accessToken).trim(),
          plan: String(oauth.subscriptionType || "").trim(),
        };
      }
    } catch {}
  }
  const envTok = (process.env.CLAUDE_CODE_OAUTH_TOKEN || "").trim();
  if (envTok) return { token: envTok, plan: "" };
  return null;
}

async function fetchClaudePlanQuota({ force = false } = {}) {
  const now = Date.now();
  if (!force && claudeQuotaCache.data && now - claudeQuotaCache.ts < 60_000) {
    return claudeQuotaCache.data;
  }
  const info = readClaudeOAuthInfo();
  if (!info?.token) {
    return { ok: false, error: "OAuth нэвтрэлт олдсонгүй (`claude auth login`)" };
  }
  try {
    const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${info.token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-code/2.1.89",
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      const msg = `HTTP ${res.status}`;
      if (claudeQuotaCache.data) return { ...claudeQuotaCache.data, stale: true };
      return { ok: false, error: msg, plan: info.plan };
    }
    const json = await res.json();
    const result = { ok: true, plan: info.plan, usage: json };
    claudeQuotaCache = { ts: now, data: result, err: null };
    return result;
  } catch (e) {
    if (claudeQuotaCache.data) return { ...claudeQuotaCache.data, stale: true };
    return { ok: false, error: e.message, plan: info.plan };
  }
}

function formatResetTs(iso, style = "t") {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return "";
  const sec = Math.floor(ms / 1000);
  return `<t:${sec}:${style}> (<t:${sec}:R>)`;
}

function formatClaudeQuotaInline(quota, localUsage) {
  if (quota?.ok && quota.usage) {
    const q = quota.usage;
    const lines = [];
    if (q.five_hour && q.five_hour.utilization != null) {
      const pct = Math.round(Number(q.five_hour.utilization) || 0);
      const rst = formatResetTs(q.five_hour.resets_at, "t");
      lines.push(`⏱️ **Current session (5ц):** \`${makeBar(pct)}\` used${rst ? ` • Resets ${rst}` : ""}`);
    }
    if (q.seven_day && q.seven_day.utilization != null) {
      const pct = Math.round(Number(q.seven_day.utilization) || 0);
      const rst = formatResetTs(q.seven_day.resets_at, "f");
      lines.push(`📅 **This week (7 хоног):** \`${makeBar(pct)}\` used${rst ? ` • Resets ${rst}` : ""}`);
    }
    const extras = [];
    if (q.seven_day_sonnet?.utilization != null) {
      extras.push(`Sonnet: \`${Math.round(Number(q.seven_day_sonnet.utilization) || 0)}%\``);
    }
    if (q.seven_day_opus?.utilization != null) {
      extras.push(`Opus: \`${Math.round(Number(q.seven_day_opus.utilization) || 0)}%\``);
    }
    if (localUsage?.month?.reqs > 0) {
      extras.push(`Энэ сар: \`${localUsage.month.reqs}\` удаа`);
    }
    if (extras.length > 0) lines.push(`🧠 ${extras.join(" • ")}`);
    if (lines.length > 0) return lines.join("\n");
  }
  const fallbackErr = quota?.error ? `⚠️ Эрхийн мэдээлэл авч чадсангүй (\`${quota.error}\`)\n` : "";
  return fallbackErr + formatClaudeUsageInline(localUsage);
}

function formatClaudeUsageInline(u) {
  if (!u || u.month.reqs === 0) {
    return "Одоогоор ашиглалт бүртгэгдээгүй байна (`Monthly Plan`)";
  }
  const fmtBucket = (b) => {
    const io = b.input + b.output;
    const cache = b.cacheRead + b.cacheCreate;
    return `\`${b.reqs}\` удаа • IO \`${fmtTokens(io)}\` (Cache \`${fmtTokens(cache)}\`)`;
  };
  const modelsStr = Object.entries(u.month.models)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}:${v}`)
    .join(", ");
  const lastStr = u.lastUsedTs ? `<t:${Math.floor(u.lastUsedTs / 1000)}:R>` : "n/a";
  return [
    `⏱️ **5ц цонх:** ${fmtBucket(u.h5)}`,
    `📅 **Өнөөдөр:** ${fmtBucket(u.today)}`,
    `🗓️ **Энэ сар:** ${fmtBucket(u.month)}`,
    `🧠 **Загвар:** \`${modelsStr || "n/a"}\` • Сүүлд: ${lastStr}`,
  ].join("\n");
}

async function buildStatusPayload() {
  const [raw, claudeQuota] = await Promise.all([
    runShell(`
      CPU=$(node -e 'const fs=require("fs");const r=()=>{const a=fs.readFileSync("/proc/stat","utf8").split("\\n")[0].trim().split(/\\s+/).slice(1).map(Number);return[a[3]+a[4],a.reduce((x,y)=>x+y,0)]};const[i1,t1]=r();setTimeout(()=>{const[i2,t2]=r();console.log(Math.round((1-(i2-i1)/(t2-t1))*100))},300)' 2>/dev/null || echo 0)
      CORES=$(nproc 2>/dev/null || echo 1)
      MEM_INFO=$(free -m | awk 'NR==2{printf "%.0f|%.1f/%.1f GB", ($3/$2)*100, $3/1024, $2/1024}' 2>/dev/null || echo "0|n/a")
      DISK_INFO=$(df -BG -P / | awk 'NR==2{gsub(/G/,"",$2);gsub(/G/,"",$3);gsub(/G/,"",$4);gsub(/%/,"",$5);printf "%s|%s/%s GB (%s GB free)", $5, $3, $2, $4}' 2>/dev/null || echo "0|n/a")
      UP=$(uptime -p 2>/dev/null || uptime | awk -F',' '{print $1}')
      PM2_OK=$(pm2 jlist 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{const l=JSON.parse(d||"[]").filter(p=>p.name!=="claude-guardian-monitor"&&p.name!=="claude-guardian-fast-probe");console.log(l.filter(p=>p.pm2_env?.status==="online").length+"/"+l.length)}catch{console.log("n/a")}})' 2>/dev/null || echo "n/a")
      printf "%s|%s|%s|%s|%s|%s" "\${CPU:-0}" "\${CORES:-1}" "\${MEM_INFO:-0|n/a}" "\${DISK_INFO:-0|n/a}" "\${UP:-n/a}" "\${PM2_OK:-n/a}"
    `),
    fetchClaudePlanQuota(),
  ]);
  const parts = raw.trim().split("|");
  const cpu = Number(parts[0]) || 0;
  const cores = parts[1] || "1";
  const mem = Number(parts[2]) || 0;
  const memDetail = parts[3] || "n/a";
  const disk = Number(parts[4]) || 0;
  const diskDetail = parts[5] || "n/a";
  const up = (parts[6] || "n/a").slice(0, 100);
  const pm2Ok = (parts[7] || "n/a").slice(0, 50);

  const chartCfg = {
    type: "bar",
    data: {
      labels: [`Процессор (${cores}c)`, `Санах ой (${memDetail})`, `Диск (${disk}%)`],
      datasets: [
        {
          label: os.hostname(),
          data: [cpu, mem, disk],
          backgroundColor: ["#22c55e", "#38bdf8", "#f59e0b"],
        },
      ],
    },
    options: {
      legend: { display: false },
      scales: {
        xAxes: [{ ticks: { fontColor: "#e5e7eb" }, gridLines: { color: "rgba(255,255,255,0.06)" } }],
        yAxes: [{ ticks: { beginAtZero: true, max: 100, fontColor: "#9ca3af" }, gridLines: { color: "rgba(255,255,255,0.08)" } }],
      },
    },
  };

  const claudeUsage = getClaudeUsageSummary();
  const embed = new EmbedBuilder()
    .setTitle(`📊 Серверийн ерөнхий төлөв — ${os.hostname()}`)
    .setDescription(
      `${cpu > 85 || disk > 85 ? "🟠 **Ачаалал өндөр байна — анхаарна уу**" : "🟢 **Сервер хэвийн ажиллаж байна**"}\n` +
        `⚙️ **Ажиллаж буй програм (PM2):** \`${pm2Ok} хэвийн\`  •  ⏱️ **Ажилласан хугацаа:** \`${up}\``
    )
    .setColor(cpu > 85 || disk > 85 ? 0xef4444 : 0x22c55e)
    .addFields(
      { name: `⚡ Процессор (${cores} цөм)`, value: `\`${makeBar(cpu)}\``, inline: true },
      { name: `🧠 Санах ой (RAM)`, value: `\`${makeBar(mem)}\`\n${memDetail}`, inline: true },
      { name: `💾 Диск (Хадгалах зай)`, value: `\`${makeBar(disk)}\`\n${diskDetail}`, inline: true },
      { name: "🤖 Claude CLI Ашиглалт (Monthly Plan)", value: formatClaudeQuotaInline(claudeQuota, claudeUsage), inline: false }
    )
    .setImage(darkChartUrl(chartCfg, 540, 220))
    .setFooter({ text: "Серверийн хамгаалагч • Шууд хяналт" })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("refresh_status").setLabel("Шинэчлэх").setEmoji("🔄").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("refresh_db").setLabel("Систем ба Бааз").setEmoji("🗄️").setStyle(ButtonStyle.Primary)
  );
  return { embeds: [embed], components: [row] };
}

async function buildDbPayload() {
  const healthUrl = (process.env.PARKEASE_HEALTH_URL || "http://127.0.0.1:8091/health").trim();
  const dbUrl = (process.env.PARKEASE_DB_URL || "http://127.0.0.1:8091/baazTuluv").trim();
  const mongoNodes = (process.env.MONGO_NODES || "")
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
        resolve({ host, ok: true, ping: `${ms}ms` });
      });
      sock.on("timeout", () => {
        sock.destroy();
        resolve({ host, ok: false, ping: "timeout" });
      });
      sock.on("error", (err) => {
        sock.destroy();
        resolve({ host, ok: false, ping: err.code || "err" });
      });
      sock.connect(port, host);
    });

  const checkSshNode = (target) => {
    const ip = target.includes("@") ? target.split("@")[1] : target;
    return runShell(
      `ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o ConnectTimeout=3 "${target}" '
        CPU=$(awk "/^cpu /{u=\\$2+\\$4;t=\\$2+\\$4+\\$5;printf \\"%.0f\\",u*100/t;exit}" /proc/stat)
        CORES=$(nproc 2>/dev/null || echo 1)
        MEM=$(free -m | awk "NR==2{printf \\"%.0f|%.1f/%.1fG\\",(\\$3/\\$2)*100,\\$3/1024,\\$2/1024}")
        DISK=$(df -BG -P / | awk "NR==2{gsub(/G/,\\"\\",\\$2);gsub(/G/,\\"\\",\\$3);gsub(/G/,\\"\\",\\$4);gsub(/%/,\\"\\",\\$5);printf \\"%s|%s/%sG (%sG free)\\",\\$5,\\$3,\\$2,\\$4}")
        printf "%s|%s|%s|%s" "\${CPU:-0}" "\${CORES:-1}" "\${MEM:-0|n/a}" "\${DISK:-0|n/a}"
      ' 2>/dev/null || echo "ERR"`
    ).then((res) => {
      const t = res.trim();
      if (!t || t === "ERR") return { ip, ok: false };
      const p = t.split("|");
      return {
        ip,
        ok: true,
        cpu: Number(p[0]) || 0,
        cores: p[1] || "1",
        memPct: Number(p[2]) || 0,
        memTxt: p[3] || "n/a",
        diskPct: Number(p[4]) || 0,
        diskTxt: p[5] || "n/a",
      };
    });
  };

  const [out, tcpList, sshList] = await Promise.all([
    runShell(`
      H=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 4 "${healthUrl}" 2>/dev/null; true)
      D=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 4 "${dbUrl}" 2>/dev/null; true)
      echo "\${H:-000}|\${D:-000}"
    `),
    Promise.all(mongoNodes.map(checkTcp)),
    Promise.all(dbSshNodes.map(checkSshNode)),
  ]);

  const [hCode = "000", dCode = "000"] = out.trim().split("|");
  const onlineTcp = tcpList.filter((n) => n.ok).length;
  let stateLabel = "🟢 БҮХ СИСТЕМ ХЭВИЙН АЖИЛЛАЖ БАЙНА";
  let stateDesc = "Үндсэн сервер болон өгөгдлийн сан ямар ч сааталгүй ажиллаж байна.";
  let color = 0x22c55e;
  if (hCode !== "200") {
    stateLabel = "🔴 ҮНДСЭН СЕРВЕР ЗОГССОН БАЙНА";
    stateDesc = "Системийн үндсэн програм хариу өгөхгүй байгаа тул хэрэглэгчид орох боломжгүй.";
    color = 0x990000;
  } else if (dCode !== "200") {
    stateLabel = "🗄️ ӨГӨГДЛИЙН САН (БААЗ) ТАСАРСАН";
    stateDesc = "Үндсэн сервер асаалттай ч өгөгдлийн сантай холбогдож чадахгүй байна.";
    color = 0xef4444;
  } else if (onlineTcp < tcpList.length) {
    stateLabel = `🟡 АНХААР — Баазын ${onlineTcp}/${tcpList.length} сервер ажиллаж байна`;
    stateDesc = "Зарим өгөгдлийн сангийн сервер холбогдохгүй байна.";
    color = 0xf59e0b;
  }

  const backTxt = hCode === "200" ? "🟢 Хэвийн (`200 OK`)" : `🔴 Зогссон (\`HTTP ${hCode}\`)`;
  const dbTxt = hCode !== "200" ? "⚠️ Шалгах боломжгүй" : dCode === "200" ? "🟢 Холбогдсон (`200 OK`)" : `🔴 Тасарсан (\`HTTP ${dCode}\`)`;
  const nodesTxt = tcpList.length
    ? `${onlineTcp === tcpList.length ? "🟢" : "🟡"} \`${onlineTcp}/${tcpList.length} холбогдсон\``
    : "Тохируулаагүй";

  const sshMap = Object.fromEntries(sshList.map((s) => [s.ip, s]));
  const nodeFields = tcpList.map((n, idx) => {
    const s = sshMap[n.host];
    const lines = [`**Сүлжээний хурд:** ${n.ok ? `🟢 Хэвийн (\`${n.ping}\`)` : `🔴 Холбогдоогүй (\`${n.ping}\`)`}`];
    if (s && s.ok) {
      lines.push(
        `**⚡ Процессор (${s.cores} цөм):**\n\`${makeBar(s.cpu)}\``,
        `**🧠 Санах ой (${s.memTxt}):**\n\`${makeBar(s.memPct)}\``,
        `**💾 Диск (${s.diskTxt}):**\n\`${makeBar(s.diskPct)}\``
      );
    } else if (dbSshNodes.length) {
      lines.push("*Серверийн дотоод үзүүлэлт уншигдсангүй*");
    }
    return {
      name: `🖥️ Баазын сервер ${idx + 1} • ${n.host}`,
      value: lines.join("\n"),
      inline: true,
    };
  });

  const embed = new EmbedBuilder()
    .setTitle(`🅿️ ParkEase Системийн Эрүүл Мэнд — ${os.hostname()}`)
    .setDescription(`**${stateLabel}**\n${stateDesc}`)
    .setColor(color)
    .addFields(
      { name: "⚙️ Үндсэн сервер (API)", value: backTxt, inline: true },
      { name: "🗄️ Өгөгдлийн сан (Бааз)", value: dbTxt, inline: true },
      { name: "🖥️ Баазын серверүүд", value: nodesTxt, inline: true },
      ...nodeFields
    )
    .setFooter({ text: "Серверийн хамгаалагч • ParkEase хяналт" })
    .setTimestamp();

  const okSsh = tcpList.map((n) => sshMap[n.host]).filter((s) => s && s.ok);
  if (okSsh.length > 0) {
    const chartCfg = {
      type: "bar",
      data: {
        labels: okSsh.map((s) => s.ip),
        datasets: [
          { label: "Процессор %", data: okSsh.map((s) => s.cpu), backgroundColor: "#22c55e" },
          { label: "Санах ой %", data: okSsh.map((s) => s.memPct), backgroundColor: "#38bdf8" },
          { label: "Диск %", data: okSsh.map((s) => s.diskPct), backgroundColor: "#f59e0b" },
        ],
      },
      options: {
        legend: { labels: { fontColor: "#e5e7eb" } },
        scales: {
          xAxes: [{ ticks: { fontColor: "#e5e7eb" }, gridLines: { color: "rgba(255,255,255,0.06)" } }],
          yAxes: [{ ticks: { beginAtZero: true, max: 100, fontColor: "#9ca3af" }, gridLines: { color: "rgba(255,255,255,0.08)" } }],
        },
      },
    };
    embed.setImage(darkChartUrl(chartCfg, 640, 260));
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("refresh_db").setLabel("Шинэчлэх").setEmoji("🔄").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("refresh_status").setLabel("Серверийн төлөв").setEmoji("📊").setStyle(ButtonStyle.Primary)
  );
  return { embeds: [embed], components: [row] };
}

function appendLog(text) {
  const line = `[${new Date().toISOString()}] ${text}\n`;
  fs.appendFile(LOG_FILE, line, () => {});
}

async function buildLiveDashboardPayload() {
  const healthUrl = (process.env.PARKEASE_HEALTH_URL || "http://127.0.0.1:8091/health").trim();
  const dbUrl = (process.env.PARKEASE_DB_URL || "http://127.0.0.1:8091/baazTuluv").trim();
  const webUrl = (process.env.PARKEASE_WEB_URL || "http://127.0.0.1:3011").trim();
  const redisHost = (process.env.REDIS_HOST || "127.0.0.1").trim();
  const redisPort = Number(process.env.REDIS_PORT || 6379);

  const net = require("net");
  const checkRedis = () =>
    new Promise((resolve) => {
      const s = net.connect({ host: redisHost, port: redisPort });
      s.setTimeout(2500);
      s.on("connect", () => s.write("PING\r\n"));
      s.on("data", (d) => {
        if (d.toString().includes("PONG")) {
          s.destroy();
          resolve(true);
        }
      });
      s.on("timeout", () => { s.destroy(); resolve(false); });
      s.on("error", () => { s.destroy(); resolve(false); });
    });

  const [raw, redisOk, claudeQuota] = await Promise.all([
    runShell(`
      CPU=$(node -e 'const fs=require("fs");const r=()=>{const a=fs.readFileSync("/proc/stat","utf8").split("\\n")[0].trim().split(/\\s+/).slice(1).map(Number);return[a[3]+a[4],a.reduce((x,y)=>x+y,0)]};const[i1,t1]=r();setTimeout(()=>{const[i2,t2]=r();console.log(Math.round((1-(i2-i1)/(t2-t1))*100))},300)' 2>/dev/null || echo 0)
      CORES=$(nproc 2>/dev/null || echo 1)
      MEM_INFO=$(free -m | awk 'NR==2{printf "%.0f|%.1f/%.1f GB", ($3/$2)*100, $3/1024, $2/1024}' 2>/dev/null || echo "0|n/a")
      DISK_INFO=$(df -BG -P / | awk 'NR==2{gsub(/G/,"",$2);gsub(/G/,"",$3);gsub(/G/,"",$4);gsub(/%/,"",$5);printf "%s|%s/%s GB (%s GB сул)", $5, $3, $2, $4}' 2>/dev/null || echo "0|n/a")
      UP=$(uptime -p 2>/dev/null || uptime | awk -F',' '{print $1}')
      PM2_OK=$(pm2 jlist 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{try{const l=JSON.parse(d||"[]").filter(p=>p.name!=="claude-guardian-monitor"&&p.name!=="claude-guardian-fast-probe");console.log(l.filter(p=>p.pm2_env?.status==="online").length+"/"+l.length)}catch{console.log("n/a")}})' 2>/dev/null || echo "n/a")
      H=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 3 "${healthUrl}" 2>/dev/null; true)
      D=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 3 "${dbUrl}" 2>/dev/null; true)
      W=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 3 "${webUrl}" 2>/dev/null; true)
      printf "%s|%s|%s|%s|%s|%s|%s|%s|%s" "\${CPU:-0}" "\${CORES:-1}" "\${MEM_INFO:-0|n/a}" "\${DISK_INFO:-0|n/a}" "\${UP:-n/a}" "\${PM2_OK:-n/a}" "\${H:-000}" "\${D:-000}" "\${W:-000}"
    `),
    checkRedis(),
    fetchClaudePlanQuota(),
  ]);

  const p = raw.trim().split("|");
  const cpu = Number(p[0]) || 0;
  const cores = p[1] || "1";
  const mem = Number(p[2]) || 0;
  const memDetail = p[3] || "n/a";
  const disk = Number(p[4]) || 0;
  const diskDetail = p[5] || "n/a";
  const up = (p[6] || "n/a").slice(0, 80);
  const pm2Ok = (p[7] || "n/a").slice(0, 30);
  const hCode = p[8] || "000";
  const dCode = p[9] || "000";
  const wCode = Number(p[10] || 0);

  const apiOk = hCode === "200";
  const dbOk = apiOk && dCode === "200";
  const webOk = wCode > 0 && wCode < 500;

  let pausedNote = "";
  try {
    if (fs.existsSync("/tmp/claude-guardian-paused-until")) {
      const until = Number(fs.readFileSync("/tmp/claude-guardian-paused-until", "utf8").trim());
      if (until > Math.floor(Date.now() / 1000)) {
        pausedNote = `\n⏸️ **Анхааруулга түр зогссон:** <t:${until}:R> буцаж асна`;
      }
    }
  } catch {}

  let statusHeadline = "🟢 **БҮХ СИСТЕМ ХЭВИЙН АЖИЛЛАЖ БАЙНА**";
  let color = 0x22c55e;
  if (!apiOk) {
    statusHeadline = "🔴 **ҮНДСЭН СЕРВЕР (API) ЗОГССОН БАЙНА**";
    color = 0x990000;
  } else if (!dbOk) {
    statusHeadline = "🗄️ **ӨГӨГДЛИЙН САН (БААЗ) ТАСАРСАН БАЙНА**";
    color = 0xef4444;
  } else if (!webOk || !redisOk) {
    statusHeadline = "🟠 **ЗАРИМ ҮЙЛЧИЛГЭЭНД СААТАЛ ИЛЭРЛЭЭ**";
    color = 0xf59e0b;
  } else if (cpu > 85 || mem > 90 || disk > 85) {
    statusHeadline = "🟡 **СИСТЕМ ХЭВИЙН Ч АЧААЛАЛ ӨНДӨР БАЙНА**";
    color = 0xf59e0b;
  }

  const chartCfg = {
    type: "bar",
    data: {
      labels: [`Процессор (${cores}c)`, "Санах ой", "Диск"],
      datasets: [{ label: os.hostname(), data: [cpu, mem, disk], backgroundColor: ["#22c55e", "#38bdf8", "#f59e0b"] }],
    },
    options: {
      legend: { display: false },
      scales: {
        xAxes: [{ ticks: { fontColor: "#e5e7eb" }, gridLines: { color: "rgba(255,255,255,0.06)" } }],
        yAxes: [{ ticks: { beginAtZero: true, max: 100, fontColor: "#9ca3af" }, gridLines: { color: "rgba(255,255,255,0.08)" } }],
      },
    },
  };

  const claudeUsage = getClaudeUsageSummary();
  const mins = Math.round(DASHBOARD_REFRESH_SEC / 60);
  const embed = new EmbedBuilder()
    .setTitle(`📡 Шууд Хяналтын Самбар — ${os.hostname()}`)
    .setDescription(`${statusHeadline}\n⏱️ **Ажилласан хугацаа:** \`${up}\`${pausedNote}`)
    .setColor(color)
    .addFields(
      { name: "⚙️ Үндсэн сервер", value: apiOk ? "🟢 Хэвийн (`200`)" : `🔴 Зогссон (\`${hCode}\`)`, inline: true },
      { name: "🌐 Вэб хуудас", value: webOk ? `🟢 Нээгдэж байна (\`${wCode}\`)` : `🔴 Алдаатай (\`${wCode || "000"}\`)`, inline: true },
      { name: "🗄️ Өгөгдлийн сан", value: !apiOk ? "⚠️ Тодорхойгүй" : dbOk ? "🟢 Холбогдсон" : `🔴 Тасарсан (\`${dCode}\`)`, inline: true },
      { name: "⚡ Redis", value: redisOk ? "🟢 Хэвийн" : "🔴 Тасарсан", inline: true },
      { name: "📦 Програмууд (PM2)", value: `\`${pm2Ok} хэвийн\``, inline: true },
      { name: "🔄 Автомат шинэчлэлт", value: `${mins} минут тутамд`, inline: true },
      { name: `⚡ Процессор (${cores} цөм)`, value: `\`${makeBar(cpu)}\``, inline: true },
      { name: `🧠 Санах ой (RAM)`, value: `\`${makeBar(mem)}\`\n${memDetail}`, inline: true },
      { name: `💾 Диск`, value: `\`${makeBar(disk)}\`\n${diskDetail}`, inline: true },
      { name: "🤖 Claude CLI Ашиглалт (Monthly Plan)", value: formatClaudeQuotaInline(claudeQuota, claudeUsage), inline: false }
    )
    .setImage(darkChartUrl(chartCfg, 580, 210))
    .setFooter({ text: "Серверийн хамгаалагч • Нэг зурваст шууд шинэчлэгдэнэ" })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("refresh_dashboard").setLabel("Одоо шинэчлэх").setEmoji("🔄").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("critical_check_db").setLabel("Дэлгэрэнгүй Бааз").setEmoji("🗄️").setStyle(ButtonStyle.Primary)
  );
  return { embeds: [embed], components: [row] };
}

let dashboardUpdating = false;
async function syncPinnedDashboard({ forceNew = false, targetChannelId = DASHBOARD_CHANNEL_ID } = {}) {
  if (!targetChannelId || dashboardUpdating) return null;
  dashboardUpdating = true;
  try {
    const channel = await client.channels.fetch(targetChannelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return null;
    const payload = await buildLiveDashboardPayload();

    let msg = null;
    if (!forceNew && fs.existsSync(DASHBOARD_STATE_FILE)) {
      try {
        const saved = JSON.parse(fs.readFileSync(DASHBOARD_STATE_FILE, "utf8"));
        if (saved.channelId === targetChannelId && saved.messageId) {
          msg = await channel.messages.fetch(saved.messageId).catch(() => null);
        }
      } catch {}
    }

    if (!forceNew && !msg) {
      const pinned = await channel.messages.fetchPinned().catch(() => null);
      if (pinned) {
        msg = pinned.find(
          (m) => m.author?.id === client.user?.id && m.embeds?.[0]?.title?.startsWith("📡 Шууд Хяналтын Самбар")
        ) || null;
      }
    }

    if (msg) {
      await msg.edit(payload);
    } else {
      msg = await channel.send(payload);
      await msg.pin().catch(() => {});
    }

    try {
      fs.writeFileSync(DASHBOARD_STATE_FILE, JSON.stringify({ channelId: targetChannelId, messageId: msg.id }));
    } catch {}
    return msg;
  } catch (e) {
    console.error("Dashboard sync error:", e.message);
    return null;
  } finally {
    dashboardUpdating = false;
  }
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
- NEVER delete, move, chown, or chmod /root/.pm2, and NEVER run pm2 kill, pm2 delete, or pm2 unstartup without explicit admin confirmation.
- Before editing /etc/nginx/*, back up to /var/backups/nginx/ and run sudo nginx -t (rollback if failed).
- Never drop DBs without explicit confirmation, and never print .env / tokhirgoo/*.env secrets or $MONGO_URI.
- Read-only DB diagnostics: if $MONGO_URI is set in env, you may run read-only findOne / countDocuments / dbStats / ping via NODE_PATH=/root/parkEaseAI/node_modules node -e (or mongosh if installed) to inspect DB data/logs.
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

    const childEnv = {
      ...process.env,
      MONGO_URI: (process.env.MONGO_URI || "").trim(),
    };
    // Ensure Claude CLI uses the monthly subscription (OAuth / claude auth login)
    // instead of API-key billing or failing on an empty ANTHROPIC_API_KEY.
    delete childEnv.ANTHROPIC_API_KEY;
    const oauthToken = (process.env.CLAUDE_CODE_OAUTH_TOKEN || "").trim();
    if (oauthToken) {
      childEnv.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
    } else {
      delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
    }

    const passEnvVars = oauthToken ? "CLAUDE_CODE_OAUTH_TOKEN,MONGO_URI" : "MONGO_URI";

    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const cmd = isRoot ? "runuser" : "claude";
    const args = isRoot
      ? [
          "-u",
          "claude-guard",
          "-w",
          passEnvVars,
          "--",
          "env",
          "-u",
          "ANTHROPIC_API_KEY",
          "HOME=/home/claude-guard",
          "claude",
          ...claudeArgs,
        ]
      : claudeArgs;

    const child = spawn(cmd, args, {
      cwd: "/opt/claude-guardian",
      env: childEnv,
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
  if (DASHBOARD_CHANNEL_ID) {
    syncPinnedDashboard();
    setInterval(() => syncPinnedDashboard(), DASHBOARD_REFRESH_SEC * 1000).unref();
  }
});

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isButton()) return;
  const isAllowed =
    ALLOWED_USER_IDS.includes(interaction.user.id) ||
    (ALLOW_ALL_IN_CONTROL_CHANNEL && Boolean(interaction.guild && CONTROL_CHANNEL_ID));
  if (!isAllowed) {
    return interaction.reply({ content: "⛔ Not authorized.", ephemeral: true }).catch(() => {});
  }
  if (interaction.customId === "refresh_db") {
    await interaction.deferUpdate().catch(() => {});
    const payload = await buildDbPayload();
    return interaction.editReply(payload).catch(() => {});
  }
  if (interaction.customId === "refresh_status") {
    await interaction.deferUpdate().catch(() => {});
    const payload = await buildStatusPayload();
    return interaction.editReply(payload).catch(() => {});
  }
  if (interaction.customId === "refresh_dashboard") {
    await interaction.deferUpdate().catch(() => {});
    const payload = await buildLiveDashboardPayload();
    return interaction.editReply(payload).catch(() => {});
  }
  if (interaction.customId === "critical_check_db") {
    await interaction.deferReply({ ephemeral: true }).catch(() => {});
    const payload = await buildDbPayload();
    return interaction.editReply(payload).catch(() => {});
  }
  if (interaction.customId === "critical_check_status") {
    await interaction.deferReply({ ephemeral: true }).catch(() => {});
    const payload = await buildStatusPayload();
    return interaction.editReply(payload).catch(() => {});
  }
  if (interaction.customId === "critical_view_logs") {
    await interaction.deferReply({ ephemeral: true }).catch(() => {});
    const logs = await runShell(
      `pm2 logs parkeaseapi --err --lines 25 --nostream --raw 2>/dev/null | tail -n 25 || tail -n 25 ${LOG_FILE} 2>/dev/null || echo "Лог олдсонгүй."`
    );
    return interaction
      .editReply({
        content: `📜 **Сүүлийн алдааны бүртгэл:**\n\`\`\`\n${logs.slice(-1800)}\n\`\`\``,
      })
      .catch(() => {});
  }
  if (interaction.customId === "critical_reload_api") {
    await interaction.deferReply({ ephemeral: true }).catch(() => {});
    const res = await runShell(
      `pm2 reload parkeaseapi 2>&1 || sudo pm2 reload parkeaseapi 2>&1`
    );
    const healthUrl = (process.env.PARKEASE_HEALTH_URL || "http://127.0.0.1:8091/health").trim();
    const code = (
      await runShell(`sleep 2 && curl -sS -o /dev/null -w "%{http_code}" --max-time 4 "${healthUrl}" 2>/dev/null; true`)
    ).trim();
    const okTxt = code === "200" ? "🟢 Хэвийн (`200 OK`)" : `🔴 Хариу: \`HTTP ${code || "000"}\``;
    return interaction
      .editReply({
        content: `🔄 **\`parkeaseapi\` дахин ачааллаа**\n• **Шалгалт:** ${okTxt}\n\`\`\`\n${res.slice(-1400)}\n\`\`\``,
      })
      .catch(() => {});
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
        "**🛡️ Серверийн Хамгаалагч — Командууд:**",
        "- `!status` — Серверийн ерөнхий төлөв (CPU, RAM, Диск, PM2) — \$0",
        "- `!db` — ParkEase үндсэн сервер болон өгөгдлийн сангийн шалгалт — \$0",
        "- `!rs` — MongoDB replica set-ийн төлөв (PRIMARY/SECONDARY, priority, votes) — \$0",
        "- `!failover` — PRIMARY унасан үед эрүүл SECONDARY-г автоматаар PRIMARY болгох — \$0",
        "- `!primary <ip>` — Сонгосон MongoDB гишүүнийг шууд PRIMARY болгох — \$0",
        "- `!pm2` — Ажиллаж буй програмуудын жагсаалт — \$0",
        "- `!uptime` — Саатлын түүх ба тасралтгүй ажилласан хувь — \$0",
        "- `!pause 15m` — Засвар/шинэчлэлтийн үед анхааруулга түр зогсоох (жишээ: `15m`, `1h`)",
        "- `!resume` — Түр зогсоосон хяналтыг буцааж асаах",
        "- `!logs` — Хамгаалагчийн сүүлийн 30 мөр лог харах — \$0",
        "- `!usage` — Claude CLI ашиглалт (5ц / өнөөдөр / энэ сар) — \$0",
        "- `!dashboard` — Пин хийсэн шууд хяналтын самбарыг шинэчлэх — $0",
        "- `!update` — Хамгаалагчийг өөрийг нь шинэчлэх — $0",
        "- Энгийн текстээр бичвэл AI инженер өөрөө шалгаж засна.",
      ].join("\n")
    ).catch((e) => console.error("Send error:", e.message));
  }

  if (text.startsWith("!pause")) {
    const arg = text.split(/\s+/)[1] || "15m";
    const m = arg.match(/^(\d+)([mh]?)$/i);
    if (!m) {
      return safeReply("⏱️ Хугацааг зөв бичнэ үү. Жишээ: `!pause 15m` эсвэл `!pause 1h`");
    }
    const num = Number(m[1]);
    const unit = (m[2] || "m").toLowerCase();
    const sec = Math.min(86400, Math.max(60, unit === "h" ? num * 3600 : num * 60));
    const until = Math.floor(Date.now() / 1000) + sec;
    try {
      fs.writeFileSync("/tmp/claude-guardian-paused-until", String(until));
      const untilStr = new Date(until * 1000).toLocaleTimeString("en-GB", { hour12: false });
      return safeReply(`⏸️ **Хяналтын мэдэгдлийг түр зогсоолоо** (${arg}, \`${untilStr}\` хүртэл).\nБуцааж асаах бол \`!resume\` гэж бичнэ үү.`);
    } catch (e) {
      return safeReply(`❌ Алдаа: ${e.message}`);
    }
  }

  if (text === "!resume") {
    try {
      if (fs.existsSync("/tmp/claude-guardian-paused-until")) {
        fs.unlinkSync("/tmp/claude-guardian-paused-until");
      }
      return safeReply("▶️ **Хяналтын мэдэгдэл буцаж идэвхэжлээ.**");
    } catch (e) {
      return safeReply(`❌ Алдаа: ${e.message}`);
    }
  }

  if (text === "!uptime") {
    try {
      const incFile = "/var/log/claude-guardian-incidents.log";
      let lines = [];
      if (fs.existsSync(incFile)) {
        lines = fs
          .readFileSync(incFile, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => {
            try { return JSON.parse(l); } catch { return null; }
          })
          .filter(Boolean);
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const cut7 = nowSec - 7 * 86400;
      const rec7 = lines.filter((e) => e.event === "RECOVERED" && e.ts >= cut7);
      const downSec7 = rec7.reduce((s, e) => s + (Number(e.downtimeSec) || 0), 0);
      const uptime7 = Math.max(0, 100 - (downSec7 / (7 * 86400)) * 100).toFixed(2);
      const recAll = lines.filter((e) => e.event === "RECOVERED");
      const fmtDur = (sec) => {
        if (sec >= 3600) return `${Math.floor(sec / 3600)}ц ${Math.floor((sec % 3600) / 60)}м ${sec % 60}с`;
        if (sec >= 60) return `${Math.floor(sec / 60)}м ${sec % 60}с`;
        return `${sec}с`;
      };
      const recent = recAll
        .slice(-5)
        .reverse()
        .map((e) => `• **${e.kind}** — \`${fmtDur(Number(e.downtimeSec) || 0)}\` (<t:${e.ts}:R>)`)
        .join("\n");
      const embed = new EmbedBuilder()
        .setTitle(`📈 Найдвартай ажиллагааны тайлан — ${os.hostname()}`)
        .setColor(rec7.length === 0 ? 0x22c55e : 0xf59e0b)
        .addFields(
          { name: "🟢 Сүүлийн 7 хоног", value: `**${uptime7}%** хэвийн`, inline: true },
          { name: "⚡ 7 хоногийн саатал", value: `\`${rec7.length}\` удаа`, inline: true },
          { name: "⏱️ Нийт тасалдал (7 хоног)", value: `\`${fmtDur(downSec7)}\``, inline: true },
          { name: "📜 Сүүлийн саатлууд", value: recent || "Саатал бүртгэгдээгүй байна 🎉", inline: false }
        )
        .setFooter({ text: "Серверийн хамгаалагч • Найдвартай байдлын бүртгэл" })
        .setTimestamp();
      return await message.channel.send({ embeds: [embed] });
    } catch (e) {
      return safeReply(`❌ Тайлан уншихад алдаа гарлаа: ${e.message}`);
    }
  }

  if (text === "!usage" || text === "!claude") {
    const [quota, u] = await Promise.all([fetchClaudePlanQuota({ force: true }), Promise.resolve(getClaudeUsageSummary())]);
    const fmtDetail = (b) =>
      [
        `Хүсэлт: \`${b.reqs}\` (${b.sessions.size} session)`,
        `In/Out: \`${fmtTokens(b.input)}\` / \`${fmtTokens(b.output)}\``,
        `Cache R/W: \`${fmtTokens(b.cacheRead)}\` / \`${fmtTokens(b.cacheCreate)}\``,
      ].join("\n");
    const modelsStr =
      Object.entries(u.month.models)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `• **${k}**: \`${v}\` удаа`)
        .join("\n") || "Бүртгэлгүй";
    const embed = new EmbedBuilder()
      .setTitle(`🤖 Claude CLI Ашиглалт — ${os.hostname()}`)
      .setDescription(
        quota?.plan
          ? `Төлөвлөгөө: **Claude ${quota.plan.toUpperCase()}**`
          : "Claude Monthly Plan (Pro/Max)"
      )
      .setColor(0x38bdf8)
      .addFields(
        { name: "📊 Хязгаар (Session & Weekly)", value: formatClaudeQuotaInline(quota, u), inline: false },
        { name: "⏱️ Сүүлийн 5 цаг (Локал)", value: fmtDetail(u.h5), inline: true },
        { name: "📅 Өнөөдөр (Локал)", value: fmtDetail(u.today), inline: true },
        { name: "🗓️ Энэ сар (Локал)", value: fmtDetail(u.month), inline: true },
        { name: "🧠 Загварын задаргаа (Энэ сар)", value: modelsStr, inline: false }
      )
      .setFooter({ text: "Серверийн хамгаалагч • Шууд квот + локал бүртгэл" })
      .setTimestamp();
    return message.channel.send({ embeds: [embed] }).catch((e) => console.error("Send error:", e.message));
  }

  if (text === "!dashboard") {
    const targetId = DASHBOARD_CHANNEL_ID || message.channel.id;
    const msg = await syncPinnedDashboard({ targetChannelId: targetId });
    if (!msg) return safeReply("❌ Самбар үүсгэхэд алдаа гарлаа.");
    if (targetId !== message.channel.id) {
      return safeReply(`📡 Шууд хяналтын самбар шинэчлэгдлээ: <#${targetId}>`);
    }
    return;
  }

  if (text === "!db" || text === "!parkease" || text === "!health") {
    try {
      const payload = await buildDbPayload();
      return await message.channel.send(payload);
    } catch (e) {
      console.error("!db error:", e);
      return safeReply(`❌ DB check error: ${e.message}`);
    }
  }

  if (text === "!pm2") {
    const out = await runShell(`pm2 list --no-color`);
    return sendChunked(message.channel, "```\n" + out.slice(0, 1850) + "\n```").catch((e) =>
      console.error("Send error:", e.message)
    );
  }

  if (text === "!rs") {
    try {
      const out = await runShell(`node /opt/claude-guardian/mongo-failover.js --status`);
      const data = JSON.parse(out);
      if (!data.ok) {
        return safeReply(`❌ **MongoDB RS алдаа:** ${data.error || "Unknown error"}`);
      }
      const embed = new EmbedBuilder()
        .setTitle(`🗄️ MongoDB Replica Set: \`${data.set}\``)
        .setColor(data.hasPrimary ? 0x22c55e : 0xef4444)
        .setDescription(
          [
            `**PRIMARY:** ${data.primary ? `🟢 \`${data.primary}\`` : "🔴 **Байхгүй!**"}`,
            `**Auto-failover:** ${data.autoFailover ? "🟢 Идэвхтэй" : "⚪ Унтраалттай"}` +
              (data.autoForce ? " (`force:true` зөвшөөрөгдсөн)" : ""),
            "",
            data.formatted || "Гишүүн олдсонгүй.",
          ].join("\n")
        )
        .setFooter({ text: `Queried: ${data.queriedHost} • !failover` })
        .setTimestamp();
      return await message.channel.send({ embeds: [embed] });
    } catch (e) {
      return safeReply(`❌ \`!rs\` алдаа: ${e.message}`);
    }
  }

  if (text.startsWith("!primary")) {
    const ip = (text.split(/\s+/)[1] || "").trim();
    if (!/^[0-9a-zA-Z.:-]+$/.test(ip)) {
      return safeReply("Usage: `!primary <ip>` (жишээ: `!primary 103.143.40.181`)");
    }
    await safeReply(`🔄 \`${ip}\`-г PRIMARY болгож шилжүүлж байна...`);
    try {
      const out = await runShell(`node /opt/claude-guardian/mongo-failover.js --promote "${ip}"`);
      return sendChunked(message.channel, "```json\n" + out.slice(0, 1850) + "\n```").catch((e) =>
        console.error("Send error:", e.message)
      );
    } catch (e) {
      return safeReply(`❌ \`!primary\` алдаа: ${e.message}`);
    }
  }

  if (text === "!failover") {
    await safeReply("🔄 MongoDB replica set-ийг шалгаж, PRIMARY байхгүй бол эрүүл SECONDARY-г PRIMARY болгох гэж байна...");
    try {
      const out = await runShell(`node /opt/claude-guardian/mongo-failover.js --failover`);
      return sendChunked(message.channel, "```json\n" + out.slice(0, 1850) + "\n```").catch((e) =>
        console.error("Send error:", e.message)
      );
    } catch (e) {
      return safeReply(`❌ \`!failover\` алдаа: ${e.message}`);
    }
  }

  if (text === "!status") {
    try {
      const payload = await buildStatusPayload();
      return await message.channel.send(payload);
    } catch (e) {
      console.error("!status error:", e);
      return safeReply(`❌ Status error: ${e.message}`);
    }
  }

  if (text === "!update") {
    const repoDir = (process.env.GUARDIAN_REPO_DIR || "/root/claudeGuardian").trim();
    const out = await runShell(
      `cd "${repoDir}" && git pull && cp POLICY.md /etc/claude-guardian/ && cp discord-bot.js guardian-monitor.sh fast-critical-probe.sh mongo-failover.js ecosystem.config.js /opt/claude-guardian/ && chmod +x /opt/claude-guardian/guardian-monitor.sh /opt/claude-guardian/fast-critical-probe.sh /opt/claude-guardian/mongo-failover.js`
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
