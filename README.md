# Live Queue for barbershops

An online queue for barbershops and salons. Customers join from anywhere, the shop approves every booking, and customers get an email when their turn is near. There's no crowd at the door, no fake bookings, and nobody skips the queue.

**[▶ Try the live demo](https://amarkhanxz.github.io/barbershop-live-queue/)** (it runs in your browser with sample data; owner password `demo`)

[![Demo video](docs/img/04-owner-request.png)](https://amarkhanxz.github.io/barbershop-live-queue/video/live-queue-demo.mp4)

## Features

**Customers**
- See who's in each chair, how many are waiting and the estimated wait
- Join with name, mobile and email and get a number straight away, with no app to download
- Appear in the public queue only after the shop approves them
- A live ticket page shows position, people ahead and expected time, and has a "Leave the queue" button
- Emails when they join, when they're confirmed, and when their turn is near (2 people ahead or about 15 minutes, both adjustable)

**Owner / barbers** (one shared login)
- Set how many chairs are working today
- Approve or reject online requests, with an expected time for each
- Add walk-ins in one tap
- **Seat next** only takes the next person in line, so the queue stays fair. **Finish & seat next** does both in one tap
- **Move back one** for late arrivals, plus **No-show**, **Remove**, and **Email: come now**
- Customer list with visit history and export to Excel
- Statistics: customers per day, week and month, busiest hours and weekdays, average cut and wait time, online vs walk-in, no-shows
- Opening hours, with online joining closing before closing time and when the day is fully booked
- TV screen mode for the shop

## Run it

Needs only Python 3.9+. It uses the standard library only, with SQLite for storage.

```
python server.py
```

| Page | Address |
|---|---|
| Customer queue | http://localhost:8000 |
| Owner dashboard | http://localhost:8000/admin (default password `changeme`; change it in Settings) |
| Shop TV screen | http://localhost:8000/screen |

The first run loads 30 days of sample data so the statistics have something to show. **Settings → Delete all customers** starts fresh.

## Configure

Copy `config.example.json` to `config.json`:

- `shop`: the shop name, area and initials shown everywhere, including emails
- `smtp`: email settings. Without them, emails run in demo mode and appear in the dashboard's **Emails** tab instead of being sent. With Gmail, use an App password. For volume, use Brevo, Mailgun or Amazon SES.
- `public_url`: the site's address, used for the links in emails

## Project layout

```
server.py             backend: queue logic, API, emails, sample data
static/               customer page, ticket page, owner dashboard, TV screen
static/demo-backend.js  browser-only backend used by the GitHub Pages demo
build_pages.py        builds the browser-only demo into docs/app/
docs/                 GitHub Pages site (project page, live demo, video)
video/                demo video source (proposal.html) and renderer (render_video.py)
```

Rebuild the Pages demo after changing `static/`:

```
python build_pages.py
```

Re-render the video (needs `pip install imageio-ffmpeg` and Edge or Chrome):

```
cd video
python render_video.py ../docs/video/live-queue-demo.mp4 "imgs=img/generic"
```

## Deploying for a real shop

Host `server.py` on a small server (a VPS, Railway or Render) behind HTTPS with a domain. Then set `shop`, `smtp` and `public_url` in `config.json`, and change the password.
