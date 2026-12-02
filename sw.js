/* Market Manager — service worker.
   - The pages (index, beta, guide): always the newest from the site (checked with it each time, never the browser's
     10-minute copy) when there is network; if the network is slow
     (over 4 s) or absent, the copy kept from the last visit opens instead → the site works without network.
   - Game pictures (wiki, wsrv.nl): kept after the first load, then served at once. Your own images/ pack: newest
     first (a new pack never mixes with old sheets), the kept copy when there is no network.
     Only real, readable pictures are kept (never an error page, never an "opaque" answer that would blank the post).
   - Fonts and the text-reading library (Tesseract): kept once, their addresses never change.
   - The wiki's search API is never touched: the site has its own memory for it.
   Change VERSION only to throw every kept file away (e.g. after a big move of files). */
const VERSION = "1";
const SHELL = "mm-shell-v" + VERSION, PICS = "mm-pics-v" + VERSION, LIBS = "mm-libs-v" + VERSION;
const KEEP = [SHELL, PICS, LIBS];
const CORE = ["./", "guide.html", "manifest.json", "icon-192.png", "apple-touch-icon.png", "favicon-32.png"];
const PICS_MAX = 900;          // ~ every item of the game, a few times over (variants, proxies)
const NET_WAIT = 4000;         // ms before the kept page opens instead of waiting for a slow network

self.addEventListener("install", e => {
  e.waitUntil((async () => {
    const c = await caches.open(SHELL);
    // one by one: a missing file must not stop the others
    await Promise.all(CORE.map(u => c.add(new Request(u, { cache: "reload" })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("mm-") && !KEEP.includes(k)) await caches.delete(k);
    // (no navigation preload: its answer could come from the browser's own cache — up to 10 min old on GitHub Pages)
    if (self.registration.navigationPreload) { try { await self.registration.navigationPreload.disable(); } catch (err) {} }
    await self.clients.claim();
  })());
});

self.addEventListener("message", e => { if (e.data === "skipWaiting") self.skipWaiting(); });

const LIB_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com", "cdn.jsdelivr.net"];

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  let url; try { url = new URL(req.url); } catch (err) { return; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return;
  const same = url.origin === self.location.origin;

  if (same) {
    const p = url.pathname;
    if (p.endsWith("/sw.js")) return;                                           // the browser updates it itself
    if (url.searchParams.has("mmv")) return;                                    // the page checking the site's version: straight to the network
    if (req.mode === "navigate" || p.endsWith("/") || p.endsWith(".html")) return e.respondWith(page(e));
    // your own pictures pack (images/): newest first — a new pack must never mix with old sheets; kept for offline
    if (/\/images\/[^/]+\.png$/.test(p)) return e.respondWith(netFirst(req, PICS, 2500));
    if (/\/(icon-\d+|maskable-\d+|apple-touch-icon|favicon-\d+)(-beta)?\.png$/.test(p)) return e.respondWith(keepFirst(req, SHELL, okPic));   // the app icons
    return e.respondWith(netFirst(req, SHELL, NET_WAIT));                       // manifests, images/*.json, other files
  }
  if (LIB_HOSTS.includes(url.hostname)) return e.respondWith(keepFirst(req, LIBS, okLib));
  if (req.destination === "image") return e.respondWith(keepFirst(req, PICS, okPic));
  // everything else (the wiki API…) goes straight to the network, untouched
});

/* a picture is kept only if it is a real, readable picture */
function okPic(r) {
  if (!r || !r.ok || r.status !== 200) return false;
  if (r.type !== "basic" && r.type !== "cors") return false;                  // opaque → would blank the canvas
  const t = r.headers.get("content-type") || "";
  return t.startsWith("image/");
}
function okLib(r) { return !!r && (r.type === "opaque" || (r.ok && r.status === 200)); }

let puts = 0;
async function keepFirst(req, name, ok) {
  const c = await caches.open(name);
  const hit = await c.match(req, { ignoreVary: true });
  if (hit) return hit;
  const r = await fetch(req);
  if (ok(r)) {
    try { await c.put(req, r.clone()); } catch (err) {}                         // storage full: still answer
    if (name === PICS && ++puts % 30 === 0) trim(c, PICS_MAX);
  }
  return r;
}
async function trim(c, max) {
  try { const k = await c.keys(); for (let i = 0; i < k.length - max; i++) await c.delete(k[i]); } catch (err) {}
}

/* network first; after `wait` ms the kept copy answers, the network one still refreshes the copy */
async function netFirst(req, name, wait) {
  const c = await caches.open(name);
  const net = fetch(req).then(async r => { if (r && r.ok && r.type === "basic") { try { await c.put(req, r.clone()); } catch (err) {} } return r; });
  const hit = c.match(req, { ignoreSearch: true });
  try {
    return await Promise.race([net, new Promise((_, no) => setTimeout(() => no("slow"), wait))]);
  } catch (err) {
    const h = await hit; if (h) return h;
    return net;                                                                  // nothing kept: wait for the network
  }
}

/* the pages: same idea, plus — if the kept copy had to open and the network then brings a different version —
   the open page is told, and offers "New version — tap to reload" */
async function page(e) {
  const req = e.request, c = await caches.open(SHELL);
  const key = req.url.split("#")[0];
  const kept = async () => (await c.match(key, { ignoreSearch: true })) ||
    (req.mode === "navigate" ? (await c.match("./")) || (await c.match("index.html")) : null);
  let served = null, changed = false, told = false;
  const tell = () => { if (served === "kept" && changed && !told) { told = true; notify({ type: "mm-new-version" }); } };
  const net = (async () => {
    // always asked to the site ("no-cache": a quick "still the same?" — a 304 when nothing changed), never the browser's
    // own copy: GitHub Pages lets browsers keep a page 10 min, so a new version uploaded then opened showed the old one
    const r = req.mode === "navigate" ? await fetch(new Request(req.url, { cache: "no-cache", credentials: "same-origin", redirect: "manual" }))
      : await fetch(req, { cache: "no-cache" });
    if (r && r.ok && r.type === "basic") {
      const old = await c.match(key, { ignoreSearch: true });
      const a = old && (old.headers.get("etag") || old.headers.get("last-modified")), b = r.headers.get("etag") || r.headers.get("last-modified");
      changed = !!(a && b && a !== b);
      try { await c.put(key, r.clone()); } catch (err) {}
      tell();
    }
    return r;
  })();
  e.waitUntil(net.catch(() => {}));
  try {
    const r = await Promise.race([net, new Promise((_, no) => setTimeout(() => no("slow"), NET_WAIT))]);
    served = "net"; return r;
  } catch (err) {
    const h = await kept(); if (h) { served = "kept"; tell(); return h; }
    served = "net"; return net;
  }
}
async function notify(msg) { for (const cl of await self.clients.matchAll({ type: "window" })) cl.postMessage(msg); }
