let myToken = null;

async function load() {
  try {
    render(await api("/api/public/queue"));
  } catch (e) {
    $("#openPill").textContent = "Offline";
    $("#openPill").className = "pill closed";
  }
  loadMine();
}

function render(d) {
  const pill = $("#openPill");
  pill.textContent = d.open ? "Queue open" : "Queue closed";
  pill.className = "pill " + (d.open ? "open" : "closed");

  $("#kWaiting").textContent = d.waiting_count;
  $("#kChairs").textContent = d.in_chair_count + "/" + Math.max(d.chairs_n, d.in_chair_count);
  $("#kWait").textContent = d.wait_minutes <= 0 ? "No wait" : "~" + fmtMin(d.wait_minutes);

  $("#chairs").innerHTML = d.chairs.map((c) => `
    <div class="chair ${c.token ? "busy" : "free"} ${c.active ? "" : "off"}">
      <div class="lbl">Chair ${c.chair}</div>
      <div class="tok">${c.token ? "#" + c.token : "Free"}</div>
      <div class="nm">${c.token ? esc(c.name) : c.active ? "Ready for next" : "Not in use today"}</div>
    </div>`).join("");

  $("#waitCount").textContent = d.waiting_count;
  $("#waiting").innerHTML = d.waiting.length
    ? d.waiting.map((w, i) => `
      <li class="${w.token === myToken ? "mine" : ""}">
        <span class="tok">#${w.token}</span>
        <span><span class="nm">${esc(w.name)}${w.token === myToken ? " (you)" : ""}</span>
          <span class="sub">${i === 0 ? "Next up" : i + " ahead"}</span></span>
        <span class="eta"><b>${esc(w.eta)}</b>approx.</span>
      </li>`).join("")
    : `<li class="empty" style="display:block">Nobody waiting. Join now and you'll be next.</li>`;

  const closed = $("#closedMsg");
  closed.classList.toggle("hidden", d.open);
  closed.textContent = d.open ? "" : d.message;
  $$("#joinForm input, #joinForm button").forEach((el) => (el.disabled = !d.open));

  $("#hours").innerHTML = d.hours.map((h) =>
    `<tr class="${h.today ? "today" : ""}"><td>${h.day}${h.today ? " (today)" : ""}</td><td>${esc(h.text)}</td></tr>`).join("");
}

async function loadMine() {
  const key = localStorage.getItem("bb_ticket");
  const box = $("#myTicket");
  if (!key) { box.classList.add("hidden"); myToken = null; return; }
  try {
    const t = await api("/api/ticket/" + encodeURIComponent(key));
    if (!["pending", "waiting", "in_chair"].includes(t.status)) {
      localStorage.removeItem("bb_ticket");
      box.classList.add("hidden");
      myToken = null;
      return;
    }
    myToken = t.status === "waiting" ? t.token : null;
    const line = t.status === "pending" ? "Waiting for the shop to confirm"
      : t.status === "in_chair" ? "You're in the chair!"
      : t.ahead === 0 ? "You're next!" : `${t.ahead} ahead of you · approx. ${t.eta}`;
    box.innerHTML = `
      <div class="muted" style="font-size:12px;letter-spacing:2px;text-transform:uppercase">Your ticket</div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
        <div style="font:64px/1 var(--display);color:var(--brass-2)">#${t.token}</div>
        <a class="btn primary" href="${URLS.ticket(key)}">View live status</a>
      </div>
      <div style="font-weight:600">${esc(line)}</div>`;
    box.classList.remove("hidden");
    $("#joinCard").classList.add("hidden");
  } catch (e) {
    if (e.status === 404) localStorage.removeItem("bb_ticket");
  }
}

$("#joinForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  const body = Object.fromEntries(new FormData(f));
  const btn = f.querySelector("button");
  btn.disabled = true;
  btn.textContent = "Joining…";
  try {
    const r = await api("/api/join", { body });
    localStorage.setItem("bb_ticket", r.key);
    if (r.existing) toast("You're already in today's queue. Here's your ticket.");
    location.href = URLS.ticket(r.key);
  } catch (e) {
    toast(e.message, true);
    btn.disabled = false;
    btn.textContent = "Get my number";
  }
});

poll(load, 5000);
