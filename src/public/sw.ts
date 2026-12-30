// build-pwa.mjs fills in the placeholders. The script and style addresses must match those in index.html.
const CACHE = "quota-dashboard-shell-v3-__SHELL_REVISION__";
const ICON_CACHE = "quota-dashboard-icons-v1";
const ICON_NAMES = ["claude", "openai", "openrouter", "ollama", "hermes", "antigravity", "gemini", "opencode", "grok", "cursor"];
const PAGES = ["/", "/index.html"];
const ASSETS = ["/styles.css?v=__STYLES_REVISION__", "/app.js?v=__APP_REVISION__"];
const SHELL = ["/manifest.webmanifest", "/icon.svg", "__PWA_ICON_PATHS__", ...ICON_NAMES.map((id) => `/icons/${id}.svg`)];
const worker = self as unknown as ServiceWorkerGlobalScope;
/** Whether a script or style file has the content hash that build-pwa.mjs put at the end of its address. */
async function hasContentOf(address: string, content: ArrayBuffer): Promise<boolean> {
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", content))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return address.endsWith(`-${hash.slice(0, 16)}`);
}

/**
 * Stores the page, script and styles only if they all belong to this release. The server may be moving to another release
 * while they load, and it answers with whatever files it has. If one does not match, the install fails, and the old worker
 * and its offline copy stay until the next try.
 *
 * The pages load last. A local rebuild can change only the page and keep every address, which the checks cannot see, so
 * loading it late makes an old page less likely.
 */
async function storeRelease(cache: Cache): Promise<void> {
  const load = (paths: string[]) => Promise.all(paths.map(async (path) => {
    const response = await fetch(path);
    const content = await response.clone().arrayBuffer();
    const text = new TextDecoder().decode(content);
    const matches = ASSETS.includes(path) ? await hasContentOf(path, content) : ASSETS.every((address) => text.includes(address));
    if (!response.ok || !matches) throw new Error(`${path} is from another release`);
    return { path, response };
  }));
  const files = [...await load(ASSETS), ...await load(PAGES)];
  await Promise.all(files.map(({ path, response }) => cache.put(path, response)));
}

worker.addEventListener("install", (event: ExtendableEvent) => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await cache.addAll(SHELL);
  await storeRelease(cache);
  // Replace the old worker now. Otherwise it keeps serving the old offline copy until every tab is closed.
  await worker.skipWaiting();
})()));
worker.addEventListener("activate", (event: ExtendableEvent) => event.waitUntil((async () => {
  await Promise.all((await caches.keys()).filter((key) => key.startsWith("quota-dashboard-shell-") && key !== CACHE).map((key) => caches.delete(key)));
  await worker.clients.claim();
})()));
worker.addEventListener("fetch", (event: FetchEvent) => {
  const url = new URL(event.request.url);
  if (url.origin !== worker.location.origin || event.request.method !== "GET" || url.pathname.startsWith("/api/")) return;
  if (ICON_NAMES.some((id) => url.pathname === `/icons/${id}.svg`) || /^\/icons\/(?:selfhst-[a-z0-9]+(?:-[a-z0-9]+)*|maker-[a-z0-9][a-z0-9._-]*)\.svg$/.test(url.pathname)) {
    // One entry per icon, regardless of opening/version query, preserves the latest offline copy.
    const key = new Request(`${url.origin}${url.pathname}`);
    const network = fetch(event.request).then(async (response) => {
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/svg+xml")) throw new Error("Icon unavailable");
      const copy = response.clone();
      await caches.open(ICON_CACHE).then((cache) => cache.put(key, copy)).catch(() => {});
      return response;
    });
    event.waitUntil(network.then(() => {}, () => {}));
    event.respondWith(network.catch(async () => (await (await caches.open(ICON_CACHE)).match(key)) || (await (await caches.open(CACHE)).match(key)) || new Response("Offline", { status: 503 })));
    return;
  }
  event.respondWith(fetch(event.request).catch(async () => (await (await caches.open(CACHE)).match(event.request)) || new Response("Offline", { status: 503 })));
});
