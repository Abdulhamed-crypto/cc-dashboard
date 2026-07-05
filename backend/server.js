import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import db from "./storage.js";
import jwt from "jsonwebtoken";
import nodemailer from "nodemailer";
import dotenv from "dotenv";
import crypto from "crypto";
import multer from "multer";
import { createRequire } from "module";
import Anthropic from "@anthropic-ai/sdk";

const require = createRequire(import.meta.url);
const XLSX = require("xlsx");
const pdfParse = require("pdf-parse");

dotenv.config();

const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString("hex");
const OTP_TTL_MS = 5 * 60 * 1000;
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-4-6";

// The admin owns everything: sees all data, manages users & permissions.
// Configurable via env for deployment; defaults to the project owner.
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "shosho.0016@hotmail.com").trim().toLowerCase();
const isAdmin = (email) => String(email || "").trim().toLowerCase() === ADMIN_EMAIL;

const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null;

// Storage is a pure-JS JSON-file store (see storage.js) — no native modules.

let transporter = null;
if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT) === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}
async function sendOtpEmail(email, code) {
  if (!transporter) { console.log(`\n[DEV OTP] ${email} -> ${code}\n`); return { dev: true }; }
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER, to: email,
    subject: "Your login code",
    html: `<p>Your verification code is <b style="font-size:20px">${code}</b>.</p><p>It expires in 5 minutes.</p>`,
  });
  return { dev: false };
}

const hash = (s) => crypto.createHash("sha256").update(s).digest("hex");
const genCode = () => String(crypto.randomInt(100000, 1000000));
function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: "No token" });
  try { req.user = jwt.verify(token, JWT_SECRET); next(); }
  catch { res.status(401).json({ error: "Invalid token" }); }
}

function profile(columns, rows) {
  const types = {}, numericCols = [], catCols = [];
  for (const c of columns) {
    let numeric = 0, total = 0;
    for (const r of rows) {
      const v = r[c];
      if (v === null || v === undefined || v === "") continue;
      total++;
      if (typeof v === "number" || (!isNaN(parseFloat(v)) && isFinite(v))) numeric++;
    }
    const isNum = total > 0 && numeric / total > 0.7;
    types[c] = isNum ? "number" : "category";
    if (isNum) numericCols.push(c); else catCols.push(c);
  }
  // Distinct-value counts for every category column (used to find "label-like" cols)
  const catInfo = catCols.map(c => {
    const counts = {};
    for (const r of rows) {
      const v = String(r[c] ?? "").trim();
      if (!v) continue;
      counts[v] = (counts[v] || 0) + 1;
    }
    const distinct = Object.keys(counts).length;
    return { column: c, counts, distinct };
  });

  // "Status-like" columns: a small set of repeated labels (e.g. Status, Period,
  // Exclusivity). These get a count breakdown — how many rows fall in each label.
  const MONTHS = new Set(["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"]);
  const PRIORITY = ["status","state","stage","type","category","period","result","outcome"];
  const priScore = (name) => {
    const n = name.toLowerCase().trim();
    const i = PRIORITY.findIndex(p => n.includes(p));
    return i === -1 ? 99 : i;
  };
  const labelCols = catInfo
    .filter(ci => {
      const n = ci.column.toLowerCase().trim();
      if (MONTHS.has(n)) return false;           // skip month columns
      if (/link|url|note|name|id/.test(n)) return false; // skip free-text/link cols
      return ci.distinct >= 2 && ci.distinct <= 12 && ci.distinct < rows.length;
    })
    .sort((a, b) => priScore(a.column) - priScore(b.column) || a.distinct - b.distinct);

  const charts = [];

  // 1) Count breakdown (pie) for each status-like column
  for (const ci of labelCols.slice(0, 4)) {
    const entries = Object.entries(ci.counts).sort((a, b) => b[1] - a[1]);
    charts.push({
      type: "pie",
      title: `${ci.column} — count`,
      labels: entries.map(e => e[0]),
      data: entries.map(e => e[1]),
    });
  }

  // 2) Numeric aggregation by the first label column (if any numbers exist)
  const cat = labelCols[0]?.column || catCols[0];
  for (const num of numericCols.slice(0, 4)) {
    if (cat) {
      const agg = {};
      for (const r of rows) { const k = String(r[cat] ?? "—"); agg[k] = (agg[k] || 0) + (parseFloat(r[num]) || 0); }
      const entries = Object.entries(agg).sort((a, b) => b[1] - a[1]).slice(0, 12);
      charts.push({ type: "bar", title: `${num} by ${cat}`, labels: entries.map(e => e[0]), data: entries.map(e => e[1]) });
    } else {
      charts.push({ type: "line", title: num, labels: rows.map((_, i) => i + 1), data: rows.map(r => parseFloat(r[num]) || 0) });
    }
  }

  // Numeric summary stats
  const stats = numericCols.map(c => {
    const vals = rows.map(r => parseFloat(r[c])).filter(v => isFinite(v));
    const sum = vals.reduce((a, b) => a + b, 0);
    return { column: c, sum, avg: vals.length ? sum / vals.length : 0, min: vals.length?Math.min(...vals):0, max: vals.length?Math.max(...vals):0, count: vals.length };
  });

  // Category summary: top status-like column broken into per-label counts,
  // surfaced as headline cards (e.g. Extended: 54, Ended: 10, Not-Yet: 1).
  const categoryCards = [];
  if (labelCols[0]) {
    const top = labelCols[0];
    categoryCards.push({ column: top.column, total: rows.length, breakdown: Object.entries(top.counts).sort((a, b) => b[1] - a[1]) });
  }

  return { types, numericCols, catCols, charts, stats, categoryCards, labelCols: labelCols.map(l => l.column), rowCount: rows.length };
}

