# कानपुर ⇄ हरदोई बस

Live location and today's timetable for UPSRTC buses between Kanpur and Hardoi, in Hindi.
Installable as an app (PWA) on Android and iPhone.

Live at **https://kanpur-hardoi-bus.vercel.app**

- **Site** (`docs/`) – static page (Vercel serves this folder; it also works on GitHub Pages).
- **API** (`api/`) – a small Python function on Vercel that reads UPSRTC's public
  Margdarshi portal and returns only the buses on the Kanpur–Hardoi roads.

A bus is shown only when its own GPS puts it on one of the two Kanpur–Hardoi roads
(via Unnao or via Bilhaur), the reading is under 20 minutes old, and it is heading the
right way. UPSRTC's timetable bus numbers are often out of date, so they are not trusted alone.

> The Margdarshi endpoints are not an official API and may change or stop working.

## Run locally

```bash
python3 server.py
```

Open http://localhost:8765. No packages to install.

## Deploy

- Vercel (site + API): `npx vercel deploy --prod` from the repo root, or connect the repo in
  Vercel so each push to `main` deploys. `vercel.json` sets the Mumbai region (`bom1`) and serves `docs/`.
- GitHub Pages (optional copy of the site): Settings → Pages → branch `main`, folder `/docs`.
  It calls the Vercel API (see `docs/config.js`).
