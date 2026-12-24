// The worker behind offline reading. Rules, in order of importance:
//   1. A page is always asked for on the network first. Only when the network fails, or has
//      not answered in 4 seconds, is the stored copy shown, and it then carries a mark that
//      makes the page say which day it is from. When the network answers late, the page is
//      told whether that was a newer edition or the one already on the screen.
//   2. Files whose names change with their content (assets/, fonts/, art/) and the day's
//      pictures (img/) are taken from the store.
//   3. Everything else, votes and other sites included, is left alone.
// Turning it off: OFFLINE_READING in src/web/pwa.js.
const PREFIX = `nyheder:${new URL(self.registration.scope).pathname}:`;
const PAGES = `${PREFIX}pages-1`;
const FILES = `${PREFIX}files-1`;
const PICTURES = `${PREFIX}pictures-1`;
const SLOW_MS = 4000;
const MOST_PAGES = 40;
const MOST_PICTURES = 120;

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const mine = [PAGES, FILES, PICTURES];
    for (const name of await caches.keys()) if (name.startsWith(PREFIX) && !mine.includes(name)) await caches.delete(name);
    await self.clients.claim();
  })());
});

const inScope = (url) => url.href.startsWith(self.registration.scope);
const pathOf = (url) => url.href.slice(self.registration.scope.length).split(/[?#]/)[0];
const isFile = (path) => /^(?:assets|fonts|art)\//.test(path);
const isPicture = (path) => /^img\//.test(path);
const isData = (path) => /^data\/.+\.json$/.test(path);
const isPage = (path) => path === "" || path.endsWith("/") || path.endsWith(".html");

// "", "index.html" and "index.html?look=x" are one page; dag.html and tema.html are one
// (empty) page each, whatever day or theme they are asked for.
function pageKey(url) {
  const path = pathOf(url);
  return `${self.registration.scope}${path === "" || path.endsWith("/") ? `${path}index.html` : path}`;
}

async function trim(name, most) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - most)).map((key) => cache.delete(key)));
}

async function keep(key, response) {
  const headers = new Headers(response.headers);
  headers.set("x-saved-at", new Date().toISOString());
  headers.delete("content-encoding");
  headers.delete("content-length");
  const cache = await caches.open(PAGES);
  await cache.delete(key); // so the newest is last, and trim() drops the oldest
  await cache.put(key, new Response(await response.blob(), { headers }));
  await trim(PAGES, MOST_PAGES);
}

const editionOf = (html) => (/<meta name="edition" content="([^"]*)">/.exec(html) || [])[1];

async function fromStore(stored) {
  const html = await stored.clone().text();
  const mark = `<script>globalThis.__FROM_STORE__=${JSON.stringify(stored.headers.get("x-saved-at"))}</script>`;
  return new Response(html.replace("<!--STORE-->", mark), { headers: { "content-type": "text/html; charset=utf-8" } });
}

const NO_PAGE = `<!doctype html><html lang="da"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Du er offline</title><body style="font:18px/1.5 system-ui,sans-serif;margin:0;padding:22vh 24px;color:#1c1c1c;background:#fff"><h1 style="font-size:26px;margin:0 0 8px">Du er offline</h1><p style="margin:0 0 24px">Den side er ikke gemt på denne enhed. Prøv igen, når du er på nettet.</p><p><a href="./" style="color:inherit">Gå til den seneste udgave</a></p></body></html>`;

// The page that came in late and was announced a moment ago. When the reader's page reloads to
// show it, it is taken from the store at once instead of over the same slow line again.
let arrived = null;

function answerPage(event, url) {
  const key = pageKey(url);
  if (arrived?.key === key && Date.now() - arrived.at < 10_000) {
    arrived = null;
    return caches.open(PAGES).then((cache) => cache.match(key));
  }
  const network = fetch(url.href, { cache: "no-cache", credentials: "same-origin" }).then(async (response) => {
    if (response.ok) await keep(key, response.clone());
    // A browser refuses a redirected answer to a navigation, so it is handed on as a plain one.
    return response.redirected ? new Response(response.body, { status: response.status, headers: response.headers }) : response;
  });
  event.waitUntil(network.catch(() => {}));
  return (async () => {
    const stored = await (await caches.open(PAGES)).match(key);
    if (!stored) return network.catch(() => new Response(NO_PAGE, { status: 503, headers: { "content-type": "text/html; charset=utf-8" } }));
    const slow = new Promise((resolve) => setTimeout(resolve, SLOW_MS, "slow"));
    const first = await Promise.race([network.catch(() => "failed"), slow]);
    if (first instanceof Response && (first.ok || first.status === 404)) return first;
    if (first === "slow") {
      const old = editionOf(await stored.clone().text());
      event.waitUntil(network.then(async (response) => {
        if (!response.ok) return;
        const newer = editionOf(await (await (await caches.open(PAGES)).match(key)).text()) !== old;
        if (newer) arrived = { key, at: Date.now() };
        const client = await self.clients.get(event.resultingClientId);
        client?.postMessage({ type: newer ? "newer-edition" : "same-edition" });
      }).catch(() => {}));
    }
    return fromStore(stored);
  })();
}

async function answerData(request) {
  try {
    const response = await fetch(request);
    if (response.ok) await keep(request.url, response.clone());
    return response;
  } catch (error) {
    const stored = await (await caches.open(PAGES)).match(request.url);
    if (stored) return stored; // it carries x-saved-at, and the page says so
    throw error;
  }
}

async function answerFile(request, name) {
  const cache = await caches.open(name);
  const stored = await cache.match(request.url);
  if (stored) return stored;
  const response = await fetch(request);
  if (response.ok && response.status === 200) {
    await cache.put(request.url, response.clone());
    if (name === PICTURES) await trim(PICTURES, MOST_PICTURES);
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (!inScope(url)) return;
  const path = pathOf(url);
  if (request.mode === "navigate") {
    if (isPage(path)) event.respondWith(answerPage(event, url));
  } else if (isFile(path)) event.respondWith(answerFile(request, FILES));
  else if (isPicture(path)) event.respondWith(answerFile(request, PICTURES));
  else if (isData(path)) event.respondWith(answerData(request));
});

self.addEventListener("message", (event) => {
  if (event.data?.type !== "keep") return;
  event.waitUntil((async () => {
    const page = new URL(event.data.page);
    if (inScope(page) && isPage(pathOf(page)) && !(await (await caches.open(PAGES)).match(pageKey(page)))) {
      const response = await fetch(page.href).catch(() => null);
      if (response?.ok) await keep(pageKey(page), response);
    }
    for (const href of event.data.files ?? []) {
      const url = new URL(href);
      if (!inScope(url)) continue;
      const name = isFile(pathOf(url)) ? FILES : isPicture(pathOf(url)) ? PICTURES : null;
      if (name) await answerFile(new Request(url.href), name).catch(() => {});
    }
  })());
});