function rowsFromSheet(buf) {
  const wb = XLSX.read(buf, { type: "buffer" });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const json = XLSX.utils.sheet_to_json(ws, { defval: "" });
  const columns = json.length ? Object.keys(json[0]) : [];
  return { columns, rows: json };
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "15mb" }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

app.post("/api/auth/request-otp", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "Invalid email" });
  const code = genCode();
  db.prepare("INSERT INTO otps (email,code_hash,expires_at,attempts) VALUES (?,?,?,0) ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at, attempts=0")
    .run(email, hash(code), Date.now() + OTP_TTL_MS);
  const r = await sendOtpEmail(email, code);
  res.json({ ok: true, devMode: r.dev });
});

app.post("/api/auth/verify-otp", (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const code = String(req.body.code || "").trim();
  const row = db.prepare("SELECT * FROM otps WHERE email=?").get(email);
  if (!row) return res.status(400).json({ error: "Request a code first" });
  if (Date.now() > row.expires_at) { db.prepare("DELETE FROM otps WHERE email=?").run(email); return res.status(400).json({ error: "Code expired" }); }
  if (row.attempts >= 5) { db.prepare("DELETE FROM otps WHERE email=?").run(email); return res.status(429).json({ error: "Too many attempts" }); }
  if (hash(code) !== row.code_hash) { db.prepare("UPDATE otps SET attempts=attempts+1 WHERE email=?").run(email); return res.status(400).json({ error: "Wrong code" }); }
  db.prepare("DELETE FROM otps WHERE email=?").run(email);
  const isNew = !db.users.get(email);
  const u = db.users.touchLogin(email);
  const admin = isAdmin(email);
  const token = jwt.sign({ email, admin }, JWT_SECRET, { expiresIn: "7d" });
  // needsName = first time (no name yet) and not the admin (admin name is fixed)
  const needsName = !admin && !u.name;
  res.json({ token, email, admin, perms: u.perms, needsName });
});

