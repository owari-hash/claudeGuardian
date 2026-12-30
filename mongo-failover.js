#!/usr/bin/env node
/**
 * MongoDB Replica Set Automatic Failover & Status Helper
 *
 * Usage:
 *   node mongo-failover.js --status    # Read-only RS status JSON summary
 *   node mongo-failover.js --check     # Check RS; auto-promote if MONGO_AUTO_FAILOVER=true
 *   node mongo-failover.js --failover  # Manually run safe promotion if no PRIMARY
 *
 * Security:
 *   - Reads MONGO_RS_URI / MONGO_URI from /etc/claude-guardian/env (never printed).
 *   - Uses execFileSync('mongosh', ...) — no shell interpolation.
 *   - By default NEVER runs force:true reconfig on minority quorum (avoids split-brain)
 *     unless MONGO_AUTO_FORCE_RECONFIG=true is explicitly set.
 */

const fs = require("fs");
const { execFileSync } = require("child_process");

const ENV_FILE = "/etc/claude-guardian/env";
const STATE_FILE = "/tmp/claude-guardian-mongo-failover-state.json";
const LOG_FILE = "/var/log/claude-guardian.log";

function loadEnvFile() {
  if (!fs.existsSync(ENV_FILE)) return;
  try {
    const content = fs.readFileSync(ENV_FILE, "utf8");
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (!(k in process.env)) process.env[k] = v;
    }
  } catch {}
}

loadEnvFile();

const RAW_URI = (process.env.MONGO_RS_URI || process.env.MONGO_URI || "").trim();
const AUTO_FAILOVER = String(process.env.MONGO_AUTO_FAILOVER || "false").toLowerCase() === "true";
const AUTO_FORCE = String(process.env.MONGO_AUTO_FORCE_RECONFIG || "false").toLowerCase() === "true";
const VIA_SSH_ENV = String(process.env.MONGO_RS_VIA_SSH || "").toLowerCase();
const COOLDOWN_SEC = Math.max(30, Number(process.env.MONGO_FAILOVER_COOLDOWN_SEC) || 120);
const BOT_TOKEN = (process.env.DISCORD_BOT_TOKEN || "").trim();
const CRITICAL_CHANNEL = (
  process.env.DISCORD_CRITICAL_CHANNEL_ID ||
  process.env.DISCORD_ALERT_CHANNEL_ID ||
  ""
).trim();

const SSH_NODE_MAP = new Map();
for (const entry of (process.env.DB_SSH_NODES || "").split(",").map((s) => s.trim()).filter(Boolean)) {
  const at = entry.indexOf("@");
  const ip = (at >= 0 ? entry.slice(at + 1) : entry).split(":")[0];
  if (ip) SSH_NODE_MAP.set(ip, at >= 0 ? entry : `root@${ip}`);
}

let _hasLocalMongosh = null;
function hasLocalMongosh() {
  if (_hasLocalMongosh !== null) return _hasLocalMongosh;
  try {
    execFileSync("which", ["mongosh"], { stdio: "ignore", timeout: 2000 });
    _hasLocalMongosh = true;
  } catch {
    _hasLocalMongosh = false;
  }
  return _hasLocalMongosh;
}

function shouldUseSsh() {
  if (VIA_SSH_ENV === "true") return true;
  if (VIA_SSH_ENV === "false") return false;
  return !hasLocalMongosh();
}

function getSshTargetForHost(host) {
  const ip = String(host || "").split(":")[0];
  return SSH_NODE_MAP.get(ip) || (ip ? `root@${ip}` : null);
}

