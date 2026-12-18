#!/usr/bin/env python3
"""
Barber shop live queue (demo)

Run:   python server.py
Then open http://localhost:8000          (customers)
          http://localhost:8000/admin    (owner / barbers, default password: changeme)
          http://localhost:8000/screen   (big screen / TV in the shop)

Uses only the Python standard library (no installs needed).
"""
import csv
import hashlib
import io
import json
import os
import random
import re
import secrets
import smtplib
import socket
import sqlite3
import sys
import threading
import time
import traceback
from datetime import datetime, timedelta
from email.message import EmailMessage
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

BASE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE, "data")
DB_PATH = os.path.join(DATA_DIR, "queue.db")
STATIC = os.path.join(BASE, "static")


def load_config():
    cfg = {"port": 8000, "public_url": "", "smtp": {}}
    path = os.path.join(BASE, "config.json")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            cfg.update(json.load(f))
    return cfg


CONFIG = load_config()
PORT = int(os.environ.get("PORT", CONFIG.get("port", 8000)))
SMTP = CONFIG.get("smtp") or {}
SHOP_CFG = CONFIG.get("shop") or {}
SHOP = SHOP_CFG.get("name") or "Demo Barbers"
AREA = SHOP_CFG.get("area") or "Your town"
INITIALS = SHOP_CFG.get("initials") or "".join(w[0] for w in SHOP.split()[:2]).upper()
SMTP_ON = bool(SMTP.get("host"))

try:
    from zoneinfo import ZoneInfo

    TZ = ZoneInfo("Europe/Dublin")
except Exception:  # Windows without tzdata: fall back to the computer's clock
    TZ = None

FMT = "%Y-%m-%d %H:%M:%S"
DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
ACTIVE = ("pending", "waiting", "in_chair")


def now():
    d = datetime.now(TZ).replace(tzinfo=None) if TZ else datetime.now()
    return d.replace(microsecond=0)


def ts(d=None):
    return (d or now()).strftime(FMT)


def parse(s):
    return datetime.strptime(s, FMT) if s else None


def today():
    return now().strftime("%Y-%m-%d")


def hm12(d):
    """datetime -> '3:40 pm'"""
    return d.strftime("%I:%M %p").lstrip("0").lower()


def fmt12(hhmm):
    """'17:30' -> '5:30 pm', '10:00' -> '10 am'"""
    t = datetime.strptime(hhmm, "%H:%M")
    if t.minute == 0:
        return t.strftime("%I %p").lstrip("0").lower()
    return hm12(t)


def mins_between(a, b):
    return int(round((b - a).total_seconds() / 60))