app.get("/api/me", auth, (req, res) => {
  const admin = isAdmin(req.user.email);
  const u = db.users.get(req.user.email);
  const name = admin ? "F CO" : (u && u.name ? u.name : db.users.displayName(req.user.email));
  res.json({
    email: req.user.email,
    admin,
    name,
    needsName: !admin && !(u && u.name),
    perms: admin ? { edit: true, del: true, addPeople: true, assignTo: "all" } : (u ? { edit:true, del:false, addPeople:false, assignTo:[], ...u.perms } : { edit: true, del: false, addPeople: false, assignTo: [] }),
  });
});
// Map of email -> display name, for showing names instead of emails everywhere
app.get("/api/names", auth, (req, res) => {
  const map = {};
  db.users.list().forEach(u => { map[u.email] = u.name || db.users.displayName(u.email); });
  res.json(map);
});
// Set / change my own display name
app.put("/api/me/name", auth, (req, res) => {
  if (isAdmin(req.user.email)) return res.status(400).json({ error: "Admin name is fixed" });
  const name = String(req.body.name || "").trim();
  if (!name) return res.status(400).json({ error: "Name required" });
  db.users.touchLogin(req.user.email); // ensure exists
  const saved = db.users.setName(req.user.email, name);
  res.json({ name: saved });
});

app.post("/api/upload", auth, upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file" });
    const name = req.file.originalname;
    const ext = name.split(".").pop().toLowerCase();
    let columns = [], rows = [], sourceType = ext;

    if (["xlsx", "xls", "csv", "tsv"].includes(ext)) {
      ({ columns, rows } = rowsFromSheet(req.file.buffer));
    } else if (ext === "pdf") {
      const data = await pdfParse(req.file.buffer);
      const lines = data.text.split("\n").map(l => l.trim()).filter(Boolean);
      const split = lines.map(l => l.split(/\s{2,}|\t|,/).map(s => s.trim()).filter(Boolean));
      const header = split.find(r => r.length > 1) || ["text"];
      columns = header.map((h, i) => h || `col${i + 1}`);
      rows = split.filter(r => r !== header && r.length === header.length)
                  .map(r => Object.fromEntries(r.map((v, i) => [columns[i], v])));
      if (!rows.length) { columns = ["line"]; rows = lines.map(l => ({ line: l })); }
    } else if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) {
      if (!anthropic) return res.status(400).json({ error: "Image table extraction needs ANTHROPIC_API_KEY" });
      const media = ext === "jpg" ? "jpeg" : ext;
      const msg = await anthropic.messages.create({
        model: MODEL, max_tokens: 4000,
        messages: [{ role: "user", content: [
          { type: "image", source: { type: "base64", media_type: `image/${media}`, data: req.file.buffer.toString("base64") } },
          { type: "text", text: 'Extract any table in this image as JSON only: {"columns":[...],"rows":[{...}]}. No prose, no markdown fences.' },
        ] }],
      });
      const txt = msg.content.filter(b => b.type === "text").map(b => b.text).join("").replace(/```json|```/g, "").trim();
      const parsed = JSON.parse(txt);
      columns = parsed.columns; rows = parsed.rows;
    } else {
      return res.status(400).json({ error: `Unsupported type: .${ext}` });
    }

    if (!rows.length) return res.status(400).json({ error: "No rows could be extracted" });

    const info = db.prepare("INSERT INTO datasets (user_email,name,source_type,columns_json,rows_json,created_at) VALUES (?,?,?,?,?,?)")
      .run(req.user.email, name, sourceType, JSON.stringify(columns), JSON.stringify(rows), Date.now());

    const prof = profile(columns, rows);
    db.activity.add(req.user.email, "upload_sheet", `${name} (${rows.length} rows)`);
    res.json({ datasetId: info.lastInsertRowid, name, columns, rowCount: rows.length, dashboard: prof, sample: rows.slice(0, 50) });
  } catch (e) {
    res.status(500).json({ error: "Parse failed: " + e.message });
  }
});

app.get("/api/datasets", auth, (req, res) => {
  res.json(db.prepare("SELECT id,name,source_type,created_at FROM datasets WHERE user_email=? ORDER BY id DESC").all(req.user.email));
});

app.get("/api/datasets/:id", auth, (req, res) => {
  const d = db.prepare("SELECT * FROM datasets WHERE id=? AND user_email=?").get(req.params.id, req.user.email);
  if (!d) return res.status(404).json({ error: "Not found" });
  const columns = JSON.parse(d.columns_json), rows = JSON.parse(d.rows_json);
  res.json({ id: d.id, name: d.name, columns, rowCount: rows.length, dashboard: profile(columns, rows), sample: rows.slice(0, 50), rows });
});