function log(msg) {
  const line = `[${new Date().toISOString()}] [mongo-failover] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function writeState(st) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));
  } catch {}
}

function redact(str) {
  if (!str) return "";
  let s = String(str);
  if (RAW_URI) s = s.split(RAW_URI).join("<MONGO_URI>");
  return s.replace(/mongodb(?:\+srv)?:\/\/[^\s'"]+/gi, "mongodb://<redacted>");
}

function parseConnectionInfo() {
  if (!RAW_URI) return { error: "MONGO_RS_URI / MONGO_URI not configured in /etc/claude-guardian/env" };

  // Parse manually because Node's new URL() rejects comma-separated replica set hosts
  const m = RAW_URI.match(/^mongodb(?:\+srv)?:\/\/(?:([^:@/]+)(?::([^@/]*))?@)?([^/?]+)(?:\/([^?]*))?(?:\?(.*))?$/i);
  if (!m) return { error: "Invalid MONGO_RS_URI / MONGO_URI format" };

  const user = m[1] ? decodeURIComponent(m[1]) : "";
  const pass = m[2] ? decodeURIComponent(m[2]) : "";
  const rawHosts = (m[3] || "").split(",").map((s) => s.trim()).filter(Boolean);
  const queryStr = m[5] || "";
  const authSource = new URLSearchParams(queryStr).get("authSource") || "admin";

  const hostsFromEnv = (process.env.MONGO_NODES || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const hosts = Array.from(new Set([...hostsFromEnv, ...rawHosts])).map((h) =>
    h.includes(":") ? h : `${h}:27017`
  );
  if (!hosts.length) return { error: "No MongoDB hosts found in MONGO_NODES or MONGO_URI" };

  return { hosts, user, pass, authSource };
}

function buildDirectUri(info, host) {
  const creds =
    info.user || info.pass
      ? `${encodeURIComponent(info.user)}:${encodeURIComponent(info.pass)}@`
      : "";
  const params = new URLSearchParams({
    directConnection: "true",
    authSource: info.authSource || "admin",
    serverSelectionTimeoutMS: "2500",
    connectTimeoutMS: "2500",
  });
  return `mongodb://${creds}${host}/admin?${params.toString()}`;
}