DEFAULTS = {
    "hours": {
        "mon": ["10:00", "19:00"],
        "tue": ["10:00", "19:00"],
        "wed": ["10:00", "19:00"],
        "thu": ["10:00", "19:00"],
        "fri": ["10:00", "19:00"],
        "sat": ["09:00", "18:00"],
        "sun": ["12:00", "17:00"],
    },
    "chairs": 3,              # barbers working today
    "close_before": 45,       # online joining closes this many minutes before closing time
    "paused": False,          # owner can pause online joining
    "always_open": True,      # demo switch: ignore opening hours so the demo works any time
    "avg_default": 25,        # minutes per haircut until there is enough real data
    "notify_ahead": 2,        # email when this many (or fewer) people are ahead...
    "notify_minutes": 15,     # ...or when the estimated wait is this short
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS tickets(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  token INTEGER NOT NULL,
  pos REAL NOT NULL,
  key TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  chair INTEGER,
  expected_time TEXT,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  notified_at TEXT,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tickets_day ON tickets(day, status);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS emails(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER,
  to_addr TEXT,
  subject TEXT,
  body TEXT,
  created_at TEXT,
  status TEXT
);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, expires TEXT NOT NULL);
"""

LOCK = threading.RLock()
DB = None
LAST_BASE = CONFIG.get("public_url") or f"http://localhost:{PORT}"


class ApiError(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code
        self.msg = msg


class Resp:
    def __init__(self, body, ctype="application/json; charset=utf-8", code=200, headers=None):
        self.body = body if isinstance(body, bytes) else body.encode("utf-8")
        self.ctype = ctype
        self.code = code
        self.headers = headers or {}


# ---------------------------------------------------------------- database

def q(sql, args=()):
    return DB.execute(sql, args).fetchall()


def q1(sql, args=()):
    return DB.execute(sql, args).fetchone()


def ex(sql, args=()):
    return DB.execute(sql, args)


def get_setting(k):
    r = q1("SELECT v FROM settings WHERE k=?", (k,))
    return json.loads(r["v"]) if r else DEFAULTS.get(k)


def set_setting(k, v):
    ex("INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, json.dumps(v)))


def hash_pw(pw, salt=None):
    salt = salt or secrets.token_hex(8)
    h = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt.encode(), 120_000).hex()
    return f"{salt}${h}"


def check_pw(pw, stored):
    salt = stored.split("$", 1)[0]
    return secrets.compare_digest(hash_pw(pw, salt), stored)


def init_db():
    global DB
    os.makedirs(DATA_DIR, exist_ok=True)
    DB = sqlite3.connect(DB_PATH, check_same_thread=False)
    DB.row_factory = sqlite3.Row
    DB.executescript(SCHEMA)
    for k, v in DEFAULTS.items():
        ex("INSERT OR IGNORE INTO settings(k,v) VALUES(?,?)", (k, json.dumps(v)))
    if not get_setting("password"):
        set_setting("password", hash_pw(CONFIG.get("admin_password", "changeme")))
    DB.commit()


# ---------------------------------------------------------------- queue logic

def avg_service():
    rows = q("SELECT started_at, finished_at FROM tickets WHERE status='done' AND started_at IS NOT NULL "
             "AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 40")
    ds = [(parse(r["finished_at"]) - parse(r["started_at"])).total_seconds() / 60 for r in rows]
    ds = [d for d in ds if 3 <= d <= 120]
    if len(ds) >= 3:
        return max(5, int(round(sum(ds) / len(ds))))
    return int(get_setting("avg_default"))


def snapshot():
    d, n, avg = today(), now(), avg_service()
    chairs_n = max(1, int(get_setting("chairs")))
    in_chair = q("SELECT * FROM tickets WHERE day=? AND status='in_chair' ORDER BY chair", (d,))
    waiting = q("SELECT * FROM tickets WHERE day=? AND status='waiting' ORDER BY pos", (d,))
    pending = q("SELECT * FROM tickets WHERE day=? AND status='pending' ORDER BY pos", (d,))
    occ = {r["chair"]: r for r in in_chair}
    free0 = []
    for c in range(1, chairs_n + 1):
        r = occ.get(c)
        if r:
            end = parse(r["started_at"]) + timedelta(minutes=avg)
            free0.append(max(end, n + timedelta(minutes=2)))
        else:
            free0.append(n)
    s = dict(day=d, now=n, avg=avg, chairs_n=chairs_n, in_chair=in_chair, occ=occ,
             waiting=waiting, pending=pending, free0=free0)
    s["est"], s["next_start"] = estimate(waiting, s)
    return s


def estimate(rows, s):
    """Estimated start time for each row (in order) given the chairs' free times."""
    free = list(s["free0"])
    est = {}
    for w in rows:
        i = min(range(len(free)), key=lambda j: free[j])
        est[w["id"]] = free[i]
        free[i] = free[i] + timedelta(minutes=s["avg"])
    return est, min(free)


def today_hours(n=None):
    n = n or now()
    return get_setting("hours").get(DAYS[n.weekday()])


def queue_status(s=None):
    s = s or snapshot()
    n = s["now"]
    if get_setting("paused"):
        return False, "The online queue is paused right now. Please check back soon."
    h = today_hours(n)
    if get_setting("always_open"):
        return True, "Online queue is open"
    if not h:
        return False, "We're closed today. See you tomorrow!"
    o = datetime.combine(n.date(), datetime.strptime(h[0], "%H:%M").time())
    c = datetime.combine(n.date(), datetime.strptime(h[1], "%H:%M").time())
    last = c - timedelta(minutes=int(get_setting("close_before")))
    if n < o:
        return False, f"The online queue opens at {fmt12(h[0])} today."
    if n >= last:
        return False, "The online queue has closed for today. See you tomorrow!"
    if s["next_start"] + timedelta(minutes=s["avg"]) > c:
        return False, "We're fully booked for today. See you tomorrow!"
    return True, f"Open until {fmt12(h[1])} · online joining closes at {hm12(last)}"


def hours_list():
    hours = get_setting("hours")
    wd = now().weekday()
    out = []
    for i, k in enumerate(DAYS):
        h = hours.get(k)
        out.append({"day": DAY_NAMES[i], "key": k, "today": i == wd,
                    "text": f"{fmt12(h[0])} – {fmt12(h[1])}" if h else "Closed"})
    return out


def short_name(name):
    parts = name.split()
    if not parts:
        return ""
    first = parts[0][:1].upper() + parts[0][1:]
    return first + (f" {parts[-1][0].upper()}." if len(parts) > 1 else "")


def expire_old():
    ex("UPDATE tickets SET status='expired', closed_at=? WHERE day<? AND status IN ('pending','waiting','in_chair')",
       (ts(), today()))


def create_ticket(name, phone, email, source, status):
    d = today()
    r = q1("SELECT COALESCE(MAX(token),0) m FROM tickets WHERE day=?", (d,))
    token = r["m"] + 1
    key = secrets.token_urlsafe(9)
    t = ts()
    cur = ex("INSERT INTO tickets(day,token,pos,key,name,phone,email,source,status,created_at,approved_at) "
             "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
             (d, token, float(token), key, name, phone, email, source, status, t,
              t if status == "waiting" else None))
    return q1("SELECT * FROM tickets WHERE id=?", (cur.lastrowid,))


def get_ticket(tid, statuses=None):
    t = q1("SELECT * FROM tickets WHERE id=?", (tid,))
    if not t:
        raise ApiError(404, "Customer not found")
    if statuses and t["status"] not in statuses:
        raise ApiError(409, "That customer has already moved on. Refreshing...")
    return t


def auto_notify():
    s = snapshot()
    na, nm = int(get_setting("notify_ahead")), int(get_setting("notify_minutes"))
    for i, w in enumerate(s["waiting"]):
        if w["notified_at"] or not w["email"]:
            continue
        mins = mins_between(s["now"], s["est"][w["id"]])
        if i <= na or mins <= nm:
            ex("UPDATE tickets SET notified_at=? WHERE id=?", (ts(), w["id"]))
            send_email(w, "near", ahead=i, minutes=max(0, mins))


# ---------------------------------------------------------------- email

def ticket_link(key):
    return f"{LAST_BASE}/t/{key}"


def render_email(t, kind, **kw):
    first = t["name"].split()[0]
    link = ticket_link(t["key"])
    num = f"#{t['token']}"
    sign = f"\n\n{SHOP}, {AREA}"
    if kind == "received":
        return (f"You're in line, {num}: waiting for confirmation",
                f"Hi {first},\n\nThanks for joining the {SHOP} queue. Your number is {num}.\n\n"
                f"The shop will confirm your place shortly. You won't appear in the live queue until it's confirmed.\n\n"
                f"Track your place live: {link}" + sign)
    if kind == "confirmed":
        soon = kw.get("soon")
        exp = t["expected_time"] or "soon"
        body = (f"Hi {first},\n\nYour place in the queue is confirmed.\n\n"
                f"Your number: {num}\nExpected time: around {exp}\nPeople ahead of you: {kw.get('ahead', 0)}\n\n")
        body += ("Your turn is coming up soon, so please head to the shop now.\n\n" if soon else
                 f"No need to wait in the shop. We'll email you again when your turn is near "
                 f"({get_setting('notify_ahead')} people ahead or about {get_setting('notify_minutes')} minutes).\n\n")
        body += (f"Track your place live: {link}\n\nCan't make it? Please leave the queue from the link above "
                 f"so everyone behind you moves up.") + sign
        return (f"Confirmed: you're {num} at {SHOP}", body)
    if kind == "rejected":
        return ("Sorry, we couldn't fit you in",
                f"Hi {first},\n\nSorry, the shop wasn't able to accept your queue request ({num}) this time. "
                f"Please try again later or call into the shop." + sign)
    if kind == "near":
        ahead = kw.get("ahead", 0)
        who = "You're next!" if ahead == 0 else f"Only {ahead} {'person' if ahead == 1 else 'people'} ahead of you."
        return (f"Your turn is near, {num}: head to {SHOP} now",
                f"Hi {first},\n\nYour turn is coming up. {who}\n"
                f"Estimated wait: about {kw.get('minutes', 0)} minutes.\n\n"
                f"Please make your way to the shop now so you don't lose your place.\n\n"
                f"Live status: {link}" + sign)
    if kind == "manual":
        return (f"{SHOP}: please come to the shop now ({num})",
                f"Hi {first},\n\nThe shop is ready for you soon. Please come to {SHOP} now, "
                f"your number is {num}.\n\nLive status: {link}" + sign)
    raise ValueError(kind)


def send_email(t, kind, **kw):
    if not t["email"]:
        return
    subject, body = render_email(t, kind, **kw)
    cur = ex("INSERT INTO emails(ticket_id,to_addr,subject,body,created_at,status) VALUES(?,?,?,?,?,?)",
             (t["id"], t["email"], subject, body, ts(), "sending" if SMTP_ON else "demo"))
    if SMTP_ON:
        threading.Thread(target=_smtp_send, args=(cur.lastrowid, t["email"], subject, body), daemon=True).start()


def _smtp_send(eid, to, subject, body):
    status = "sent"
    try:
        msg = EmailMessage()
        msg["From"] = SMTP.get("from") or SMTP.get("user")
        msg["To"] = to
        msg["Subject"] = subject
        msg.set_content(body)
        port = int(SMTP.get("port", 587))
        if port == 465:
            srv = smtplib.SMTP_SSL(SMTP["host"], port, timeout=20)
        else:
            srv = smtplib.SMTP(SMTP["host"], port, timeout=20)
            srv.starttls()
        with srv:
            if SMTP.get("user"):
                srv.login(SMTP["user"], SMTP.get("password", ""))
            srv.send_message(msg)
    except Exception as e:  # keep the queue working even if email fails
        status = f"failed: {e}"[:200]
    with LOCK:
        ex("UPDATE emails SET status=? WHERE id=?", (status, eid))
        DB.commit()


# ---------------------------------------------------------------- public API

def public_queue():
    s = snapshot()
    ok, msg = queue_status(s)
    top = max([s["chairs_n"]] + list(s["occ"].keys()))
    chairs = []
    for c in range(1, top + 1):
        r = s["occ"].get(c)
        chairs.append({"chair": c, "active": c <= s["chairs_n"],
                       "token": r["token"] if r else None, "name": short_name(r["name"]) if r else None})
    waiting = [{"token": w["token"], "name": short_name(w["name"]), "eta": hm12(s["est"][w["id"]]),
                "source": w["source"]} for w in s["waiting"]]
    return {"open": ok, "message": msg, "chairs": chairs, "chairs_n": s["chairs_n"],
            "in_chair_count": len(s["in_chair"]), "waiting": waiting, "waiting_count": len(waiting),
            "wait_minutes": max(0, mins_between(s["now"], s["next_start"])), "avg": s["avg"],
            "hours": hours_list(), "now": hm12(s["now"])}


EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def clean(v, n):
    return re.sub(r"\s+", " ", str(v or "")).strip()[:n]


def norm_phone(p):
    p = clean(p, 25)
    digits = re.sub(r"[^\d]", "", p)
    return ("+" if p.startswith("+") else "") + digits


def api_join(b):
    name = clean(b.get("name"), 40)
    phone = norm_phone(b.get("phone"))
    email = clean(b.get("email"), 120).lower()
    if len(name) < 2:
        raise ApiError(400, "Please enter your name.")
    if not 7 <= len(phone.lstrip("+")) <= 15:
        raise ApiError(400, "Please enter a valid mobile number.")
    if not EMAIL_RE.match(email):
        raise ApiError(400, "Please enter a valid email so we can tell you when your turn is near.")
    ok, msg = queue_status()
    if not ok:
        raise ApiError(400, msg)
    existing = q1("SELECT * FROM tickets WHERE day=? AND status IN ('pending','waiting','in_chair') "
                  "AND (email=? OR phone=?)", (today(), email, phone))
    if existing:
        return {"key": existing["key"], "token": existing["token"], "existing": True}
    t = create_ticket(name, phone, email, "online", "pending")
    send_email(t, "received")
    return {"key": t["key"], "token": t["token"]}


def ticket_view(key):
    t = q1("SELECT * FROM tickets WHERE key=?", (key,))
    if not t:
        raise ApiError(404, "Ticket not found")
    s = snapshot()
    status = t["status"]
    if t["day"] != s["day"] and status in ACTIVE:
        status = "expired"
    out = {"token": t["token"], "name": t["name"].split()[0], "status": status, "source": t["source"],
           "expected_time": t["expected_time"], "joined": hm12(parse(t["created_at"])),
           "waiting_count": len(s["waiting"]), "pending_ahead": 0,
           "notify_ahead": get_setting("notify_ahead"), "notify_minutes": get_setting("notify_minutes")}
    if status == "waiting":
        ids = [w["id"] for w in s["waiting"]]
        idx = ids.index(t["id"])
        eta = s["est"][t["id"]]
        out.update(position=idx + 1, ahead=idx, eta=hm12(eta), wait_minutes=max(0, mins_between(s["now"], eta)))
        out["near"] = idx <= int(get_setting("notify_ahead")) or out["wait_minutes"] <= int(get_setting("notify_minutes"))
    elif status == "in_chair":
        out["chair"] = t["chair"]
    elif status == "pending":
        out["pending_ahead"] = sum(1 for p in s["pending"] if p["pos"] < t["pos"])
    return out


def ticket_cancel(key):
    t = q1("SELECT * FROM tickets WHERE key=?", (key,))
    if not t:
        raise ApiError(404, "Ticket not found")
    if t["status"] not in ("pending", "waiting"):
        raise ApiError(409, "This ticket can't be cancelled any more.")
    ex("UPDATE tickets SET status='cancelled', closed_at=? WHERE id=?", (ts(), t["id"]))
    auto_notify()
    return {"ok": True}


# ---------------------------------------------------------------- admin API

def tdict(r, **extra):
    d = {k: r[k] for k in ("id", "token", "name", "phone", "email", "source", "status", "expected_time", "key")}
    d["joined"] = hm12(parse(r["created_at"]))
    d.update(extra)
    return d


def admin_state():
    s = snapshot()
    ok, msg = queue_status(s)
    n = s["now"]
    top = max([s["chairs_n"]] + list(s["occ"].keys()))
    chairs = []
    for c in range(1, top + 1):
        r = s["occ"].get(c)
        chairs.append({"chair": c, "active": c <= s["chairs_n"],
                       "ticket": tdict(r, mins=mins_between(parse(r["started_at"]), n)) if r else None})
    waiting = []
    for i, w in enumerate(s["waiting"]):
        eta = s["est"][w["id"]]
        waiting.append(tdict(w, ahead=i, eta=hm12(eta), eta_min=max(0, mins_between(n, eta)),
                             notified=bool(w["notified_at"])))
    pending = []
    for p in s["pending"]:
        rows = sorted(list(s["waiting"]) + [p], key=lambda r: r["pos"])
        est, _ = estimate(rows, s)
        pending.append(tdict(p, suggested=est[p["id"]].strftime("%H:%M"),
                             ahead=sum(1 for r in rows if r["pos"] < p["pos"])))
    cnt = {r["status"]: r["c"] for r in q("SELECT status, COUNT(*) c FROM tickets WHERE day=? GROUP BY status", (s["day"],))}
    return {"now": hm12(n), "open": ok, "message": msg, "paused": get_setting("paused"),
            "always_open": get_setting("always_open"), "chairs_n": s["chairs_n"], "avg": s["avg"],
            "chairs": chairs, "waiting": waiting, "pending": pending,
            "next": tdict(s["waiting"][0]) if s["waiting"] else None,
            "today": {"done": cnt.get("done", 0), "no_show": cnt.get("no_show", 0),
                      "cancelled": cnt.get("cancelled", 0), "rejected": cnt.get("rejected", 0)},
            "email_mode": "smtp" if SMTP_ON else "demo"}


def parse_time_input(v):
    v = clean(v, 5)
    if not v:
        return None
    try:
        return hm12(datetime.strptime(v, "%H:%M"))
    except ValueError:
        raise ApiError(400, "Please enter a time like 15:30")


def a_approve(b):
    t = get_ticket(b.get("id"), ("pending",))
    exp = parse_time_input(b.get("expected_time"))
    ex("UPDATE tickets SET status='waiting', approved_at=?, expected_time=? WHERE id=?", (ts(), exp, t["id"]))
    s = snapshot()
    ids = [w["id"] for w in s["waiting"]]
    idx = ids.index(t["id"])
    t = get_ticket(t["id"])
    if not exp:
        ex("UPDATE tickets SET expected_time=? WHERE id=?", (hm12(s["est"][t["id"]]), t["id"]))
        t = get_ticket(t["id"])
    soon = idx <= int(get_setting("notify_ahead")) or \
        mins_between(s["now"], s["est"][t["id"]]) <= int(get_setting("notify_minutes"))
    if soon:
        ex("UPDATE tickets SET notified_at=? WHERE id=?", (ts(), t["id"]))
    send_email(t, "confirmed", ahead=idx, soon=soon)
    return {"ok": True}


def a_reject(b):
    t = get_ticket(b.get("id"), ("pending",))
    ex("UPDATE tickets SET status='rejected', closed_at=? WHERE id=?", (ts(), t["id"]))
    send_email(t, "rejected")
    return {"ok": True}


def a_walkin(b):
    name = clean(b.get("name"), 40)
    if len(name) < 2:
        raise ApiError(400, "Please enter the customer's name.")
    phone = norm_phone(b.get("phone")) if b.get("phone") else None
    email = clean(b.get("email"), 120).lower() or None
    if email and not EMAIL_RE.match(email):
        raise ApiError(400, "That email doesn't look right.")
    t = create_ticket(name, phone, email, "walkin", "waiting")
    s = snapshot()
    ex("UPDATE tickets SET expected_time=? WHERE id=?", (hm12(s["est"][t["id"]]), t["id"]))
    auto_notify()
    return {"ok": True, "token": t["token"]}


def seat_next(chair):
    s = snapshot()
    if not 1 <= chair <= s["chairs_n"]:
        raise ApiError(400, "That chair isn't active today.")
    if chair in s["occ"]:
        raise ApiError(409, "That chair is already busy.")
    if not s["waiting"]:
        raise ApiError(409, "Nobody is waiting.")
    w = s["waiting"][0]
    ex("UPDATE tickets SET status='in_chair', chair=?, started_at=? WHERE id=?", (chair, ts(), w["id"]))
    return w


def a_seat(b):
    w = seat_next(int(b.get("chair", 0)))
    auto_notify()
    return {"ok": True, "token": w["token"]}


def a_finish(b):
    chair = int(b.get("chair", 0))
    r = q1("SELECT * FROM tickets WHERE day=? AND status='in_chair' AND chair=?", (today(), chair))
    if not r:
        raise ApiError(409, "That chair is already free.")
    ex("UPDATE tickets SET status='done', finished_at=? WHERE id=?", (ts(), r["id"]))
    seated = None
    if b.get("seat_next") and chair <= max(1, int(get_setting("chairs"))):
        if q1("SELECT 1 FROM tickets WHERE day=? AND status='waiting'", (today(),)):
            seated = seat_next(chair)["token"]
    auto_notify()
    return {"ok": True, "seated": seated}


def a_unseat(b):
    t = get_ticket(b.get("id"), ("in_chair",))
    first = q1("SELECT MIN(pos) m FROM tickets WHERE day=? AND status='waiting'", (today(),))["m"]
    pos = (first - 1) if first is not None else t["pos"]
    ex("UPDATE tickets SET status='waiting', chair=NULL, started_at=NULL, pos=? WHERE id=?", (pos, t["id"]))
    return {"ok": True}


def a_noshow(b):
    t = get_ticket(b.get("id"), ("waiting",))
    ex("UPDATE tickets SET status='no_show', closed_at=? WHERE id=?", (ts(), t["id"]))
    auto_notify()
    return {"ok": True}


def a_remove(b):
    t = get_ticket(b.get("id"), ACTIVE)
    ex("UPDATE tickets SET status='cancelled', chair=NULL, closed_at=? WHERE id=?", (ts(), t["id"]))
    auto_notify()
    return {"ok": True}


def a_skip(b):
    t = get_ticket(b.get("id"), ("waiting",))
    nxt = q1("SELECT * FROM tickets WHERE day=? AND status='waiting' AND pos>? ORDER BY pos LIMIT 1",
             (t["day"], t["pos"]))
    if not nxt:
        raise ApiError(409, "They're already last in the queue.")
    ex("UPDATE tickets SET pos=? WHERE id=?", (nxt["pos"], t["id"]))
    ex("UPDATE tickets SET pos=? WHERE id=?", (t["pos"], nxt["id"]))
    auto_notify()
    return {"ok": True}


def a_notify(b):
    t = get_ticket(b.get("id"), ("waiting", "pending"))
    if not t["email"]:
        raise ApiError(400, "This customer didn't leave an email.")
    ex("UPDATE tickets SET notified_at=? WHERE id=?", (ts(), t["id"]))
    send_email(t, "manual")
    return {"ok": True}


def a_chairs(b):
    n = int(b.get("count", 0))
    if not 1 <= n <= 12:
        raise ApiError(400, "Chairs must be between 1 and 12.")
    set_setting("chairs", n)
    auto_notify()
    return {"ok": True}


def a_pause(b):
    set_setting("paused", bool(b.get("paused")))
    return {"ok": True}


def a_settings(b):
    if "hours" in b:
        hours = {}
        for k in DAYS:
            h = b["hours"].get(k)
            if h:
                try:
                    o, c = datetime.strptime(h[0], "%H:%M"), datetime.strptime(h[1], "%H:%M")
                except (ValueError, TypeError, IndexError):
                    raise ApiError(400, f"Check the hours for {DAY_NAMES[DAYS.index(k)]}.")
                if c <= o:
                    raise ApiError(400, f"Closing time must be after opening time ({DAY_NAMES[DAYS.index(k)]}).")
                hours[k] = [h[0], h[1]]
            else:
                hours[k] = None
        set_setting("hours", hours)
    for k, lo, hi in (("close_before", 0, 240), ("avg_default", 5, 120), ("notify_ahead", 0, 10),
                      ("notify_minutes", 0, 120)):
        if k in b:
            try:
                v = int(b[k])
            except (TypeError, ValueError):
                raise ApiError(400, f"Invalid value for {k}")
            if not lo <= v <= hi:
                raise ApiError(400, f"{k} must be between {lo} and {hi}")
            set_setting(k, v)
    if "always_open" in b:
        set_setting("always_open", bool(b["always_open"]))
    if b.get("new_password"):
        if not check_pw(b.get("current_password", ""), get_setting("password")):
            raise ApiError(400, "Current password is wrong.")
        if len(b["new_password"]) < 6:
            raise ApiError(400, "New password must be at least 6 characters.")
        set_setting("password", hash_pw(b["new_password"]))
    return {"ok": True}


def a_get_settings():
    return {k: get_setting(k) for k in DEFAULTS} | {"email_mode": "smtp" if SMTP_ON else "demo"}


CUSTOMER_SQL = """
SELECT COALESCE(NULLIF(email,''), NULLIF(phone,''), lower(name)) ck,
       MAX(name) name, MAX(phone) phone, MAX(email) email,
       SUM(status='done') visits, SUM(status='no_show') no_shows,
       SUM(source='online') online, SUM(source='walkin') walkin,
       MIN(day) first_visit, MAX(day) last_visit
FROM tickets WHERE status NOT IN ('rejected') {where}
GROUP BY ck ORDER BY last_visit DESC, visits DESC LIMIT 1000
"""


def customers(qs):
    term = clean((qs.get("q") or [""])[0], 60)
    if term:
        like = f"%{term}%"
        rows = q(CUSTOMER_SQL.format(where="AND (name LIKE ? OR phone LIKE ? OR email LIKE ?)"), (like, like, like))
    else:
        rows = q(CUSTOMER_SQL.format(where=""))
    return {"customers": [{k: r[k] for k in r.keys() if k != "ck"} for r in rows]}


def customers_csv():
    rows = customers({})["customers"]
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["Name", "Phone", "Email", "Visits", "No-shows", "Booked online", "Walk-ins", "First visit", "Last visit"])
    for r in rows:
        w.writerow([r["name"], r["phone"] or "", r["email"] or "", r["visits"], r["no_shows"], r["online"],
                    r["walkin"], r["first_visit"], r["last_visit"]])
    return Resp("﻿" + buf.getvalue(), "text/csv; charset=utf-8",
                headers={"Content-Disposition": f'attachment; filename="customers-{today()}.csv"'})


