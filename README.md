# UPSRTC बस ट्रैकर

Live location, ETA and today's timetable for UPSRTC buses between any two stops, in Hindi.
Type कहाँ से / कहाँ तक (Hindi city names, English UPSRTC stop names, or villages on the
Kanpur–Hardoi roads). Installable as an app (PWA) on Android and iPhone.

Live at **https://upsrtc-bus-tracker.vercel.app**

- **Site** (`docs/`) – static page (Vercel serves this folder; it also works on GitHub Pages).
- **API** (`api/`) – small Python functions on Vercel that read UPSRTC's public Margdarshi portal.

Two ways of finding buses:

- **Kanpur–Hardoi roads** (`/api/buses`): when both places are on the two Kanpur–Hardoi
  roads (via Unnao or via Bilhaur), every bus whose own GPS puts it on the road, heading
  the right way, with a reading under 20 minutes old. This also finds buses UPSRTC
  hasn't put on a trip.
- **Any other two stops** (`/api/trip`): UPSRTC's own list of buses on their way to the
  boarding stop, kept when the trip goes on to the destination, the ETA is within 6 hours
  and the bus's GPS says it can make it. Arrival at the destination = UPSRTC's ETA + the
  timetabled journey time.

Other endpoints: `/api/stops` (UPSRTC stop search), `/api/place` (OpenStreetMap place search),
`/api/road` (road distance via OpenRouteService; needs `ORS_API_KEY`).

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
