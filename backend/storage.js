import fs from "fs";
import path from "path";

// A tiny pure-JS persistence layer that mimics the small subset of the
// better-sqlite3 API this app uses (prepare().run/get/all). Data is stored
// in a single JSON file. No native modules, no compilation, no Python.

// DATA_DIR lets us point storage at a persistent disk in production
// (e.g. Render mounts one at /var/data). Locally it defaults to the
// backend folder, so nothing changes on your machine.
const DATA_DIR = process.env.DATA_DIR || ".";
const FILE = path.join(DATA_DIR, "data.json");

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, "utf8")); }
  catch { return { users: [], otps: [], datasets: [], prefs: [], tasks: [], people: [], activity: [], tracker: {}, _seq: { datasets: 0, users: 0, tasks: 0, tracker: 0 } }; }
}
let data = load();
function save() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
  fs.writeFileSync(FILE, JSON.stringify(data));
}

const norm = (s) => s.replace(/\s+/g, " ").trim();

function prepare(sqlRaw) {
  const sql = norm(sqlRaw);

  // ---- OTPS ----
  if (sql.startsWith("INSERT INTO otps")) {
    return { run: (email, code_hash, expires_at) => {
      const i = data.otps.findIndex(o => o.email === email);
      const rec = { email, code_hash, expires_at, attempts: 0 };
      if (i >= 0) data.otps[i] = rec; else data.otps.push(rec);
      save();
    }};
  }
  if (sql === "SELECT * FROM otps WHERE email=?") {
    return { get: (email) => data.otps.find(o => o.email === email) || undefined };
  }
  if (sql === "DELETE FROM otps WHERE email=?") {
    return { run: (email) => { data.otps = data.otps.filter(o => o.email !== email); save(); } };
  }
  if (sql === "UPDATE otps SET attempts=attempts+1 WHERE email=?") {
    return { run: (email) => { const o = data.otps.find(x => x.email === email); if (o) { o.attempts++; save(); } } };
  }

  // ---- USERS ----
  if (sql.startsWith("INSERT INTO users")) {
    return { run: (email, created_at) => {
      if (!data.users.find(u => u.email === email)) {
        data._seq.users = (data._seq.users || 0) + 1;
        data.users.push({ id: data._seq.users, email, created_at });
        save();
      }
    }};
  }

  // ---- DATASETS ----
  if (sql.startsWith("INSERT INTO datasets")) {
    return { run: (user_email, name, source_type, columns_json, rows_json, created_at) => {
      data._seq.datasets = (data._seq.datasets || 0) + 1;
      const id = data._seq.datasets;
      data.datasets.push({ id, user_email, name, source_type, columns_json, rows_json, created_at });
      save();
      return { lastInsertRowid: id };
    }};
  }
  if (sql.startsWith("SELECT id,name,source_type,created_at FROM datasets WHERE user_email=?")) {
    return { all: (email) => data.datasets
      .filter(d => d.user_email === email)
      .sort((a, b) => b.id - a.id)
      .map(({ id, name, source_type, created_at }) => ({ id, name, source_type, created_at })) };
  }
  if (sql === "SELECT * FROM datasets WHERE id=? AND user_email=?") {
    return { get: (id, email) => data.datasets.find(d => String(d.id) === String(id) && d.user_email === email) || undefined };
  }
  if (sql.startsWith("UPDATE datasets SET columns_json")) {
    return { run: (columns_json, rows_json, id, email) => {
      const d = data.datasets.find(x => String(x.id) === String(id) && x.user_email === email);
      if (d) { d.columns_json = columns_json; d.rows_json = rows_json; save(); }
    }};
  }
  if (sql === "DELETE FROM datasets WHERE id=? AND user_email=?") {
    return { run: (id, email) => { data.datasets = data.datasets.filter(d => !(String(d.id) === String(id) && d.user_email === email)); save(); } };
  }

  // ---- PREFS ----
  if (sql === "SELECT json FROM prefs WHERE user_email=?") {
    return { get: (email) => { const p = data.prefs.find(x => x.user_email === email); return p ? { json: p.json } : undefined; } };
  }
  if (sql.startsWith("INSERT INTO prefs")) {
    return { run: (user_email, json) => {
      const p = data.prefs.find(x => x.user_email === user_email);
      if (p) p.json = json; else data.prefs.push({ user_email, json });
      save();
    }};
  }

  throw new Error("Unsupported query: " + sql);
}

