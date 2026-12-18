/*
 * Browser-only backend for the GitHub Pages demo.
 * It mirrors server.py's API so the same pages work with no server.
 * All data lives in this browser's localStorage. Nothing is sent anywhere.
 */
(function () {
  const KEY = "bbq_demo_v1";
  const AUTH = "bbq_demo_auth";
  const PASSWORD = "demo";
  const SHOP = window.BB_SHOP || "Demo Barbers";
  const AREA = window.BB_AREA || "Your town";
  const MIN = 60000;
  const JSDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
  const NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const ACTIVE = ["pending", "waiting", "in_chair"];
  const DEFAULTS = {
    hours: { mon: ["10:00", "19:00"], tue: ["10:00", "19:00"], wed: ["10:00", "19:00"], thu: ["10:00", "19:00"],
             fri: ["10:00", "19:00"], sat: ["09:00", "18:00"], sun: ["12:00", "17:00"] },
    chairs: 3, close_before: 45, paused: false, always_open: true, avg_default: 25, notify_ahead: 2, notify_minutes: 15,
  };

  const pad = (n) => String(n).padStart(2, "0");
  const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const today = () => dayKey(Date.now());
  const hm12 = (t) => { const d = new Date(t); const h = d.getHours(); return `${h % 12 || 12}:${pad(d.getMinutes())} ${h >= 12 ? "pm" : "am"}`; };
  const fmt12 = (s) => { const [h, m] = s.split(":").map(Number); const ap = h >= 12 ? "pm" : "am"; return m ? `${h % 12 || 12}:${pad(m)} ${ap}` : `${h % 12 || 12} ${ap}`; };
  const at = (t, hhmm) => { const d = new Date(t); const [h, m] = hhmm.split(":").map(Number); d.setHours(h, m, 0, 0); return d.getTime(); };
  const minsBetween = (a, b) => Math.round((b - a) / MIN);
  const err = (status, msg) => Object.assign(new Error(msg), { status });
  const clean = (v, n) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  const normPhone = (p) => { p = clean(p, 25); return (p.startsWith("+") ? "+" : "") + p.replace(/\D/g, ""); };
  const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

  let db;
  const S = (k) => db.settings[k];
  function load() {
    try { db = JSON.parse(localStorage.getItem(KEY)); } catch (_) { db = null; }
    if (!db) {
      db = { tickets: [], emails: [], settings: { ...DEFAULTS }, nextId: 1 };
      seed();
      save();
    }
    db.settings = { ...DEFAULTS, ...db.settings };
  }
  const save = () => localStorage.setItem(KEY, JSON.stringify(db));
  const T = () => db.tickets;

  /* ---------- queue logic ---------- */
  function avgService() {
    const ds = T().filter((t) => t.status === "done" && t.started_at && t.finished_at)
      .sort((a, b) => b.finished_at - a.finished_at).slice(0, 40)
      .map((t) => (t.finished_at - t.started_at) / MIN).filter((d) => d >= 3 && d <= 120);
    return ds.length >= 3 ? Math.max(5, Math.round(ds.reduce((a, b) => a + b, 0) / ds.length)) : +S("avg_default");
  }
  function snapshot() {
    const d = today(), n = Date.now(), avg = avgService(), chairs_n = Math.max(1, +S("chairs"));
    const td = T().filter((t) => t.day === d);
    const in_chair = td.filter((t) => t.status === "in_chair").sort((a, b) => a.chair - b.chair);
    const waiting = td.filter((t) => t.status === "waiting").sort((a, b) => a.pos - b.pos);
    const pending = td.filter((t) => t.status === "pending").sort((a, b) => a.pos - b.pos);
    const occ = {};
    in_chair.forEach((t) => (occ[t.chair] = t));
    const free0 = [];
    for (let c = 1; c <= chairs_n; c++) {
      const r = occ[c];
      free0.push(r ? Math.max(r.started_at + avg * MIN, n + 2 * MIN) : n);
    }
    const s = { day: d, now: n, avg, chairs_n, in_chair, occ, waiting, pending, free0 };
    [s.est, s.next_start] = estimate(waiting, s);
    return s;
  }
  function estimate(rows, s) {
    const free = [...s.free0], est = {};
    for (const w of rows) {
      let i = 0;
      for (let j = 1; j < free.length; j++) if (free[j] < free[i]) i = j;
      est[w.id] = free[i];
      free[i] += s.avg * MIN;
    }
    return [est, Math.min(...free)];
  }
  function queueStatus(s) {
    s = s || snapshot();
    const n = s.now, h = S("hours")[JSDAYS[new Date(n).getDay()]];
    if (S("paused")) return [false, "The online queue is paused right now. Please check back soon."];
    if (S("always_open")) return [true, "Online queue is open"];
    if (!h) return [false, "We're closed today. See you tomorrow!"];
    const o = at(n, h[0]), c = at(n, h[1]), last = c - S("close_before") * MIN;
    if (n < o) return [false, `The online queue opens at ${fmt12(h[0])} today.`];
    if (n >= last) return [false, "The online queue has closed for today. See you tomorrow!"];
    if (s.next_start + s.avg * MIN > c) return [false, "We're fully booked for today. See you tomorrow!"];
    return [true, `Open until ${fmt12(h[1])} · online joining closes at ${hm12(last)}`];
  }
  function hoursList() {
    const wd = JSDAYS[new Date().getDay()];
    return ORDER.map((k, i) => {
      const h = S("hours")[k];
      return { day: NAMES[i], key: k, today: k === wd, text: h ? `${fmt12(h[0])} – ${fmt12(h[1])}` : "Closed" };
    });
  }
  const shortName = (name) => {
    const p = name.split(" ").filter(Boolean);
    if (!p.length) return "";
    return p[0][0].toUpperCase() + p[0].slice(1) + (p.length > 1 ? ` ${p[p.length - 1][0].toUpperCase()}.` : "");
  };
  function expireOld() {
    const d = today();
    T().forEach((t) => { if (t.day < d && ACTIVE.includes(t.status)) { t.status = "expired"; t.closed_at = Date.now(); } });
  }
  function createTicket(name, phone, email, source, status) {
    const d = today(), n = Date.now();
    const token = Math.max(0, ...T().filter((t) => t.day === d).map((t) => t.token)) + 1;
    const t = { id: db.nextId++, day: d, token, pos: token, key: Math.random().toString(36).slice(2, 12), name, phone, email,
      source, status, chair: null, expected_time: null, created_at: n, approved_at: status === "waiting" ? n : null,
      started_at: null, finished_at: null, notified_at: null, closed_at: null };
    T().push(t);
    return t;
  }
  function getTicket(id, statuses) {
    const t = T().find((x) => x.id === +id);
    if (!t) throw err(404, "Customer not found");
    if (statuses && !statuses.includes(t.status)) throw err(409, "That customer has already moved on. Refreshing...");
    return t;
  }
  function autoNotify() {
    const s = snapshot(), na = +S("notify_ahead"), nm = +S("notify_minutes");
    s.waiting.forEach((w, i) => {
      if (w.notified_at || !w.email) return;
      const mins = minsBetween(s.now, s.est[w.id]);
      if (i <= na || mins <= nm) { w.notified_at = Date.now(); sendEmail(w, "near", { ahead: i, minutes: Math.max(0, mins) }); }
    });
  }

  /* ---------- emails (shown in the Emails tab, never sent) ---------- */
  const ticketLink = (key) => location.href.replace(/[^/]*$/, "") + "ticket.html?k=" + key;
  function renderEmail(t, kind, kw = {}) {
    const first = t.name.split(" ")[0], link = ticketLink(t.key), num = `#${t.token}`, sign = `\n\n${SHOP}, ${AREA}`;
    if (kind === "received") return [`You're in line, ${num}: waiting for confirmation`,
      `Hi ${first},\n\nThanks for joining the ${SHOP} queue. Your number is ${num}.\n\nThe shop will confirm your place shortly. You won't appear in the live queue until it's confirmed.\n\nTrack your place live: ${link}` + sign];
    if (kind === "confirmed") {
      let body = `Hi ${first},\n\nYour place in the queue is confirmed.\n\nYour number: ${num}\nExpected time: around ${t.expected_time || "soon"}\nPeople ahead of you: ${kw.ahead || 0}\n\n`;
      body += kw.soon ? "Your turn is coming up soon, so please head to the shop now.\n\n"
        : `No need to wait in the shop. We'll email you again when your turn is near (${S("notify_ahead")} people ahead or about ${S("notify_minutes")} minutes).\n\n`;
      body += `Track your place live: ${link}\n\nCan't make it? Please leave the queue from the link above so everyone behind you moves up.` + sign;
      return [`Confirmed: you're ${num} at ${SHOP}`, body];
    }
    if (kind === "rejected") return ["Sorry, we couldn't fit you in",
      `Hi ${first},\n\nSorry, the shop wasn't able to accept your queue request (${num}) this time. Please try again later or call into the shop.` + sign];
    if (kind === "near") {
      const a = kw.ahead || 0;
      const who = a === 0 ? "You're next!" : `Only ${a} ${a === 1 ? "person" : "people"} ahead of you.`;
      return [`Your turn is near, ${num}: head to ${SHOP} now`,
        `Hi ${first},\n\nYour turn is coming up. ${who}\nEstimated wait: about ${kw.minutes || 0} minutes.\n\nPlease make your way to the shop now so you don't lose your place.\n\nLive status: ${link}` + sign];
    }
    return [`${SHOP}: please come to the shop now (${num})`,
      `Hi ${first},\n\nThe shop is ready for you soon. Please come to ${SHOP} now, your number is ${num}.\n\nLive status: ${link}` + sign];
  }
  function sendEmail(t, kind, kw) {
    if (!t.email) return;
    const [subject, body] = renderEmail(t, kind, kw);
    db.emails.unshift({ ticket_id: t.id, to: t.email, subject, body, created_at: Date.now(), status: "demo" });
    db.emails.length = Math.min(db.emails.length, 200);
  }

  /* ---------- public API ---------- */
  function publicQueue() {
    const s = snapshot(), [ok, msg] = queueStatus(s);
    const top = Math.max(s.chairs_n, ...Object.keys(s.occ).map(Number));
    const chairs = [];
    for (let c = 1; c <= top; c++) {
      const r = s.occ[c];
      chairs.push({ chair: c, active: c <= s.chairs_n, token: r ? r.token : null, name: r ? shortName(r.name) : null });
    }
    const waiting = s.waiting.map((w) => ({ token: w.token, name: shortName(w.name), eta: hm12(s.est[w.id]), source: w.source }));
    return { open: ok, message: msg, chairs, chairs_n: s.chairs_n, in_chair_count: s.in_chair.length, waiting,
      waiting_count: waiting.length, wait_minutes: Math.max(0, minsBetween(s.now, s.next_start)), avg: s.avg,
      hours: hoursList(), now: hm12(s.now) };
  }
  function join(b) {
    const name = clean(b.name, 40), phone = normPhone(b.phone), email = clean(b.email, 120).toLowerCase();
    if (name.length < 2) throw err(400, "Please enter your name.");
    const digits = phone.replace("+", "").length;
    if (digits < 7 || digits > 15) throw err(400, "Please enter a valid mobile number.");
    if (!EMAIL_RE.test(email)) throw err(400, "Please enter a valid email so we can tell you when your turn is near.");
    const [ok, msg] = queueStatus();
    if (!ok) throw err(400, msg);
    const ex = T().find((t) => t.day === today() && ACTIVE.includes(t.status) && (t.email === email || t.phone === phone));
    if (ex) return { key: ex.key, token: ex.token, existing: true };
    const t = createTicket(name, phone, email, "online", "pending");
    sendEmail(t, "received");
    return { key: t.key, token: t.token };
  }
  function ticketView(key) {
    const t = T().find((x) => x.key === key);
    if (!t) throw err(404, "Ticket not found");
    const s = snapshot();
    let status = t.status;
    if (t.day !== s.day && ACTIVE.includes(status)) status = "expired";
    const out = { token: t.token, name: t.name.split(" ")[0], status, source: t.source, expected_time: t.expected_time,
      joined: hm12(t.created_at), waiting_count: s.waiting.length, pending_ahead: 0,
      notify_ahead: S("notify_ahead"), notify_minutes: S("notify_minutes") };
    if (status === "waiting") {
      const idx = s.waiting.findIndex((w) => w.id === t.id), eta = s.est[t.id];
      Object.assign(out, { position: idx + 1, ahead: idx, eta: hm12(eta), wait_minutes: Math.max(0, minsBetween(s.now, eta)) });
      out.near = idx <= +S("notify_ahead") || out.wait_minutes <= +S("notify_minutes");
    } else if (status === "in_chair") out.chair = t.chair;
    else if (status === "pending") out.pending_ahead = s.pending.filter((p) => p.pos < t.pos).length;
    return out;
  }
  function ticketCancel(key) {
    const t = T().find((x) => x.key === key);
    if (!t) throw err(404, "Ticket not found");
    if (!["pending", "waiting"].includes(t.status)) throw err(409, "This ticket can't be cancelled any more.");
    t.status = "cancelled"; t.closed_at = Date.now();
    autoNotify();
    return { ok: true };
  }

  /* ---------- admin API ---------- */
  const tdict = (r, extra = {}) => ({ id: r.id, token: r.token, name: r.name, phone: r.phone, email: r.email, source: r.source,
    status: r.status, expected_time: r.expected_time, key: r.key, joined: hm12(r.created_at), ...extra });
  function adminState() {
    const s = snapshot(), [ok, msg] = queueStatus(s), n = s.now;
    const top = Math.max(s.chairs_n, ...Object.keys(s.occ).map(Number));
    const chairs = [];
    for (let c = 1; c <= top; c++) {
      const r = s.occ[c];
      chairs.push({ chair: c, active: c <= s.chairs_n, ticket: r ? tdict(r, { mins: minsBetween(r.started_at, n) }) : null });
    }
    const waiting = s.waiting.map((w, i) => tdict(w, { ahead: i, eta: hm12(s.est[w.id]),
      eta_min: Math.max(0, minsBetween(n, s.est[w.id])), notified: !!w.notified_at }));
    const pending = s.pending.map((p) => {
      const rows = [...s.waiting, p].sort((a, b) => a.pos - b.pos);
      const [est] = estimate(rows, s);
      const d = new Date(est[p.id]);
      return tdict(p, { suggested: `${pad(d.getHours())}:${pad(d.getMinutes())}`, ahead: rows.filter((r) => r.pos < p.pos).length });
    });
    const cnt = {};
    T().filter((t) => t.day === s.day).forEach((t) => (cnt[t.status] = (cnt[t.status] || 0) + 1));
    return { now: hm12(n), open: ok, message: msg, paused: S("paused"), always_open: S("always_open"), chairs_n: s.chairs_n,
      avg: s.avg, chairs, waiting, pending, next: s.waiting[0] ? tdict(s.waiting[0]) : null,
      today: { done: cnt.done || 0, no_show: cnt.no_show || 0, cancelled: cnt.cancelled || 0, rejected: cnt.rejected || 0 },
      email_mode: "demo" };
  }
  function timeInput(v) {
    v = clean(v, 5);
    if (!v) return null;
    if (!/^\d{2}:\d{2}$/.test(v)) throw err(400, "Please enter a time like 15:30");
    return fmt12(v).includes(":") ? fmt12(v) : fmt12(v).replace(" ", ":00 ");
  }
  function seatNext(chair) {
    const s = snapshot();
    if (chair < 1 || chair > s.chairs_n) throw err(400, "That chair isn't active today.");
    if (s.occ[chair]) throw err(409, "That chair is already busy.");
    if (!s.waiting.length) throw err(409, "Nobody is waiting.");
    const w = s.waiting[0];
    Object.assign(w, { status: "in_chair", chair, started_at: Date.now() });
    return w;
  }
  const actions = {
    approve(b) {
      const t = getTicket(b.id, ["pending"]);
      const exp = timeInput(b.expected_time);
      Object.assign(t, { status: "waiting", approved_at: Date.now(), expected_time: exp });
      const s = snapshot(), idx = s.waiting.findIndex((w) => w.id === t.id);
      if (!exp) t.expected_time = hm12(s.est[t.id]);
      const soon = idx <= +S("notify_ahead") || minsBetween(s.now, s.est[t.id]) <= +S("notify_minutes");
      if (soon) t.notified_at = Date.now();
      sendEmail(t, "confirmed", { ahead: idx, soon });
      return { ok: true };
    },
    reject(b) {
      const t = getTicket(b.id, ["pending"]);
      Object.assign(t, { status: "rejected", closed_at: Date.now() });
      sendEmail(t, "rejected");
      return { ok: true };
    },
    walkin(b) {
      const name = clean(b.name, 40);
      if (name.length < 2) throw err(400, "Please enter the customer's name.");
      const email = clean(b.email, 120).toLowerCase() || null;
      if (email && !EMAIL_RE.test(email)) throw err(400, "That email doesn't look right.");
      const t = createTicket(name, b.phone ? normPhone(b.phone) : null, email, "walkin", "waiting");
      t.expected_time = hm12(snapshot().est[t.id]);
      autoNotify();
      return { ok: true, token: t.token };
    },
    seat(b) { const w = seatNext(+b.chair); autoNotify(); return { ok: true, token: w.token }; },
    finish(b) {
      const chair = +b.chair;
      const r = T().find((t) => t.day === today() && t.status === "in_chair" && t.chair === chair);
      if (!r) throw err(409, "That chair is already free.");
      Object.assign(r, { status: "done", finished_at: Date.now() });
      let seated = null;
      if (b.seat_next && chair <= Math.max(1, +S("chairs")) && snapshot().waiting.length) seated = seatNext(chair).token;
      autoNotify();
      return { ok: true, seated };
    },
    unseat(b) {
      const t = getTicket(b.id, ["in_chair"]);
      const w = snapshot().waiting;
      Object.assign(t, { status: "waiting", chair: null, started_at: null, pos: w.length ? w[0].pos - 1 : t.pos });
      return { ok: true };
    },
    noshow(b) { const t = getTicket(b.id, ["waiting"]); Object.assign(t, { status: "no_show", closed_at: Date.now() }); autoNotify(); return { ok: true }; },
    remove(b) { const t = getTicket(b.id, ACTIVE); Object.assign(t, { status: "cancelled", chair: null, closed_at: Date.now() }); autoNotify(); return { ok: true }; },
    skip(b) {
      const t = getTicket(b.id, ["waiting"]);
      const nxt = snapshot().waiting.find((w) => w.pos > t.pos);
      if (!nxt) throw err(409, "They're already last in the queue.");
      [t.pos, nxt.pos] = [nxt.pos, t.pos];
      autoNotify();
      return { ok: true };
    },
    notify(b) {
      const t = getTicket(b.id, ["waiting", "pending"]);
      if (!t.email) throw err(400, "This customer didn't leave an email.");
      t.notified_at = Date.now();
      sendEmail(t, "manual");
      return { ok: true };
    },
    chairs(b) {
      const n = +b.count;
      if (!(n >= 1 && n <= 12)) throw err(400, "Chairs must be between 1 and 12.");
      db.settings.chairs = n;
      autoNotify();
      return { ok: true };
    },
    pause(b) { db.settings.paused = !!b.paused; return { ok: true }; },
    settings(b) {
      if (b.hours) {
        const hours = {};
        ORDER.forEach((k, i) => {
          const h = b.hours[k];
          if (h && h[1] <= h[0]) throw err(400, `Closing time must be after opening time (${NAMES[i]}).`);
          hours[k] = h ? [h[0], h[1]] : null;
        });
        db.settings.hours = hours;
      }
      for (const [k, lo, hi] of [["close_before", 0, 240], ["avg_default", 5, 120], ["notify_ahead", 0, 10], ["notify_minutes", 0, 120]]) {
        if (k in b) {
          const v = parseInt(b[k], 10);
          if (!(v >= lo && v <= hi)) throw err(400, `${k} must be between ${lo} and ${hi}`);
          db.settings[k] = v;
        }
      }
      if ("always_open" in b) db.settings.always_open = !!b.always_open;
      if (b.new_password) throw err(400, "The password can't be changed in this online demo.");
      return { ok: true };
    },
    "demo-data"() { db.tickets = []; db.emails = []; db.nextId = 1; db.settings.chairs = 3; seed(); return { ok: true }; },
    reset() { db.tickets = []; db.emails = []; return { ok: true }; },
  };
  const ckey = (t) => t.email || t.phone || t.name.toLowerCase();
  function customers(q) {
    const term = (q || "").toLowerCase();
    const map = new Map();
    for (const t of T()) {
      if (t.status === "rejected") continue;
      if (term && ![t.name, t.phone, t.email].some((v) => (v || "").toLowerCase().includes(term))) continue;
      const k = ckey(t);
      const c = map.get(k) || { name: t.name, phone: t.phone, email: t.email, visits: 0, no_shows: 0, online: 0, walkin: 0, first_visit: t.day, last_visit: t.day };
      c.visits += t.status === "done"; c.no_shows += t.status === "no_show"; c[t.source] += 1;
      if (t.day < c.first_visit) c.first_visit = t.day;
      if (t.day > c.last_visit) c.last_visit = t.day;
      c.phone = c.phone || t.phone; c.email = c.email || t.email;
      map.set(k, c);
    }
    return { customers: [...map.values()].sort((a, b) => b.last_visit.localeCompare(a.last_visit) || b.visits - a.visits) };
  }
  function stats() {
    const n = Date.now(), d0 = today();
    const ago = (k) => dayKey(n - k * 86400000);
    const done = T().filter((t) => t.status === "done");
    const cnt = (f) => T().filter(f).length;
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const dt = new Date(n - i * 86400000), k = dayKey(dt);
      days.push({ label: dt.toLocaleDateString("en-IE", { weekday: "short" }) + " " + dt.getDate(), value: done.filter((t) => t.day === k).length, today: i === 0 });
    }
    const m30 = done.filter((t) => t.day >= ago(29));
    const byHour = {}, svc = [], waits = [];
    m30.forEach((t) => {
      const h = new Date(t.started_at).getHours();
      byHour[h] = (byHour[h] || 0) + 1;
      svc.push((t.finished_at - t.started_at) / MIN);
      waits.push(Math.max(0, (t.started_at - (t.approved_at || t.created_at)) / MIN));
    });
    const hours = [];
    for (let h = 9; h < 20; h++) hours.push({ label: fmt12(`${pad(h)}:00`), value: byHour[h] || 0 });
    const wd = {};
    const perDay = {};
    m30.filter((t) => t.day < d0).forEach((t) => (perDay[t.day] = (perDay[t.day] || 0) + 1));
    Object.entries(perDay).forEach(([k, v]) => { const i = (new Date(k + "T12:00").getDay() + 6) % 7; (wd[i] = wd[i] || []).push(v); });
    const weekdays = NAMES.map((nm, i) => ({ label: nm.slice(0, 3), value: wd[i] ? Math.round((10 * wd[i].reduce((a, b) => a + b, 0)) / wd[i].length) / 10 : 0 }));
    const avg = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null);
    const allKeys = {};
    done.forEach((t) => (allKeys[ckey(t)] = (allKeys[ckey(t)] || 0) + 1));
    return {
      today: done.filter((t) => t.day === d0).length, week: done.filter((t) => t.day >= ago(6)).length, month: m30.length,
      no_show_month: cnt((t) => t.status === "no_show" && t.day >= ago(29)), cancel_month: cnt((t) => t.status === "cancelled" && t.day >= ago(29)),
      avg_service: avg(svc), avg_wait: avg(waits),
      online: m30.filter((t) => t.source === "online").length, walkin: m30.filter((t) => t.source === "walkin").length,
      unique_month: new Set(m30.map(ckey)).size, returning: Object.values(allKeys).filter((v) => v > 1).length,
      days, hours, weekdays,
    };
  }
  function emails() {
    return { mode: "demo", emails: db.emails.map((e) => {
      const t = T().find((x) => x.id === e.ticket_id);
      const d = new Date(e.created_at);
      return { to: e.to, subject: e.subject, body: e.body, status: e.status,
        time: d.toLocaleDateString("en-IE", { day: "2-digit", month: "short" }) + ", " + hm12(e.created_at),
        token: t && t.token, name: t && t.name };
    }) };
  }

  /* ---------- sample data ---------- */
  function seed() {
    let a = 24;
    const rnd = () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
    const FIRST = ["Liam", "Jack", "Conor", "Sean", "Darragh", "Cian", "Oisin", "Adam", "Luke", "Callum", "Aaron", "Ryan", "Evan", "Fionn", "Rian", "Dylan", "Noah", "James", "Daniel", "Michael", "Patrick", "Mohammed", "Ahmed", "Tomasz", "Jakub", "Ali", "Kyle", "Ben", "Josh", "Niall", "Eoin", "Shane", "Mark", "Dean", "Kevin", "Oscar", "Leo", "Harry", "Tadhg", "Ronan", "Bilal", "Mateo", "Andrei", "David"];
    const LAST = ["Murphy", "Kelly", "Byrne", "Ryan", "O'Brien", "Walsh", "O'Sullivan", "Doyle", "McCarthy", "Nolan", "Kavanagh", "Brennan", "Dunne", "Lynch", "Farrell", "Keane", "Nowak", "Khan", "Kowalski", "Daly", "Moran", "Quinn", "Carroll", "Healy", "Popescu", "Silva", "Hussain", "Reilly"];
    const pool = [];
    for (let i = 0; i < 260; i++) {
      const f = pick(FIRST), l = pick(LAST);
      pool.push([`${f} ${l}`, "08" + pick("35679") + Array.from({ length: 7 }, () => int(0, 9)).join(""),
        `${f}.${l}`.toLowerCase().replace("'", "") + int(1, 99) + "@example.com"]);
    }
    const person = () => (rnd() < 0.45 ? pick(pool.slice(0, 70)) : pick(pool));
    const ins = (o) => T().push(Object.assign({ id: db.nextId++, key: Math.random().toString(36).slice(2, 12), pos: o.token, chair: null,
      expected_time: null, approved_at: null, started_at: null, finished_at: null, notified_at: null, closed_at: null }, o));
    const n = Date.now();
    for (let back = 30; back >= 1; back--) {
      const dt = new Date(n - back * 86400000), ds = dayKey(dt), h = S("hours")[JSDAYS[dt.getDay()]];
      if (!h) continue;
      const o = at(dt, h[0]), c = at(dt, h[1]);
      const base = { 5: 30, 6: 36, 0: 15 }[dt.getDay()] || 21;
      const total = base + int(-5, 6), span = (c - o) / MIN - 50;
      const arrivals = Array.from({ length: total }, () => {
        const u = rnd(), m = 0.6, tri = u < m ? Math.sqrt(u * m) : 1 - Math.sqrt((1 - u) * (1 - m));
        return o + Math.round(tri * span) * MIN;
      }).sort((x, y) => x - y);
      const chairs = [o, o, o];
      arrivals.forEach((arr, i) => {
        let [name, phone, email] = person();
        const source = rnd() < 0.62 ? "online" : "walkin";
        if (source === "walkin" && rnd() < 0.5) email = null;
        const appr = arr + int(1, 6) * MIN, r = rnd();
        const base = { day: ds, token: i + 1, name, phone, email, source, created_at: arr, approved_at: appr };
        if (r < 0.04) ins({ ...base, status: "no_show", closed_at: appr + 40 * MIN });
        else if (r < 0.07) ins({ ...base, status: "cancelled", closed_at: appr + 15 * MIN });
        else {
          let ci = 0;
          for (let j = 1; j < 3; j++) if (chairs[j] < chairs[ci]) ci = j;
          const start = Math.max(appr + int(2, 8) * MIN, chairs[ci]), end = start + int(16, 36) * MIN;
          chairs[ci] = end + int(1, 4) * MIN;
          ins({ ...base, status: "done", started_at: start, finished_at: end, chair: ci + 1 });
        }
      });
    }
    const ds = today();
    let tok = 0;
    const t0 = n - 150 * MIN;
    for (let k = 0; k < 6; k++) {
      const [name, phone, email] = person(), st = t0 + k * 22 * MIN;
      ins({ day: ds, token: ++tok, name, phone, email, source: k % 3 ? "online" : "walkin", status: "done", created_at: st - 30 * MIN,
        approved_at: st - 25 * MIN, started_at: st, finished_at: st + int(18, 30) * MIN, chair: (k % 3) + 1 });
    }
    [[1, 14], [2, 5]].forEach(([chair, ago]) => {
      const [name, phone, email] = person(), st = n - ago * MIN;
      ins({ day: ds, token: ++tok, name, phone, email, source: "online", status: "in_chair", created_at: st - 40 * MIN,
        approved_at: st - 35 * MIN, started_at: st, chair });
    });
    ["online", "walkin", "online", "online"].forEach((src, k) => {
      let [name, phone, email] = person();
      if (src === "walkin") email = null;
      const cr = n - (30 - k * 6) * MIN;
      ins({ day: ds, token: ++tok, name, phone, email, source: src, status: "waiting", created_at: cr, approved_at: cr + 2 * MIN });
    });
    for (let k = 0; k < 2; k++) {
      const [name, phone, email] = person();
      ins({ day: ds, token: ++tok, name, phone, email, source: "online", status: "pending", created_at: n - (4 - k * 2) * MIN });
    }
    const s = snapshot();
    s.waiting.forEach((w, i) => { w.expected_time = hm12(s.est[w.id]); if (i < 2) w.notified_at = n; });
  }

  /* ---------- router ---------- */
  window.demoApi = async function (path, body) {
    load();
    expireOld();
    const [p, qs] = path.split("?");
    const params = new URLSearchParams(qs || "");
    const post = body !== undefined;
    let res;
    const m = p.match(/^\/api\/ticket\/([\w-]+)(\/cancel)?$/);
    if (!post && p === "/api/public/queue") res = publicQueue();
    else if (post && p === "/api/join") res = join(body);
    else if (m && !post && !m[2]) res = ticketView(m[1]);
    else if (m && post && m[2]) res = ticketCancel(m[1]);
    else if (post && p === "/api/admin/login") {
      if (String(body.password || "") !== PASSWORD) throw err(401, `Wrong password. In this demo it's "${PASSWORD}".`);
      localStorage.setItem(AUTH, "1");
      res = { ok: true };
    } else if (p.startsWith("/api/admin/")) {
      if (!localStorage.getItem(AUTH)) throw err(401, "Please log in.");
      const name = p.slice("/api/admin/".length);
      if (post && name === "logout") { localStorage.removeItem(AUTH); res = { ok: true }; }
      else if (post && actions[name]) res = actions[name](body);
      else if (!post && name === "state") res = adminState();
      else if (!post && name === "customers") res = customers(params.get("q"));
      else if (!post && name === "stats") res = stats();
      else if (!post && name === "emails") res = emails();
      else if (!post && name === "settings") res = { ...db.settings, email_mode: "demo" };
    }
    if (res === undefined) throw err(404, "Not found");
    save();
    return JSON.parse(JSON.stringify(res));
  };

  /* ---------- demo banner ---------- */
  document.addEventListener("DOMContentLoaded", () => {
    const bar = document.createElement("div");
    bar.className = "demobar";
    bar.innerHTML = `<b>Live demo</b> · runs entirely in your browser, nothing is sent anywhere ·
      <a href="index.html">Customer view</a> · <a href="admin.html">Owner view</a> (password <code>${PASSWORD}</code>) ·
      <a href="screen.html">Shop TV</a> · <a href="../">About</a> ·
      <a href="#" id="demoReset">Reset demo</a>`;
    document.body.prepend(bar);
    bar.querySelector("#demoReset").addEventListener("click", (e) => {
      e.preventDefault();
      localStorage.removeItem(KEY);
      localStorage.removeItem("bb_ticket");
      location.reload();
    });
  });
})();