// Save edited rows (add / edit / delete happen client-side, then save the whole set)
app.put("/api/datasets/:id/rows", auth, (req, res) => {
  if (!permsFor(req.user.email).edit) return res.status(403).json({ error: "You don't have edit access" });
  const d = db.prepare("SELECT * FROM datasets WHERE id=? AND user_email=?").get(req.params.id, req.user.email);
  if (!d) return res.status(404).json({ error: "Not found" });
  const rows = Array.isArray(req.body.rows) ? req.body.rows : null;
  if (!rows) return res.status(400).json({ error: "rows array required" });
  let columns = JSON.parse(d.columns_json);
  if (Array.isArray(req.body.columns) && req.body.columns.length) columns = req.body.columns;
  // Date-stamp genuinely new rows. We identify the name column, snapshot the
  // set of names that existed before this save, and stamp any row whose name
  // is new (and isn't already stamped). Original imported rows stay unstamped.
  const prevRows = JSON.parse(d.rows_json);
  const nameCol = columns.find(c => /attraction\s*name|event\s*name|\bname\b|attraction/i.test(c)) || columns[0];
  const prevNames = new Set(prevRows.map(r => String(r[nameCol] ?? "").trim().toLowerCase()).filter(Boolean));
  const now = Date.now();
  rows.forEach(r => {
    const nm = String(r[nameCol] ?? "").trim().toLowerCase();
    if (r._added_at == null && nm && !prevNames.has(nm)) r._added_at = now;
  });
  const newCount = rows.filter(r => r._added_at === now).length;
  db.prepare("UPDATE datasets SET columns_json=?, rows_json=? WHERE id=? AND user_email=?")
    .run(JSON.stringify(columns), JSON.stringify(rows), req.params.id, req.user.email);
  db.activity.add(req.user.email, "save_sheet", `${d.name}${newCount ? " · +" + newCount + " new" : ""}`);
  res.json({ id: d.id, name: d.name, columns, rowCount: rows.length, dashboard: profile(columns, rows), sample: rows.slice(0, 50), rows });
});

app.delete("/api/datasets/:id", auth, (req, res) => {
  if (!permsFor(req.user.email).del) return res.status(403).json({ error: "You don't have delete access" });
  db.prepare("DELETE FROM datasets WHERE id=? AND user_email=?").run(req.params.id, req.user.email);
  db.activity.add(req.user.email, "delete_sheet", `#${req.params.id}`);
  res.json({ ok: true });
});

app.post("/api/assistant", auth, async (req, res) => {
  if (!anthropic) return res.status(400).json({ error: "Set ANTHROPIC_API_KEY in backend .env to enable the assistant." });
  try {
    const { datasetId, message, history = [] } = req.body;
    let context = "No dataset selected.";
    if (datasetId) {
      const d = db.prepare("SELECT * FROM datasets WHERE id=? AND user_email=?").get(datasetId, req.user.email);
      if (d) {
        const columns = JSON.parse(d.columns_json), rows = JSON.parse(d.rows_json);
        const prof = profile(columns, rows);
        context = `Dataset "${d.name}": ${rows.length} rows. Columns: ${columns.join(", ")}.\nNumeric stats: ${JSON.stringify(prof.stats)}\nFirst 30 rows: ${JSON.stringify(rows.slice(0, 30))}`;
      }
    }
    const prefRow = db.prepare("SELECT json FROM prefs WHERE user_email=?").get(req.user.email);
    const prefs = prefRow ? prefRow.json : "{}";
    const system =
      "You are an embedded data assistant inside a live dashboard app. " +
      "Help the user analyze their uploaded data: answer questions, summarize, find anomalies, and suggest charts. " +
      "When a chart would help, append a line starting with CHART_JSON: followed by " +
      '{"type":"bar|line|pie","title":"...","labels":[...],"data":[...]} on its own. ' +
      "Be concise and practical.\n\n" +
      `User saved preferences (use them): ${prefs}\n\nDATA CONTEXT:\n${context}`;
    const msgs = [...history.slice(-8), { role: "user", content: String(message || "") }];
    const out = await anthropic.messages.create({ model: MODEL, max_tokens: 1500, system, messages: msgs });
    const text = out.content.filter(b => b.type === "text").map(b => b.text).join("\n");
    let chart = null;
    const m = text.match(/CHART_JSON:\s*(\{[\s\S]*\})/);
    if (m) { try { chart = JSON.parse(m[1]); } catch {} }
    const reply = text.replace(/CHART_JSON:[\s\S]*$/, "").trim();
    res.json({ reply, chart });
  } catch (e) {
    res.status(500).json({ error: "Assistant error: " + e.message });
  }
});

