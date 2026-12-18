const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* In the GitHub Pages demo (window.BB_DEMO) there is no server: demo-backend.js answers the API in the browser. */
const DEMO = !!window.BB_DEMO;
const URLS = DEMO
  ? { home: "index.html", admin: "admin.html", screen: "screen.html", ticket: (k) => "ticket.html?k=" + encodeURIComponent(k) }
  : { home: "/", admin: "/admin", screen: "/screen", ticket: (k) => "/t/" + encodeURIComponent(k) };

async function api(path, opts = {}) {
  const isPost = opts.body !== undefined;
  if (DEMO) return window.demoApi(path, isPost ? opts.body : undefined);
  const res = await fetch(path, {
    method: isPost ? "POST" : "GET",
    headers: isPost ? { "Content-Type": "application/json" } : {},
    body: isPost ? JSON.stringify(opts.body) : undefined,
    credentials: "same-origin",
  });
  let data = {};
  try { data = await res.json(); } catch (_) {}
  if (!res.ok) {
    const e = new Error(data.error || "Something went wrong");
    e.status = res.status;
    throw e;
  }
  return data;
}

let toastTimer;
function toast(msg, err = false) {
  let t = $("#toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "toast";
    t.className = "toast";
    t.setAttribute("role", "status");
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.toggle("err", err);
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 3200);
}

function fmtMin(m) {
  if (m <= 0) return "Now";
  if (m < 60) return m + " min";
  return Math.floor(m / 60) + "h " + (m % 60) + "m";
}

/* poll a loader while the tab is visible */
function poll(fn, ms) {
  fn();
  let id = setInterval(fn, ms);
  document.addEventListener("visibilitychange", () => {
    clearInterval(id);
    if (!document.hidden) { fn(); id = setInterval(fn, ms); }
  });
}