def stats():
    n = now()
    d0 = today()
    d7 = (n - timedelta(days=6)).strftime("%Y-%m-%d")
    d14 = (n - timedelta(days=13)).strftime("%Y-%m-%d")
    d30 = (n - timedelta(days=29)).strftime("%Y-%m-%d")

    def count(where, args):
        return q1(f"SELECT COUNT(*) c FROM tickets WHERE {where}", args)["c"]

    per_day = {r["day"]: r["c"] for r in q("SELECT day, COUNT(*) c FROM tickets WHERE status='done' AND day>=? GROUP BY day", (d14,))}
    days = []
    for i in range(13, -1, -1):
        d = n - timedelta(days=i)
        k = d.strftime("%Y-%m-%d")
        days.append({"label": d.strftime("%a %d").replace(" 0", " "), "value": per_day.get(k, 0), "today": i == 0})

    rows = q("SELECT started_at, finished_at, approved_at, created_at, source FROM tickets WHERE status='done' AND day>=?", (d30,))
    by_hour = {}
    svc, waits = [], []
    for r in rows:
        st = parse(r["started_at"])
        if st:
            by_hour[st.hour] = by_hour.get(st.hour, 0) + 1
            if r["finished_at"]:
                svc.append((parse(r["finished_at"]) - st).total_seconds() / 60)
            base = parse(r["approved_at"] or r["created_at"])
            waits.append(max(0, (st - base).total_seconds() / 60))
    hours = [{"label": fmt12(f"{h:02d}:00"), "value": by_hour.get(h, 0)} for h in range(9, 20)]

    wd = {}
    for r in q("SELECT day, COUNT(*) c FROM tickets WHERE status='done' AND day>=? AND day<? GROUP BY day", (d30, d0)):
        k = datetime.strptime(r["day"], "%Y-%m-%d").weekday()
        wd.setdefault(k, []).append(r["c"])
    weekdays = [{"label": DAY_NAMES[i][:3], "value": round(sum(wd[i]) / len(wd[i]), 1) if i in wd else 0} for i in range(7)]

    src = {r["source"]: r["c"] for r in q("SELECT source, COUNT(*) c FROM tickets WHERE status='done' AND day>=? GROUP BY source", (d30,))}
    uniq = q1("SELECT COUNT(DISTINCT COALESCE(NULLIF(email,''), NULLIF(phone,''), lower(name))) c FROM tickets "
              "WHERE status='done' AND day>=?", (d30,))["c"]
    returning = q1("SELECT COUNT(*) c FROM (SELECT COALESCE(NULLIF(email,''), NULLIF(phone,''), lower(name)) ck "
                   "FROM tickets WHERE status='done' GROUP BY ck HAVING COUNT(*)>1)")["c"]
    return {
        "today": count("status='done' AND day=?", (d0,)),
        "week": count("status='done' AND day>=?", (d7,)),
        "month": count("status='done' AND day>=?", (d30,)),
        "no_show_month": count("status='no_show' AND day>=?", (d30,)),
        "cancel_month": count("status='cancelled' AND day>=?", (d30,)),
        "avg_service": round(sum(svc) / len(svc)) if svc else None,
        "avg_wait": round(sum(waits) / len(waits)) if waits else None,
        "online": src.get("online", 0), "walkin": src.get("walkin", 0),
        "unique_month": uniq, "returning": returning,
        "days": days, "hours": hours, "weekdays": weekdays,
    }


