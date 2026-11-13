# कानपुर ⇄ हरदोई बस

Live location and today's timetable for UPSRTC buses between Kanpur and Hardoi, in Hindi.
Installable as an app (PWA) on Android and iPhone.

- **Site** (`docs/`) – static page, hosted on GitHub Pages.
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

- GitHub Pages: Settings → Pages → branch `main`, folder `/docs`.
- API: `npx vercel deploy --prod` from the repo root (region `bom1`, see `vercel.json`),
  then put the Vercel URL in `docs/config.js`.