// ---- Tasks (dedicated helpers, not SQL-mimic) ----
// Ownership model:
//   assignee_email = the user the task belongs to (who "owns"/does it)
//   created_by     = who created it (admin or someone with assign rights)
// A user sees tasks assigned to them, plus tasks of people they may view.
const tasks = {
  // visibleEmails: array of emails whose tasks this viewer may see (incl. self),
  // or the string "all" for admin.
  listVisible(visibleEmails) {
    let rows = data.tasks;
    if (visibleEmails !== "all") {
      const set = new Set(visibleEmails);
      rows = rows.filter(t => set.has(t.assignee_email || t.user_email));
    }
    return rows.slice().sort((a, b) => b.created_at - a.created_at);
  },
  add(createdBy, { title, source, priority, event, assignee_email }) {
    data._seq.tasks = (data._seq.tasks || 0) + 1;
    const owner = String(assignee_email || createdBy).trim().toLowerCase();
    const t = {
      id: data._seq.tasks,
      user_email: owner,        // kept for backward-compat = the owner
      assignee_email: owner,     // who the task is for
      created_by: createdBy,     // who made it
      title: String(title || "").trim(),
      event: String(event || "").trim(),
      source: source || "direct",
      priority: priority || "medium",
      done: false,
      created_at: Date.now(),
      done_at: null,
    };
    data.tasks.push(t); save();
    return t;
  },
  // Find a task by id (no ownership filter — caller checks visibility).
  find(id) { return data.tasks.find(x => String(x.id) === String(id)) || null; },
  update(id, fields) {
    const t = data.tasks.find(x => String(x.id) === String(id));
    if (!t) return null;
    for (const k of ["title", "source", "priority", "event"]) if (k in fields) t[k] = fields[k];
    if ("done" in fields) { t.done = fields.done; t.done_at = fields.done ? Date.now() : null; }
    save(); return t;
  },
  remove(id) {
    data.tasks = data.tasks.filter(t => String(t.id) !== String(id));
    save();
  },
};

const users = {
  // Ensure a user exists; record login time. Returns the user record.
  touchLogin(email) {
    let u = data.users.find(x => x.email === email);
    if (!u) {
      data._seq.users = (data._seq.users || 0) + 1;
      u = {
        id: data._seq.users, email, created_at: Date.now(),
        perms: { edit: true, del: false, addPeople: false, assignTo: [] },
        logins: [],
      };
      data.users.push(u);
    }
    if (!u.perms) u.perms = { edit: true, del: false, addPeople: false, assignTo: [] };
    if (!Array.isArray(u.perms.assignTo)) u.perms.assignTo = [];
    if (!u.logins) u.logins = [];
    u.logins.push(Date.now());
    if (u.logins.length > 200) u.logins = u.logins.slice(-200);
    u.last_login = Date.now();
    save();
    return u;
  },
  get(email) { return data.users.find(x => x.email === email) || null; },
  list() {
    return data.users.map(u => ({
      email: u.email, name: u.name || "", created_at: u.created_at, last_login: u.last_login || null,
      loginCount: (u.logins || []).length,
      perms: u.perms || { edit: true, del: false, addPeople: false, assignTo: [] },
    }));
  },
  logins(email) { const u = data.users.find(x => x.email === email); return u ? (u.logins || []) : []; },
  setName(email, name) {
    const u = data.users.find(x => x.email === email);
    if (!u) return null;
    u.name = String(name || "").trim().slice(0, 40);
    save();
    return u.name;
  },
  // display name = their chosen name, else the part before @ in the email
  displayName(email) {
    const u = data.users.find(x => x.email === email);
    if (u && u.name) return u.name;
    return String(email || "").split("@")[0] || email;
  },
  setPerms(email, perms) {
    const u = data.users.find(x => x.email === email);
    if (!u) return null;
    u.perms = { ...(u.perms || {}), ...perms };
    save();
    return u.perms;
  },
};