function runMongosh(info, host, jsCode, timeoutMs = 12000) {
  const uri = buildDirectUri(info, host);
  if (shouldUseSsh()) {
    const sshTarget = getSshTargetForHost(host);
    if (!sshTarget) throw new Error(`No SSH target found for ${host}`);
    const out = execFileSync(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=4",
        "-o", "StrictHostKeyChecking=no",
        sshTarget,
        `mongosh "${uri}" --quiet`,
      ],
      {
        encoding: "utf8",
        input: `${jsCode}\n`,
        timeout: timeoutMs,
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
    return out.trim();
  }
  const out = execFileSync("mongosh", [uri, "--quiet", "--eval", jsCode], {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return out.trim();
}

function fetchNodeSnapshot(info, host) {
  const js = `
    const s = rs.status();
    const c = rs.conf();
    const confById = {};
    for (const m of (c.members || [])) confById[m._id] = m;
    const out = {
      set: s.set,
      ok: s.ok,
      myState: s.myState,
      members: (s.members || []).map(m => ({
        _id: m._id,
        name: m.name,
        stateStr: m.stateStr,
        health: m.health,
        optimeMs: m.optimeDate ? new Date(m.optimeDate).getTime() : 0,
        priority: confById[m._id] ? Number(confById[m._id].priority ?? 1) : 1,
        votes: confById[m._id] ? Number(confById[m._id].votes ?? 1) : 1,
      }))
    };
    print("GUARDIAN_RS_JSON:" + JSON.stringify(out));
  `;
  const raw = runMongosh(info, host, js, 8000);
  const markerLine = raw
    .split(/\r?\n/)
    .find((l) => l.includes("GUARDIAN_RS_JSON:{"));
  if (!markerLine) {
    throw new Error(`No RS JSON marker in mongosh output: ${raw.slice(0, 200)}`);
  }
  const jsonStr = markerLine.slice(markerLine.indexOf("GUARDIAN_RS_JSON:{") + "GUARDIAN_RS_JSON:".length).trim();
  return JSON.parse(jsonStr);
}

function inspectReplicaSet(info) {
  let lastErr = null;
  for (const host of info.hosts) {
    try {
      const snap = fetchNodeSnapshot(info, host);
      return { ok: true, queriedHost: host, snap };
    } catch (e) {
      lastErr = redact(e.stderr || e.message || String(e));
    }
  }
  return { ok: false, error: lastErr || "All MongoDB nodes unreachable" };
}

function rankSecondaries(members) {
  return members
    .filter((m) => m.health === 1 && m.stateStr === "SECONDARY")
    .sort((a, b) => {
      if (b.optimeMs !== a.optimeMs) return b.optimeMs - a.optimeMs;
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a._id - b._id;
    });
}

function formatMembersTable(members, primaryOptimeMs) {
  return members
    .map((m) => {
      const icon =
        m.health !== 1
          ? "🔴"
          : m.stateStr === "PRIMARY"
          ? "🟢"
          : m.stateStr === "SECONDARY"
          ? "🔵"
          : "🟡";
      const lag =
        m.health === 1 && primaryOptimeMs && m.optimeMs
          ? `${Math.max(0, Math.round((primaryOptimeMs - m.optimeMs) / 1000))}s`
          : "-";
      return `${icon} \`${m.name}\` — **${m.stateStr}** (p=${m.priority}, v=${m.votes}, lag=${lag})`;
    })
    .join("\n");
}

async function sendDiscordEmbed(embed) {
  if (!BOT_TOKEN || !CRITICAL_CHANNEL) return;
  try {
    await fetch(`https://discord.com/api/v10/channels/${CRITICAL_CHANNEL}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bot ${BOT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ embeds: [embed] }),
    });
  } catch (e) {
    log(`Discord alert failed: ${e.message}`);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForPrimary(info, maxWaitMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const res = inspectReplicaSet(info);
    if (res.ok) {
      const primary = res.snap.members.find((m) => m.health === 1 && m.stateStr === "PRIMARY");
      if (primary) return { ok: true, primary, snap: res.snap };
    }
    await sleep(1500);
  }
  return { ok: false };
}

async function attemptFailover(info, snap, sourceLabel = "auto") {
  const startedAt = Date.now();
  const members = snap.members || [];
  const totalVoters = members.filter((m) => m.votes > 0).length || members.length;
  const healthyVoters = members.filter((m) => m.health === 1 && m.votes > 0).length;
  const majority = Math.floor(totalVoters / 2) + 1;
  const candidates = rankSecondaries(members);

  if (candidates.length === 0) {
    const msg = "Эрүүл SECONDARY гишүүн олдсонгүй — шилжүүлэх боломжгүй.";
    log(`FAILOVER_ABORT: ${msg}`);
    await sendDiscordEmbed({
      title: "🔴 MongoDB Auto-Failover — Эрүүл SECONDARY олдсонгүй",
      description: `${msg}\n\n${formatMembersTable(members, 0)}`,
      color: 15158332,
      timestamp: new Date().toISOString(),
    });
    return { ok: false, message: msg };
  }

  const target = candidates[0];
  const backup = candidates[1] || null;
  const actions = [];

  // Quorum check (avoid split-brain on minority partition)
  if (healthyVoters < majority) {
    if (!AUTO_FORCE) {
      const msg =
        `Quorum алдагдсан (${healthyVoters}/${totalVoters} саналтай гишүүн амьд, хэрэгтэй: ${majority}). ` +
        `Split-brain-аас сэргийлж \`force:true\` хийсэнгүй. ` +
        `Хэрэв үнэхээр хүчээр PRIMARY болгох бол \`MONGO_AUTO_FORCE_RECONFIG=true\` тохируулна уу.`;
      log(`FAILOVER_SKIPPED_NO_QUORUM: ${healthyVoters}/${totalVoters}`);
      await sendDiscordEmbed({
        title: "🚨 MongoDB Quorum Алдагдлаа — Автомат шилжүүлэлт зогслоо",
        description: `${msg}\n\n${formatMembersTable(members, 0)}`,
        color: 15158332,
        timestamp: new Date().toISOString(),
      });
      return { ok: false, message: msg };
    }

    // Explicit opt-in force reconfig on minority (1/3 alive)
    const forceJs = `
      const cfg = rs.conf();
      const targetName = ${JSON.stringify(target.name)};
      const m = cfg.members.find(x => x.name === targetName || x.host === targetName);
      if (!m) throw new Error("Target member not found in rs.conf()");
      m.priority = 2;
      m.votes = 1;
      rs.reconfig(cfg, { force: true });
      print("FORCE_RECONFIG_OK");
    `;
    runMongosh(info, target.name, forceJs, 12000);
    actions.push(`force reconfig (${target.name} priority=2, votes=1)`);
    log(`FORCE_RECONFIG applied on ${target.name}`);
  } else {
    // Majority reachable: ensure target (and backup) are eligible (priority >= 1, votes = 1)
    const needsReconfig =
      target.priority <= 0 ||
      target.votes <= 0 ||
      (backup && (backup.priority <= 0 || backup.votes <= 0));

    if (needsReconfig) {
      const reconfigJs = `
        const cfg = rs.conf();
        const targetHost = ${JSON.stringify(target.name)};
        const backupHost = ${JSON.stringify(backup ? backup.name : "")};
        for (const m of cfg.members) {
          if (m.host === targetHost) { m.priority = 2; m.votes = 1; }
          else if (backupHost && m.host === backupHost) { m.priority = 1; m.votes = 1; }
        }
        rs.reconfig(cfg);
        print("RECONFIG_OK");
      `;
      try {
        runMongosh(info, target.name, reconfigJs, 12000);
        actions.push(`reconfig priorities (${target.name}=2${backup ? `, ${backup.name}=1` : ""})`);
        log(`RECONFIG applied via ${target.name}`);
      } catch (e) {
        log(`RECONFIG warning: ${redact(e.stderr || e.message)}`);
      }
    }

    // Trigger stepUp() directly on the best secondary
    try {
      runMongosh(info, target.name, "printjson(rs.stepUp());", 12000);
      actions.push(`rs.stepUp() on ${target.name}`);
      log(`STEPUP triggered on ${target.name}`);
    } catch (e) {
      log(`STEPUP error on ${target.name}: ${redact(e.stderr || e.message)}`);
    }
  }

  const res = await waitForPrimary(info, 15000);
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);

  if (res.ok) {
    const newPrimary = res.primary.name;
    const msg = `Шинэ PRIMARY: \`${newPrimary}\` (${elapsedSec}с)`;
    log(`FAILOVER_SUCCESS (${sourceLabel}): newPrimary=${newPrimary} actions=[${actions.join(", ")}] elapsed=${elapsedSec}s`);
    await sendDiscordEmbed({
      title: `🟢 MongoDB Auto-Failover Амжилттай (${sourceLabel === "manual" ? "гараар" : "автомат"})`,
      description:
        `${msg}\n**Үйлдэл:** ${actions.join(" → ") || "election completed"}\n\n` +
        formatMembersTable(res.snap.members, res.primary.optimeMs),
      color: 2278750,
      footer: { text: `RS: ${res.snap.set} • ${elapsedSec}с` },
      timestamp: new Date().toISOString(),
    });
    return { ok: true, newPrimary, elapsedSec, actions, snap: res.snap };
  }

  const msg = `PRIMARY сонгогдож чадсангүй (${elapsedSec}с).`;
  log(`FAILOVER_FAILED (${sourceLabel}): ${msg}`);
  await sendDiscordEmbed({
    title: "🔴 MongoDB Auto-Failover Амжилтгүй",
    description: `${msg}\n**Оролдсон үйлдэл:** ${actions.join(" → ") || "none"}\n\n${formatMembersTable(members, 0)}`,
    color: 15158332,
    timestamp: new Date().toISOString(),
  });
  return { ok: false, message: msg, actions };
}

async function promoteSpecific(info, snap, requestedHost) {
  const startedAt = Date.now();
  const needle = String(requestedHost || "").trim();
  const members = snap.members || [];
  const target = members.find(
    (m) => m.name === needle || m.name.split(":")[0] === needle.split(":")[0]
  );
  if (!target) {
    return {
      ok: false,
      message: `Гишүүн олдсонгүй: \`${needle}\`. Боломжит: ${members.map((m) => m.name).join(", ")}`,
    };
  }
  if (target.health !== 1) {
    return { ok: false, message: `\`${target.name}\` эрүүл биш байна (health=${target.health}).` };
  }
  if (target.stateStr === "PRIMARY") {
    return { ok: true, alreadyPrimary: true, newPrimary: target.name, snap };
  }

  const totalVoters = members.filter((m) => m.votes > 0).length || members.length;
  const healthyVoters = members.filter((m) => m.health === 1 && m.votes > 0).length;
  const majority = Math.floor(totalVoters / 2) + 1;
  if (healthyVoters < majority) {
    return {
      ok: false,
      message: `Quorum алдагдсан (${healthyVoters}/${totalVoters} амьд, хэрэгтэй: ${majority}).`,
    };
  }

  const currentPrimary = members.find((m) => m.health === 1 && m.stateStr === "PRIMARY");
  const configHost = currentPrimary ? currentPrimary.name : target.name;
  const actions = [];

  // Reconfig priorities on PRIMARY (target gets priority=2, others healthy get 1)
  const reconfigJs = `
    const cfg = rs.conf();
    const targetHost = ${JSON.stringify(target.name)};
    for (const m of cfg.members) {
      if (m.host === targetHost) { m.priority = 2; m.votes = 1; }
      else if (m.priority > 1) { m.priority = 1; }
    }
    rs.reconfig(cfg);
    print("PROMOTE_RECONFIG_OK");
  `;
  try {
    runMongosh(info, configHost, reconfigJs, 12000);
    actions.push(`priority(${target.name}=2)`);
    log(`PROMOTE_RECONFIG applied via ${configHost} -> ${target.name}`);
  } catch (e) {
    log(`PROMOTE_RECONFIG warning: ${redact(e.stderr || e.message)}`);
  }

  // Ask target to step up
  try {
    runMongosh(info, target.name, "printjson(rs.stepUp());", 12000);
    actions.push(`rs.stepUp() on ${target.name}`);
  } catch (e) {
    log(`PROMOTE_STEPUP warning: ${redact(e.stderr || e.message)}`);
    if (currentPrimary) {
      try {
        runMongosh(info, currentPrimary.name, "rs.stepDown(30);", 10000);
        actions.push(`rs.stepDown(30) on ${currentPrimary.name}`);
      } catch (e2) {
        log(`PROMOTE_STEPDOWN warning: ${redact(e2.stderr || e2.message)}`);
      }
    }
  }

  const waitStart = Date.now();
  while (Date.now() - waitStart < 15000) {
    const check = inspectReplicaSet(info);
    if (check.ok) {
      const p = check.snap.members.find((m) => m.health === 1 && m.stateStr === "PRIMARY");
      if (p && p.name === target.name) {
        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        log(`PROMOTE_SUCCESS: ${target.name} (${elapsedSec}s)`);
        await sendDiscordEmbed({
          title: `🟢 PRIMARY шилжлээ → \`${target.name}\``,
          description:
            `${currentPrimary ? `Өмнөх: \`${currentPrimary.name}\` → ` : ""}Шинэ: \`${target.name}\` (${elapsedSec}с)\n` +
            `**Үйлдэл:** ${actions.join(" → ")}\n\n` +
            formatMembersTable(check.snap.members, p.optimeMs),
          color: 2278750,
          footer: { text: `RS: ${check.snap.set} • ${elapsedSec}с` },
          timestamp: new Date().toISOString(),
        });
        return { ok: true, newPrimary: target.name, elapsedSec, actions, snap: check.snap };
      }
    }
    await sleep(1500);
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  return {
    ok: false,
    message: `\`${target.name}\` PRIMARY болж чадсангүй (${elapsedSec}с).`,
    actions,
  };
}

async function main() {
  const mode = process.argv[2] || "--check";
  const targetArg = process.argv[3] || "";
  const info = parseConnectionInfo();
  if (info.error) {
    if (mode === "--status") {
      console.log(JSON.stringify({ ok: false, error: info.error }));
      process.exit(0);
    }
    log(`Config error: ${info.error}`);
    process.exit(1);
  }

  const insp = inspectReplicaSet(info);
  if (!insp.ok) {
    if (mode === "--status") {
      console.log(JSON.stringify({ ok: false, error: insp.error, hosts: info.hosts }));
      process.exit(0);
    }
    log(`Unreachable: ${insp.error}`);
    process.exit(2);
  }

  const { snap } = insp;
  const primary = snap.members.find((m) => m.health === 1 && m.stateStr === "PRIMARY");
  const primaryOptimeMs = primary ? primary.optimeMs : 0;

  if (mode === "--status") {
    console.log(
      JSON.stringify({
        ok: true,
        set: snap.set,
        hasPrimary: !!primary,
        primary: primary ? primary.name : null,
        queriedHost: insp.queriedHost,
        autoFailover: AUTO_FAILOVER,
        autoForce: AUTO_FORCE,
        members: snap.members,
        formatted: formatMembersTable(snap.members, primaryOptimeMs),
      })
    );
    process.exit(0);
  }

  if (mode === "--promote") {
    if (!targetArg) {
      console.log(JSON.stringify({ ok: false, message: "IP хаяг заана уу. Жишээ: !primary 103.143.40.181" }));
      process.exit(1);
    }
    const result = await promoteSpecific(info, snap, targetArg);
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }

  if (primary) {
    // Healthy — nothing to do
    process.exit(0);
  }

  // No PRIMARY detected!
  if (mode === "--check" && !AUTO_FAILOVER) {
    log("No PRIMARY detected, but MONGO_AUTO_FAILOVER is not enabled.");
    process.exit(3);
  }

  const state = readState();
  const nowSec = Math.floor(Date.now() / 1000);
  if (mode === "--check" && state.lastAttemptTs && nowSec - state.lastAttemptTs < COOLDOWN_SEC) {
    log(`No PRIMARY, but in cooldown (${COOLDOWN_SEC - (nowSec - state.lastAttemptTs)}s left).`);
    process.exit(0);
  }

  writeState({ ...state, lastAttemptTs: nowSec, mode });
  const result = await attemptFailover(info, snap, mode === "--failover" ? "manual" : "auto");
  if (mode === "--failover") {
    console.log(JSON.stringify(result, null, 2));
  }
  process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
  log(`Unhandled error: ${redact(err.message || err)}`);
  process.exit(1);
});