def emails():
    rows = q("SELECT e.*, t.token, t.name FROM emails e LEFT JOIN tickets t ON t.id=e.ticket_id "
             "ORDER BY e.id DESC LIMIT 200")
    return {"mode": "smtp" if SMTP_ON else "demo",
            "emails": [{"to": r["to_addr"], "subject": r["subject"], "body": r["body"], "status": r["status"],
                        "time": parse(r["created_at"]).strftime("%d %b, ") + hm12(parse(r["created_at"])),
                        "token": r["token"], "name": r["name"]} for r in rows]}


# ---------------------------------------------------------------- sample data

FIRST = ["Liam", "Jack", "Conor", "Sean", "Darragh", "Cian", "Oisin", "Adam", "Luke", "Callum", "Aaron", "Ryan",
         "Evan", "Fionn", "Rian", "Dylan", "Noah", "James", "Daniel", "Michael", "Patrick", "Mohammed", "Ahmed",
         "Tomasz", "Jakub", "Ali", "Kyle", "Ben", "Josh", "Niall", "Eoin", "Shane", "Mark", "Dean", "Kevin",
         "Oscar", "Leo", "Harry", "Tadhg", "Ronan", "Bilal", "Mateo", "Andrei", "David"]
LAST = ["Murphy", "Kelly", "Byrne", "Ryan", "O'Brien", "Walsh", "O'Sullivan", "Doyle", "McCarthy", "Nolan",
        "Kavanagh", "Brennan", "Dunne", "Lynch", "Farrell", "Keane", "Nowak", "Khan", "Kowalski", "Daly",
        "Moran", "Quinn", "Carroll", "Healy", "Popescu", "Silva", "Hussain", "Reilly"]


