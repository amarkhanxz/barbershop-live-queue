const BASE_TITLE = document.title;
let state = null;
let currentTab = "queue";
const editedTimes = {}; // owner-typed expected times for pending requests, kept across refreshes

/* ---------- auth ---------- */
async function boot() {
  try {
    await refresh();
    show(true);
  } catch (e) {
    if (e.status === 401) show(false);
  }
}
function show(loggedIn) {
  $("#loginView").classList.toggle("hidden", loggedIn);
  $("#appView").classList.toggle("hidden", !loggedIn);
}
$("#loginForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    await api("/api/admin/login", { body: Object.fromEntries(new FormData(ev.target)) });
    ev.target.reset();
    show(true);
    refresh();
  } catch (e) { toast(e.message, true); }
});
$("#logout").addEventListener("click", async () => {
  await api("/api/admin/logout", { body: {} }).catch(() => {});
  show(false);
});

/* ---------- tabs ---------- */
$("#tabs").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-tab]");
  if (!b) return;
  currentTab = b.dataset.tab;
  $$("#tabs button").forEach((x) => x.classList.toggle("on", x === b));
  $$(".tab").forEach((t) => t.classList.toggle("hidden", t.id !== "tab-" + currentTab));
  refresh();
});

async function refresh() {
  if (currentTab === "queue") renderQueue(state = await api("/api/admin/state"));
  else {
    // keep the pending badge fresh on other tabs
    api("/api/admin/state").then((s) => { state = s; badge(); }).catch(() => {});
    if (currentTab === "customers") loadCustomers();
    if (currentTab === "stats") loadStats();
    if (currentTab === "emails") loadEmails();
    if (currentTab === "settings") loadSettings();
  }
}
function badge() {
  const n = state ? state.pending.length : 0;
  const dot = $("#pendingDot");
  dot.textContent = n;
  dot.classList.toggle("hidden", !n);
  document.title = (n ? `(${n}) ` : "") + BASE_TITLE;
}

/* ---------- actions ---------- */
async function act(name, body, okMsg) {
  try {
    const r = await api("/api/admin/" + name, { body });
    if (okMsg) toast(typeof okMsg === "function" ? okMsg(r) : okMsg);
    await refresh();
    return r;
  } catch (e) {
    if (e.status === 401) return show(false);
    toast(e.message, true);
    refresh();
  }
}

/* ---------- queue tab ---------- */
const srcBadge = (s) => `<span class="badge ${s}">${s === "walkin" ? "Walk-in" : "Online"}</span>`;
const contact = (t) => [
  t.phone ? `<a href="tel:${esc(t.phone)}">${esc(t.phone)}</a>` : "",
  t.email ? `<a href="mailto:${esc(t.email)}">${esc(t.email)}</a>` : "",
].filter(Boolean).join(" · ") || "No contact details";

