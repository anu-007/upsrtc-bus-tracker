// Where the bus data API lives. Locally, server.py serves it on the same address.
// Online, the site is on GitHub Pages and the API runs on Vercel.
window.API_BASE = ["localhost", "127.0.0.1"].includes(location.hostname)
  ? ""
  : "https://kanpur-hardoi-bus.vercel.app";