app.get("/api/prefs", auth, (req, res) => {
  const row = db.prepare("SELECT json FROM prefs WHERE user_email=?").get(req.user.email);
  res.json(row ? JSON.parse(row.json) : {});
});
app.put("/api/prefs", auth, (req, res) => {
  db.prepare("INSERT INTO prefs (user_email,json) VALUES (?,?) ON CONFLICT(user_email) DO UPDATE SET json=excluded.json")
    .run(req.user.email, JSON.stringify(req.body || {}));
  res.json({ ok: true });
});

// ---- Tasks ----
// Distinct event/attraction names across the user's uploaded datasets.
// Used to populate the task popup dropdown so tasks tie to real sheet events.
app.get("/api/event-names", auth, (req, res) => {
  const datasets = db.prepare("SELECT id,name,source_type,created_at FROM datasets WHERE user_email=? ORDER BY id DESC").all(req.user.email);
  const names = new Set();
  for (const meta of datasets) {
    const d = db.prepare("SELECT * FROM datasets WHERE id=? AND user_email=?").get(meta.id, req.user.email);
    if (!d) continue;
    const columns = JSON.parse(d.columns_json), rows = JSON.parse(d.rows_json);
    // prefer a column literally about the attraction/event name; else first text column
    const nameCol = columns.find(c => /attraction\s*name|event\s*name|\bname\b|attraction/i.test(c)) || columns[0];
    if (!nameCol) continue;
    for (const r of rows) {
      const v = String(r[nameCol] ?? "").trim();
      if (v) names.add(v);
    }
  }
  res.json({ events: [...names].sort((a, b) => a.localeCompare(b)), hasDatasets: datasets.length > 0 });
});

app.get("/api/tasks", auth, (req, res) => {
  res.json(db.tasks.listVisible(visibleEmailsFor(req.user.email)));
});
app.post("/api/tasks", auth, (req, res) => {
  if (!permsFor(req.user.email).edit) return res.status(403).json({ error: "You don't have edit access" });
  const { title, source, priority, event, assignee_email } = req.body || {};
  if (!String(title || "").trim()) return res.status(400).json({ error: "Task title required" });
  // who this task is for — default is the creator themselves
  let owner = String(assignee_email || req.user.email).trim().toLowerCase();
  const allowed = visibleEmailsFor(req.user.email);
  if (allowed !== "all" && !allowed.includes(owner)) {
    return res.status(403).json({ error: "You can only create tasks for yourself" });
  }
  const valSource = ["whatsapp", "email", "direct"].includes(source) ? source : "direct";
  const valPriority = ["high", "medium", "low"].includes(priority) ? priority : "medium";
  const task = db.tasks.add(req.user.email, { title, source: valSource, priority: valPriority, event, assignee_email: owner });
  db.activity.add(req.user.email, "add_task", `"${task.title}"${task.event ? " · " + task.event : ""}${owner !== req.user.email.toLowerCase() ? " → " + owner : ""}`);
  res.json(task);
});
// Helper: can this user act on this task (own it or have visibility)?
function canSeeTask(email, task) {
  if (!task) return false;
  const allowed = visibleEmailsFor(email);
  return allowed === "all" || allowed.includes(task.assignee_email || task.user_email);
}
app.put("/api/tasks/:id", auth, (req, res) => {
  if (!permsFor(req.user.email).edit) return res.status(403).json({ error: "You don't have edit access" });
  const existing = db.tasks.find(req.params.id);
  if (!canSeeTask(req.user.email, existing)) return res.status(404).json({ error: "Not found" });
  const t = db.tasks.update(req.params.id, req.body || {});
  const act = ("done" in (req.body || {})) ? (t.done ? "complete_task" : "reopen_task") : "edit_task";
  db.activity.add(req.user.email, act, `"${t.title}"`);
  res.json(t);
});
app.delete("/api/tasks/:id", auth, (req, res) => {
  if (!permsFor(req.user.email).del) return res.status(403).json({ error: "You don't have delete access" });
  const existing = db.tasks.find(req.params.id);
  if (!canSeeTask(req.user.email, existing)) return res.status(404).json({ error: "Not found" });
  db.tasks.remove(req.params.id);
  db.activity.add(req.user.email, "delete_task", `#${req.params.id}`);
  res.json({ ok: true });
});