function renderQueue(s) {
  badge();
  $("#chairCount").textContent = s.chairs_n;
  $("#chairMinus").disabled = s.chairs_n <= 1;
  const pb = $("#pauseBtn");
  pb.textContent = s.paused ? "▶ Resume online queue" : "⏸ Pause online queue";
  pb.className = "btn " + (s.paused ? "green" : "");
  const qs = $("#qStatus");
  qs.textContent = s.open ? "Online queue open" : "Online queue closed";
  qs.className = "pill " + (s.open ? "open" : "closed");
  qs.title = s.message;

  $("#todayBar").innerHTML = `
    <span>Today: <b>${s.today.done}</b> served</span>
    <span><b>${s.waiting.length}</b> waiting</span>
    <span><b>${s.pending.length}</b> to approve</span>
    <span><b>${s.today.no_show}</b> no-shows</span>
    <span><b>${s.today.cancelled}</b> left the queue</span>
    <span>Average cut: <b>${s.avg} min</b></span>
    <span>Emails: <b>${s.email_mode === "smtp" ? "live" : "demo mode"}</b></span>
    ${s.open ? "" : `<span class="long">${esc(s.message)}</span>`}`;

  $("#aChairs").innerHTML = s.chairs.map((c) => {
    const t = c.ticket;
    if (t) return `
      <div class="achair busy ${c.active ? "" : "off"}">
        <div class="lbl"><span>Chair ${c.chair}${c.active ? "" : " (closing)"}</span>${srcBadge(t.source)}</div>
        <div class="who"><b>#${t.token}</b><span>${esc(t.name)}</span></div>
        <div class="meta ${t.mins > s.avg + 10 ? "long" : ""}">In the chair ${t.mins} min</div>
        <div class="acts">
          ${c.active && s.next ? `<button class="btn green" data-finish="${c.chair}" data-next="1">✓ Finish &amp; seat #${s.next.token}</button>` : ""}
          <button class="btn ${c.active && s.next ? "" : "green"}" data-finish="${c.chair}">✓ Finish</button>
          <button class="btn sm ghost" data-unseat="${t.id}" title="Seated by mistake? Put them back at the front of the queue">Undo</button>
        </div>
      </div>`;
    return `
      <div class="achair free">
        <div class="lbl"><span>Chair ${c.chair}</span></div>
        <div class="who"><b>Free</b></div>
        <div class="meta">${s.next ? "Next in line: #" + s.next.token + " " + esc(s.next.name) : "Nobody waiting"}</div>
        <div class="acts">${s.next ? `<button class="btn primary" style="flex:1" data-seat="${c.chair}">Seat #${s.next.token} ${esc(s.next.name.split(" ")[0])}</button>` : ""}</div>
      </div>`;
  }).join("");

  $("#wCount").textContent = s.waiting.length;
  $("#aWaiting").innerHTML = s.waiting.length ? s.waiting.map((w, i) => `
    <div class="row ${i === 0 ? "first" : ""}">
      <div class="tok">#${w.token}</div>
      <div>
        <div class="nm">${esc(w.name)} ${srcBadge(w.source)} ${w.notified ? '<span class="badge sent">✓ Emailed</span>' : ""}</div>
        <div class="ct">${contact(w)}</div>
      </div>
      <div class="eta"><b>${i === 0 ? "Next" : esc(w.eta)}</b>${i === 0 ? "" : "in ~" + fmtMin(w.eta_min)}${w.expected_time ? "<br>told: " + esc(w.expected_time) : ""}</div>
      <div class="acts">
        ${w.email ? `<button class="btn sm" data-notify="${w.id}">✉ ${w.notified ? "Email again" : "Email: come now"}</button>` : ""}
        ${i < s.waiting.length - 1 ? `<button class="btn sm" data-skip="${w.id}" title="Not here yet? Swap with the person behind">↓ Move back one</button>` : ""}
        <button class="btn sm" data-noshow="${w.id}">No-show</button>
        <button class="btn sm danger" data-remove="${w.id}">Remove</button>
      </div>
    </div>`).join("") : `<div class="empty">Nobody waiting. Add a walk-in or approve a request.</div>`;

  $("#pCount").textContent = s.pending.length;
  const pend = $("#aPending");
  if (!pend.contains(document.activeElement)) {
    pend.innerHTML = s.pending.length ? s.pending.map((p) => `
      <div class="row pend">
        <div class="tok">#${p.token}</div>
        <div>
          <div class="nm">${esc(p.name)}</div>
          <div class="ct">${contact(p)}</div>
          <div class="ct">Requested ${esc(p.joined)} · ${p.ahead} ahead if approved</div>
        </div>
        <div class="acts">
          <label>Expected time<input type="time" data-time="${p.id}" value="${esc(editedTimes[p.id] || p.suggested)}"></label>
          <button class="btn green" data-approve="${p.id}">✓ Approve</button>
          <button class="btn sm danger" data-reject="${p.id}">Reject</button>
        </div>
      </div>`).join("") : `<div class="empty">No new requests.</div>`;
  }
}

$("#tab-queue").addEventListener("input", (ev) => {
  if (ev.target.dataset.time) editedTimes[ev.target.dataset.time] = ev.target.value;
});

$("#tab-queue").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  const find = (id) => state && [...state.waiting, ...state.pending].find((x) => String(x.id) === id);
  if (d.seat) return act("seat", { chair: +d.seat }, (r) => `#${r.token} is in chair ${d.seat}`);
  if (d.finish) return act("finish", { chair: +d.finish, seat_next: !!d.next },
    (r) => r.seated ? `Done! #${r.seated} is now in chair ${d.finish}` : `Chair ${d.finish} is free`);
  if (d.unseat) return act("unseat", { id: +d.unseat }, "Put back at the front of the queue");
  if (d.notify) return act("notify", { id: +d.notify }, "Email sent: come to the shop now");
  if (d.skip) return act("skip", { id: +d.skip }, "Moved back one place");
  if (d.noshow) {
    const t = find(d.noshow);
    if (!confirm(`Mark #${t?.token} ${t?.name} as a no-show?`)) return;
    return act("noshow", { id: +d.noshow }, "Marked as no-show");
  }
  if (d.remove) {
    const t = find(d.remove);
    if (!confirm(`Remove #${t?.token} ${t?.name} from the queue?`)) return;
    return act("remove", { id: +d.remove }, "Removed");
  }
  if (d.approve) {
    const input = $(`input[data-time="${d.approve}"]`);
    const r = await act("approve", { id: +d.approve, expected_time: input ? input.value : "" }, "Approved: they're in the queue and have been emailed");
    if (r) delete editedTimes[d.approve];
    return;
  }
  if (d.reject) {
    const t = find(d.reject);
    if (!confirm(`Reject #${t?.token} ${t?.name}? They'll get an email.`)) return;
    return act("reject", { id: +d.reject }, "Request rejected");
  }
});

$("#chairPlus").addEventListener("click", () => act("chairs", { count: state.chairs_n + 1 }));
$("#chairMinus").addEventListener("click", () => {
  const top = state.chairs.find((c) => c.chair === state.chairs_n);
  if (top && top.ticket && !confirm(`Chair ${state.chairs_n} is busy. Close it after this haircut?`)) return;
  act("chairs", { count: state.chairs_n - 1 });
});
$("#pauseBtn").addEventListener("click", () =>
  act("pause", { paused: !state.paused }, state.paused ? "Online queue is open again" : "Online queue paused: no new online joins"));

const dlg = $("#walkinDlg");
$("#walkinBtn").addEventListener("click", () => { $("#walkinForm").reset(); dlg.showModal(); });
$("#walkinForm").addEventListener("submit", async (ev) => {
  if (ev.submitter && ev.submitter.value === "cancel") return;
  ev.preventDefault();
  const r = await act("walkin", Object.fromEntries(new FormData(ev.target)), (r) => `Walk-in added as #${r.token}`);
  if (r) dlg.close();
});

/* ---------- customers ---------- */
let custTimer;
$("#custSearch").addEventListener("input", () => { clearTimeout(custTimer); custTimer = setTimeout(loadCustomers, 250); });
async function loadCustomers() {
  const q = $("#custSearch").value.trim();
  const d = await api("/api/admin/customers?q=" + encodeURIComponent(q));
  $("#custCount").textContent = d.customers.length + " customers";
  $("#custBody").innerHTML = d.customers.map((c) => `
    <tr><td><b>${esc(c.name)}</b></td><td>${esc(c.phone || "–")}</td><td>${esc(c.email || "–")}</td>
    <td class="num">${c.visits}</td><td class="num">${c.no_shows || "–"}</td>
    <td>${c.online >= c.walkin ? "Books online" : "Walks in"}</td>
    <td>${new Date(c.last_visit + "T12:00").toLocaleDateString("en-IE", { day: "numeric", month: "short" })}</td></tr>`).join("")
    || `<tr><td colspan="7" class="muted" style="text-align:center;padding:30px">No customers found.</td></tr>`;
}

$("#csvBtn").addEventListener("click", async (ev) => {
  if (!DEMO) return; // the server sends the file itself
  ev.preventDefault();
  const d = await api("/api/admin/customers");
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [["Name", "Phone", "Email", "Visits", "No-shows", "Booked online", "Walk-ins", "First visit", "Last visit"]]
    .concat(d.customers.map((c) => [c.name, c.phone, c.email, c.visits, c.no_shows, c.online, c.walkin, c.first_visit, c.last_visit]));
  const blob = new Blob(["﻿" + rows.map((r) => r.map(cell).join(",")).join("\r\n")], { type: "text/csv" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "customers.csv" });
  a.click();
});

/* ---------- stats ---------- */
async function loadStats() {
  const s = await api("/api/admin/stats");
  const pct = s.online + s.walkin ? Math.round((100 * s.online) / (s.online + s.walkin)) : 0;
  const tile = (v, label, sub = "") => `<div class="tile"><b>${v ?? "–"}</b><span>${label}</span>${sub ? `<small>${sub}</small>` : ""}</div>`;
  $("#tiles").innerHTML = [
    tile(s.today, "served today"),
    tile(s.week, "served in the last 7 days"),
    tile(s.month, "served in the last 30 days"),
    tile(s.avg_service != null ? s.avg_service + " min" : null, "average haircut"),
    tile(s.avg_wait != null ? s.avg_wait + " min" : null, "average wait after confirming"),
    tile(pct + "%", "booked online", `${s.online} online · ${s.walkin} walk-in (30 days)`),
    tile(s.unique_month, "different customers (30 days)", `${s.returning} returning customers in total`),
    tile(s.no_show_month, "no-shows (30 days)", `${s.cancel_month} left the queue themselves`),
  ].join("");
  bars($("#chDays"), s.days, "customers");
  bars($("#chHours"), s.hours, "haircuts started");
  bars($("#chWeek"), s.weekdays, "customers on average");
}
function bars(el, data, unit) {
  const max = Math.max(1, ...data.map((d) => d.value));
  const showVal = data.length <= 14;
  el.innerHTML = data.map((d, i) => `
    <div class="bar ${d.today ? "today" : ""}" data-tip="${esc(d.label)}: ${d.value} ${unit}">
      ${showVal && d.value ? `<span class="v">${d.value}</span>` : ""}
      <i style="height:${(d.value / max) * 82}%"></i>${data.length <= 8 || i % 2 === 0 ? `<em>${esc(d.label)}</em>` : ""}
    </div>`).join("");
}
const tip = $("#tip");
document.addEventListener("mousemove", (ev) => {
  const b = ev.target.closest("[data-tip]");
  if (!b) return tip.classList.add("hidden");
  tip.textContent = b.dataset.tip;
  tip.style.left = ev.clientX + "px";
  tip.style.top = ev.clientY + "px";
  tip.classList.remove("hidden");
});

/* ---------- emails ---------- */
async function loadEmails() {
  const d = await api("/api/admin/emails");
  $("#emailMode").innerHTML = d.mode === "demo"
    ? "<b>Demo mode:</b> emails aren't really sent. Each one the system would send is shown here so you can see exactly what customers get. Add email settings in <code>config.json</code> to send them for real."
    : "<b>Live:</b> emails are being sent to customers. The latest 200 are listed below.";
  $("#emailList").innerHTML = d.emails.map((m) => `
    <details class="mail">
      <summary><b>${esc(m.subject)}</b><span>to ${esc(m.to)}</span><span>${esc(m.time)}</span>
        <span class="badge ${m.status === "sent" || m.status === "demo" ? "sent" : ""}">${esc(m.status.split(":")[0])}</span></summary>
      <pre>${esc(m.body)}</pre>
    </details>`).join("") || `<div class="empty">No emails yet. Approve a request or add a walk-in with an email to see one.</div>`;
}

/* ---------- settings ---------- */
const DAYS = [["mon", "Monday"], ["tue", "Tuesday"], ["wed", "Wednesday"], ["thu", "Thursday"], ["fri", "Friday"], ["sat", "Saturday"], ["sun", "Sunday"]];
let settingsLoaded = false;
async function loadSettings() {
  if (settingsLoaded) return;
  const s = await api("/api/admin/settings");
  settingsLoaded = true;
  $("#hoursRows").innerHTML = DAYS.map(([k, label]) => {
    const h = s.hours[k];
    return `<div class="hrow" data-day="${k}">
      <b>${label}</b>
      <label><input type="checkbox" ${h ? "checked" : ""}> Open</label>
      <input type="time" value="${h ? h[0] : "10:00"}" ${h ? "" : "disabled"} aria-label="${label} opening time">
      <input type="time" value="${h ? h[1] : "19:00"}" ${h ? "" : "disabled"} aria-label="${label} closing time">
    </div>`;
  }).join("");
  const hf = $("#hoursForm"), nf = $("#notifyForm");
  hf.close_before.value = s.close_before;
  hf.always_open.checked = s.always_open;
  nf.notify_ahead.value = s.notify_ahead;
  nf.notify_minutes.value = s.notify_minutes;
  nf.avg_default.value = s.avg_default;
}
$("#hoursRows").addEventListener("change", (ev) => {
  if (ev.target.type !== "checkbox") return;
  ev.target.closest(".hrow").querySelectorAll("input[type=time]").forEach((i) => (i.disabled = !ev.target.checked));
});
$("#hoursForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const hours = {};
  $$("#hoursRows .hrow").forEach((r) => {
    const [o, c] = r.querySelectorAll("input[type=time]");
    hours[r.dataset.day] = r.querySelector("input[type=checkbox]").checked ? [o.value, c.value] : null;
  });
  const f = ev.target;
  await act("settings", { hours, close_before: f.close_before.value, always_open: f.always_open.checked }, "Opening hours saved");
});
$("#notifyForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  await act("settings", Object.fromEntries(new FormData(ev.target)), "Saved");
});
$("#pwForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const r = await act("settings", Object.fromEntries(new FormData(ev.target)), "Password changed");
  if (r) ev.target.reset();
});
$("#seedBtn").addEventListener("click", () => {
  if (confirm("Replace all customers with sample data?")) act("demo-data", {}, "Sample data loaded");
});
$("#resetBtn").addEventListener("click", () => {
  if (confirm("Delete ALL customers, queue history and emails? This can't be undone.")) act("reset", {}, "Everything cleared");
});

/* ---------- go ---------- */
boot();
setInterval(() => {
  if (document.hidden || $("#appView").classList.contains("hidden") || dlg.open) return;
  if (currentTab === "queue") refresh().catch((e) => e.status === 401 && show(false));
}, 4000);