def seed_demo():
    ex("DELETE FROM tickets")
    ex("DELETE FROM emails")
    rnd = random.Random(24)
    pool = []
    for _ in range(260):
        f, l = rnd.choice(FIRST), rnd.choice(LAST)
        phone = "08" + rnd.choice("35679") + "".join(rnd.choice("0123456789") for _ in range(7))
        email = f"{f}.{l}".lower().replace("'", "") + f"{rnd.randint(1, 99)}@example.com"
        pool.append((f"{f} {l}", phone, email))
    regulars = pool[:70]
    n = now()
    hours = get_setting("hours")

    def ins(day, token, name, phone, email, source, status, created, approved=None, started=None,
            finished=None, chair=None, closed=None, expected=None):
        f = lambda d: ts(d) if d else None
        ex("INSERT INTO tickets(day,token,pos,key,name,phone,email,source,status,chair,expected_time,created_at,"
           "approved_at,started_at,finished_at,closed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
           (day, token, float(token), secrets.token_urlsafe(9), name, phone, email, source, status, chair,
            expected, f(created), f(approved), f(started), f(finished), f(closed)))

    def person():
        return rnd.choice(regulars) if rnd.random() < 0.45 else rnd.choice(pool)

    for back in range(30, 0, -1):
        day = (n - timedelta(days=back)).date()
        h = hours.get(DAYS[day.weekday()])
        if not h:
            continue
        o = datetime.combine(day, datetime.strptime(h[0], "%H:%M").time())
        c = datetime.combine(day, datetime.strptime(h[1], "%H:%M").time())
        base = {4: 30, 5: 36, 6: 15}.get(day.weekday(), 21)
        total = base + rnd.randint(-5, 6)
        span = int((c - o).total_seconds() // 60) - 50
        arrivals = sorted(o + timedelta(minutes=int(rnd.triangular(0, span, span * 0.6))) for _ in range(total))
        chairs = [o, o, o]
        ds = day.strftime("%Y-%m-%d")
        for tok, a in enumerate(arrivals, 1):
            name, phone, email = person()
            source = "online" if rnd.random() < 0.62 else "walkin"
            if source == "walkin" and rnd.random() < 0.5:
                email = None
            appr = a + timedelta(minutes=rnd.randint(1, 6))
            r = rnd.random()
            if r < 0.04:
                ins(ds, tok, name, phone, email, source, "no_show", a, appr, closed=appr + timedelta(minutes=40))
            elif r < 0.07:
                ins(ds, tok, name, phone, email, source, "cancelled", a, appr, closed=appr + timedelta(minutes=15))
            else:
                i = min(range(3), key=lambda j: chairs[j])
                start = max(appr + timedelta(minutes=rnd.randint(2, 8)), chairs[i])
                end = start + timedelta(minutes=rnd.randint(16, 36))
                chairs[i] = end + timedelta(minutes=rnd.randint(1, 4))
                ins(ds, tok, name, phone, email, source, "done", a, appr, start, end, chair=i + 1)

    # today: some finished, two in the chair, people waiting, two waiting for approval
    ds = today()
    tok = 0
    t0 = n - timedelta(hours=2, minutes=30)
    for k in range(6):
        tok += 1
        name, phone, email = person()
        st = t0 + timedelta(minutes=k * 22)
        ins(ds, tok, name, phone, email, "online" if k % 3 else "walkin", "done", st - timedelta(minutes=30),
            st - timedelta(minutes=25), st, st + timedelta(minutes=rnd.randint(18, 30)), chair=k % 3 + 1)
    for chair, ago in ((1, 14), (2, 5)):
        tok += 1
        name, phone, email = person()
        st = n - timedelta(minutes=ago)
        ins(ds, tok, name, phone, email, "online", "in_chair", st - timedelta(minutes=40),
            st - timedelta(minutes=35), st, chair=chair)
    for k, src in enumerate(("online", "walkin", "online", "online")):
        tok += 1
        name, phone, email = person()
        if src == "walkin":
            email = None
        cr = n - timedelta(minutes=30 - k * 6)
        ins(ds, tok, name, phone, email, src, "waiting", cr, cr + timedelta(minutes=2))
    for k in range(2):
        tok += 1
        name, phone, email = person()
        ins(ds, tok, name, phone, email, "online", "pending", n - timedelta(minutes=4 - k * 2))
    set_setting("chairs", 3)
    s = snapshot()
    for w in s["waiting"]:
        ex("UPDATE tickets SET expected_time=? WHERE id=?", (hm12(s["est"][w["id"]]), w["id"]))
    # earlier customers already got their "turn near" email
    for i, w in enumerate(s["waiting"][:2]):
        ex("UPDATE tickets SET notified_at=? WHERE id=?", (ts(), w["id"]))


def reset_all():
    ex("DELETE FROM tickets")
    ex("DELETE FROM emails")


# ---------------------------------------------------------------- HTTP

FAILED_LOGINS = {}
PAGES = {"/": "index.html", "/admin": "admin.html", "/screen": "screen.html"}
TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".js": "application/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
         ".ico": "image/x-icon", ".json": "application/json"}