// Activity log: records what each user did (add task, edit sheet, etc.)
// Event Tracker: weekly rows. Each week is its own bucket (archived automatically).
// Fixed 13 checklist steps + Membership + Live flags. Week starts Sunday.
const TRACKER_STEPS = [
  "Basic Info", "Status & Scops", "Accelerators & Label", "Show & Media",
  "Fees & Services", "Description & Schedule", "Organizer Access", "Ticketman",
  "Mobile ticket & Resell", "Tabby", "QA before go live", "Inform Fares about Staff", "Permit",
];
const tracker = {
  steps: TRACKER_STEPS,
  // list weeks that have data, newest first
  weeks() {
    const t = data.tracker || {};
    return Object.keys(t).sort().reverse();
  },
  get(weekKey) {
    data.tracker = data.tracker || {};
    return data.tracker[weekKey] || [];
  },
  addRow(weekKey, { event_name, city, tm_email, tm_name }) {
    data.tracker = data.tracker || {};
    data.tracker[weekKey] = data.tracker[weekKey] || [];
    data._seq.tracker = (data._seq.tracker || 0) + 1;
    const row = {
      id: data._seq.tracker,
      event_name: String(event_name || "").trim(),
      city: String(city || "").trim(),
      tm_email: String(tm_email || "").trim().toLowerCase(),
      tm_name: String(tm_name || "").trim(),
      steps: TRACKER_STEPS.map(() => false),
      membership: false,
      live: false,
      created_at: Date.now(),
    };
    data.tracker[weekKey].push(row);
    save();
    return row;
  },
  updateRow(weekKey, id, fields) {
    data.tracker = data.tracker || {};
    const rows = data.tracker[weekKey] || [];
    const r = rows.find(x => String(x.id) === String(id));
    if (!r) return null;
    if ("event_name" in fields) r.event_name = String(fields.event_name || "").trim();
    if ("city" in fields) r.city = String(fields.city || "").trim();
    if ("tm_email" in fields) r.tm_email = String(fields.tm_email || "").trim().toLowerCase();
    if ("tm_name" in fields) r.tm_name = String(fields.tm_name || "").trim();
    if (Array.isArray(fields.steps)) r.steps = fields.steps.map(Boolean);
    if ("membership" in fields) r.membership = !!fields.membership;
    if ("live" in fields) r.live = !!fields.live;
    save();
    return r;
  },
  removeRow(weekKey, id) {
    data.tracker = data.tracker || {};
    if (data.tracker[weekKey]) data.tracker[weekKey] = data.tracker[weekKey].filter(x => String(x.id) !== String(id));
    save();
  },
};

const activity = {
  add(email, action, detail) {
    data.activity = data.activity || [];
    data.activity.push({ email, action, detail: detail || "", at: Date.now() });
    if (data.activity.length > 2000) data.activity = data.activity.slice(-2000);
    save();
  },
  // list newest first; optional filter by email
  list(email) {
    const all = (data.activity || []).slice().reverse();
    return email ? all.filter(a => a.email === email) : all;
  },
};

// Simple key/value settings (e.g. who can see the monthly extend alert)
const settings = {
  get(key, fallback) {
    data.settings = data.settings || {};
    return key in data.settings ? data.settings[key] : fallback;
  },
  set(key, value) {
    data.settings = data.settings || {};
    data.settings[key] = value;
    save();
    return value;
  },
};

const people = {
  list(email) {
    return (data.people || []).filter(p => p.user_email === email).map(p => p.name);
  },
  add(email, name) {
    name = String(name || "").trim();
    if (!name) return;
    data.people = data.people || [];
    if (!data.people.find(p => p.user_email === email && p.name.toLowerCase() === name.toLowerCase()))
      data.people.push({ user_email: email, name });
    save();
  },
  remove(email, name) {
    data.people = (data.people || []).filter(p => !(p.user_email === email && p.name === name));
    save();
  },
};

// exec() is only used for CREATE TABLE statements at startup — no-op here.
export default { prepare, exec() {}, tasks, people, users, activity, tracker, settings };