// ---- People ----
// ---- Admin-only: user management, permissions, login history ----
function adminOnly(req, res, next) {
  if (!isAdmin(req.user.email)) return res.status(403).json({ error: "Admin only" });
  next();
}
// Effective permissions for the current user (admin gets everything).
function permsFor(email) {
  if (isAdmin(email)) return { edit: true, del: true, addPeople: true, assignTo: "all" };
  const u = db.users.get(email);
  const base = { edit: true, del: false, addPeople: false, assignTo: [] };
  return (u && u.perms) ? { ...base, ...u.perms } : base;
}
// The set of emails whose tasks a user may see/assign (always includes self).
function visibleEmailsFor(email) {
  if (isAdmin(email)) return "all";
  const p = permsFor(email);
  const self = String(email).trim().toLowerCase();
  const extra = Array.isArray(p.assignTo) ? p.assignTo.map(e => String(e).trim().toLowerCase()) : [];
  return [self, ...extra];
}
app.get("/api/admin/users", auth, adminOnly, (req, res) => {
  res.json(db.users.list());
});
app.get("/api/admin/users/:email/logins", auth, adminOnly, (req, res) => {
  res.json(db.users.logins(decodeURIComponent(req.params.email)));
});
app.get("/api/admin/activity", auth, adminOnly, (req, res) => {
  const email = req.query.email ? decodeURIComponent(req.query.email) : null;
  res.json(db.activity.list(email).slice(0, 100));
});
// Monthly extend-alert access: which non-admin users also see the day-25 alert
app.get("/api/extend-alert/access", auth, (req, res) => {
  const list = db.settings.get("extendAlertAccess", []);
  // admin always has access; others only if listed
  const canSee = isAdmin(req.user.email) || list.includes(String(req.user.email).trim().toLowerCase());
  res.json({ canSee, list: isAdmin(req.user.email) ? list : undefined });
});
app.put("/api/extend-alert/access", auth, adminOnly, (req, res) => {
  const list = Array.isArray(req.body.list) ? req.body.list.map(e => String(e).trim().toLowerCase()) : [];
  db.settings.set("extendAlertAccess", list);
  res.json({ ok: true, list });
});
// Site brand (name + tagline), shared for everyone; only admin can change it
app.get("/api/brand", auth, (req, res) => {
  res.json(db.settings.get("brand", { name: "C&C", tagline: "Bring your coffee and enjoy \u2615" }));
});
app.put("/api/brand", auth, adminOnly, (req, res) => {
  const cur = db.settings.get("brand", { name: "C&C", tagline: "Bring your coffee and enjoy \u2615" });
  // only overwrite a field if the user actually typed something; empty = keep old
  const nameIn = String(req.body.name ?? "").trim().slice(0, 40);
  const tagIn = String(req.body.tagline ?? "").trim().slice(0, 80);
  const name = nameIn || cur.name;
  const tagline = tagIn !== "" ? tagIn : cur.tagline;
  const brand = db.settings.set("brand", { name, tagline });
  db.activity.add(req.user.email, "edit_brand", name);
  res.json(brand);
});
app.put("/api/admin/users/:email/perms", auth, adminOnly, (req, res) => {
  const email = decodeURIComponent(req.params.email);
  if (isAdmin(email)) return res.status(400).json({ error: "Admin perms are fixed" });
  const { edit, del, addPeople } = req.body || {};
  const perms = {};
  if (edit !== undefined) perms.edit = !!edit;
  if (del !== undefined) perms.del = !!del;
  if (addPeople !== undefined) perms.addPeople = !!addPeople;
  if (Array.isArray(req.body.assignTo)) perms.assignTo = req.body.assignTo.map(e => String(e).trim().toLowerCase());
  const updated = db.users.setPerms(email, perms);
  if (!updated) return res.status(404).json({ error: "User not found" });
  res.json(updated);
});