def html_escape(v):
    return v.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def brand(text):
    """Fill the shop name placeholders in a page."""
    return (text.replace("{{SHOP}}", html_escape(SHOP)).replace("{{AREA}}", html_escape(AREA))
            .replace("{{INITIALS}}", html_escape(INITIALS)))


class Handler(BaseHTTPRequestHandler):
    server_version = "BarberQueue/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def send(self, r):
        self.send_response(r.code)
        self.send_header("Content-Type", r.ctype)
        self.send_header("Content-Length", str(len(r.body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in r.headers.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(r.body)

    def do_GET(self):
        self.route("GET")

    def do_HEAD(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 100_000:
            raise ApiError(413, "Request too large")
        raw = self.rfile.read(n) if n else b""
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            raise ApiError(400, "Bad request")
        if not isinstance(data, dict):
            raise ApiError(400, "Bad request")
        return data

    def session_token(self):
        c = SimpleCookie(self.headers.get("Cookie", ""))
        m = c.get("bb_session")
        return m.value if m else None

    def authed(self):
        tok = self.session_token()
        if not tok:
            return False
        r = q1("SELECT expires FROM sessions WHERE token=?", (tok,))
        return bool(r and parse(r["expires"]) > now())

    def route(self, method):
        global LAST_BASE
        host = self.headers.get("Host")
        if host and not CONFIG.get("public_url"):
            LAST_BASE = f"http://{host}"
        u = urlparse(self.path)
        path = u.path.rstrip("/") or "/"
        try:
            if not path.startswith("/api/"):
                if method != "GET":
                    raise ApiError(405, "Method not allowed")
                return self.send(self.static(path))
            with LOCK:
                try:
                    res = self.api(method, path, parse_qs(u.query))
                    DB.commit()
                except Exception:
                    DB.rollback()
                    raise
            self.send(res if isinstance(res, Resp) else Resp(json.dumps(res)))
        except ApiError as e:
            self.send(Resp(json.dumps({"error": e.msg}), code=e.code))
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            traceback.print_exc()
            self.send(Resp(json.dumps({"error": "Something went wrong. Please try again."}), code=500))

    def static(self, path):
        if path in PAGES:
            fp = os.path.join(STATIC, PAGES[path])
        elif re.fullmatch(r"/t/[\w-]{6,40}", path):
            fp = os.path.join(STATIC, "ticket.html")
        elif path.startswith("/static/"):
            fp = os.path.realpath(os.path.join(STATIC, path[len("/static/"):]))
            if not fp.startswith(os.path.realpath(STATIC) + os.sep):
                raise ApiError(404, "Not found")
        elif path == "/favicon.ico":
            fp = os.path.join(STATIC, "favicon.svg")
        else:
            fp = None
        if not fp or not os.path.isfile(fp):
            return Resp("<h1>Not found</h1><p><a href='/'>Back to the queue</a></p>", TYPES[".html"], 404)
        with open(fp, "rb") as f:
            body = f.read()
        if fp.endswith(".html"):
            body = brand(body.decode("utf-8")).encode("utf-8")
        ctype = TYPES.get(os.path.splitext(fp)[1], "application/octet-stream")
        if fp.endswith("favicon.svg"):
            ctype = TYPES[".svg"]
        return Resp(body, ctype)

    def login(self, b):
        ip = self.client_address[0]
        tries = [t for t in FAILED_LOGINS.get(ip, []) if time.time() - t < 600]
        if len(tries) >= 10:
            raise ApiError(429, "Too many attempts. Please wait 10 minutes.")
        if not check_pw(str(b.get("password", "")), get_setting("password")):
            FAILED_LOGINS[ip] = tries + [time.time()]
            raise ApiError(401, "Wrong password.")
        FAILED_LOGINS.pop(ip, None)
        tok = secrets.token_urlsafe(32)
        ex("DELETE FROM sessions WHERE expires<?", (ts(),))
        ex("INSERT INTO sessions(token,expires) VALUES(?,?)", (tok, ts(now() + timedelta(days=30))))
        return Resp(json.dumps({"ok": True}), headers={
            "Set-Cookie": f"bb_session={tok}; Path=/; HttpOnly; SameSite=Strict; Max-Age={30 * 86400}"})

    def logout(self):
        tok = self.session_token()
        if tok:
            ex("DELETE FROM sessions WHERE token=?", (tok,))
        return Resp(json.dumps({"ok": True}), headers={"Set-Cookie": "bb_session=; Path=/; Max-Age=0; SameSite=Strict"})

    def api(self, m, p, qs):
        if m == "GET" and p == "/api/public/queue":
            return public_queue()
        if m == "POST" and p == "/api/join":
            return api_join(self.read_body())
        mt = re.fullmatch(r"/api/ticket/([\w-]{6,40})(/cancel)?", p)
        if mt:
            if m == "GET" and not mt.group(2):
                return ticket_view(mt.group(1))
            if m == "POST" and mt.group(2):
                return ticket_cancel(mt.group(1))
        if m == "POST" and p == "/api/admin/login":
            return self.login(self.read_body())
        if p.startswith("/api/admin/"):
            if not self.authed():
                raise ApiError(401, "Please log in.")
            name = p[len("/api/admin/"):]
            if m == "GET":
                getters = {"state": admin_state, "stats": stats, "emails": emails, "settings": a_get_settings,
                           "customers.csv": customers_csv}
                if name == "customers":
                    return customers(qs)
                if name in getters:
                    return getters[name]()
            if m == "POST":
                if name == "logout":
                    return self.logout()
                actions = {"approve": a_approve, "reject": a_reject, "walkin": a_walkin, "seat": a_seat,
                           "finish": a_finish, "unseat": a_unseat, "noshow": a_noshow, "remove": a_remove,
                           "skip": a_skip, "notify": a_notify, "chairs": a_chairs, "pause": a_pause,
                           "settings": a_settings}
                if name in actions:
                    return actions[name](self.read_body())
                if name == "demo-data":
                    seed_demo()
                    return {"ok": True}
                if name == "reset":
                    reset_all()
                    return {"ok": True}
        raise ApiError(404, "Not found")


def background():
    while True:
        time.sleep(30)
        try:
            with LOCK:
                expire_old()
                auto_notify()
                DB.commit()
        except Exception:
            traceback.print_exc()


def lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return None


def main():
    init_db()
    with LOCK:
        if "--demo" in sys.argv or not get_setting("seeded"):
            seed_demo()
            set_setting("seeded", True)
            print("Loaded sample data (use Settings > Delete all customers to start empty).")
        expire_old()
        DB.commit()
    threading.Thread(target=background, daemon=True).start()
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    ip = lan_ip()
    print(f"\n  {SHOP} - Live Queue is running\n")
    print(f"  Customers : http://localhost:{PORT}")
    print(f"  Owner     : http://localhost:{PORT}/admin   (default password: changeme)")
    print(f"  Shop TV   : http://localhost:{PORT}/screen")
    if ip:
        print(f"\n  On a phone (same Wi-Fi): http://{ip}:{PORT}")
    print(f"\n  Emails: {'sent via ' + SMTP['host'] if SMTP_ON else 'DEMO mode, shown in the Owner > Emails tab'}")
    print("  Press Ctrl+C to stop.\n")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("Stopped.")


if __name__ == "__main__":
    main()
