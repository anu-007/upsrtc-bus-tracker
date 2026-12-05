// Where the bus data API lives.
// On Vercel (and locally with server.py) the API is on the same address as the page.
// Copies of the site hosted elsewhere (e.g. GitHub Pages) call the Vercel API.
const SAME_ORIGIN = ["localhost", "127.0.0.1"].includes(location.hostname) || location.hostname.endsWith(".vercel.app");
window.API_BASE = SAME_ORIGIN ? "" : "https://upsrtc-bus-tracker.vercel.app";