// People the current user can assign tasks to (self + granted colleagues).
// Admin can assign to everyone who has an account.
// ---- Event Tracker (weekly) ----
// Compute the current week key (Sunday-start), e.g. "2026-W27".
function currentWeekKey(d = new Date()) {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  // shift to the Sunday that starts this week
  date.setUTCDate(date.getUTCDate() - date.getUTCDay());
  const year = date.getUTCFullYear();
  // week number within the year
  const firstSun = new Date(Date.UTC(year, 0, 1));
  firstSun.setUTCDate(firstSun.getUTCDate() - firstSun.getUTCDay());
  const week = Math.round((date - firstSun) / (7 * 86400000)) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}
app.get("/api/tracker/meta", auth, (req, res) => {
  res.json({ steps: db.tracker.steps, currentWeek: currentWeekKey(), weeks: db.tracker.weeks() });
});
app.get("/api/tracker/:week", auth, (req, res) => {
  res.json(db.tracker.get(req.params.week));
});
app.post("/api/tracker/:week/rows", auth, (req, res) => {
  if (!permsFor(req.user.email).edit) return res.status(403).json({ error: "You don't have edit access" });
  const week = req.params.week;
  // only the current week is editable by non-admins; admin can edit any (archive)
  if (week !== currentWeekKey() && !isAdmin(req.user.email)) return res.status(403).json({ error: "Only the admin can edit past weeks" });
  const { event_name, city } = req.body || {};
  const row = db.tracker.addRow(week, { event_name, city, tm_email: req.user.email, tm_name: db.users.displayName(req.user.email) });
  db.activity.add(req.user.email, "tracker_add", `${row.event_name} (${week})`);
  res.json(row);
});
app.put("/api/tracker/:week/rows/:id", auth, (req, res) => {
  if (!permsFor(req.user.email).edit) return res.status(403).json({ error: "You don't have edit access" });
  const week = req.params.week;
  if (week !== currentWeekKey() && !isAdmin(req.user.email)) return res.status(403).json({ error: "Only the admin can edit past weeks" });
  const r = db.tracker.updateRow(week, req.params.id, req.body || {});
  if (!r) return res.status(404).json({ error: "Not found" });
  res.json(r);
});
app.delete("/api/tracker/:week/rows/:id", auth, (req, res) => {
  const week = req.params.week;
  if (!permsFor(req.user.email).del && !isAdmin(req.user.email)) return res.status(403).json({ error: "You don't have delete access" });
  if (week !== currentWeekKey() && !isAdmin(req.user.email)) return res.status(403).json({ error: "Only the admin can edit past weeks" });
  db.tracker.removeRow(week, req.params.id);
  res.json({ ok: true });
});

app.get("/api/people", auth, (req, res) => {
  const allowed = visibleEmailsFor(req.user.email);
  const all = db.users.list().map(u => u.email);
  const self = String(req.user.email).trim().toLowerCase();
  if (!all.includes(self)) all.push(self);
  const list = (allowed === "all") ? all : all.filter(e => allowed.includes(e));
  res.json(list.sort());
});

// ---- Serve the frontend (so one deployment hosts both API + site) ----
// In production the frontend folder sits next to backend; serve it statically
// and send index.html for any non-API route so the app loads from the same origin.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.join(__dirname, "..", "frontend");
app.use(express.static(FRONTEND_DIR));
app.get(/^\/(?!api\/).*/, (req, res) => {
  res.sendFile(path.join(FRONTEND_DIR, "index.html"));
});

app.listen(PORT, () => console.log(`Backend running on http://localhost:${PORT} | AI: ${anthropic ? "on" : "off (no key)"}`));
