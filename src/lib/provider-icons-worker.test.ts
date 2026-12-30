import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const page = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const files: Record<string, string> = {
  "/": page,
  "/index.html": page,
  "/app.js": readFileSync(new URL("../public/app.js", import.meta.url), "utf8"),
  "/styles.css": readFileSync(new URL("../public/styles.css", import.meta.url), "utf8"),
};
const pathOf = (request: Request | string) => new URL(typeof request === "string" ? request : request.url, "https://dashboard.test").pathname;
const currentRelease = async (request: Request | string) => new Response(files[pathOf(request)]);

function loadWorker() {
  const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const stores = new Map<string, Map<string, Response>>();
  const listeners = new Map<string, (event: unknown) => void>();
  const key = (request: Request | string) => typeof request === "string" ? new URL(request, "https://dashboard.test").href : request.url;
  const caches = {
    async open(name: string) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name)!;
      return {
        async addAll(paths: string[]) { for (const path of paths) store.set(key(path), new Response("bundled " + path, { headers: { "content-type": "image/svg+xml" } })); },
        async put(request: Request | string, response: Response) { store.set(key(request), response); },
        async match(request: Request) { return store.get(key(request))?.clone(); },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name: string) { return stores.delete(name); },
    async match(request: Request) { for (const store of stores.values()) { const response = store.get(key(request)); if (response) return response.clone(); } },
  };
  // Tests replace this to change what the server returns.
  const server: { respond: (request: Request | string) => Promise<Response> } = { respond: currentRelease };
  // An older release's offline copy.
  stores.set("quota-dashboard-shell-v1", new Map([[key("/"), new Response("old page")]]));
  const status = { skippedWaiting: false };
  runInNewContext(source, { Request, Response, URL, TextDecoder, crypto, caches, fetch: (request: Request | string) => server.respond(request), self: {
    location: { origin: "https://dashboard.test" }, clients: { claim: async () => {} }, skipWaiting: async () => { status.skippedWaiting = true; },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
  } });
  const lifecycle = async (type: string) => { let pending!: Promise<unknown>; listeners.get(type)!({ waitUntil: (promise: Promise<unknown>) => { pending = promise; } }); await pending; };
  const request = async (path: string, method = "GET") => {
    const pending: Promise<unknown>[] = [];
    let response: Promise<Response> | undefined;
    listeners.get("fetch")!({ request: new Request(new URL(path, "https://dashboard.test"), { method }),
      waitUntil: (promise: Promise<unknown>) => pending.push(promise), respondWith: (promise: Promise<Response>) => { response = promise; },
    });
    const result = await response;
    await Promise.all(pending);
    return result;
  };
  return { stores, server, status, lifecycle, request };
}

test("service worker precaches icons, stores refreshed responses, and uses them offline across query versions", async () => {
  const { stores, server, status, lifecycle, request } = loadWorker();
  await lifecycle("install");
  assert.equal(status.skippedWaiting, true);
  // The worker reads only its own offline copy, even while an older one still exists.
  assert.equal(stores.has("quota-dashboard-shell-v1"), true);
  server.respond = async () => { throw new Error("Offline"); };
  assert.equal(await (await request("/"))!.text(), page);
  await lifecycle("activate");
  assert.equal(stores.has("quota-dashboard-shell-v1"), false);
  server.respond = async () => new Response("updated", { headers: { "content-type": "image/svg+xml" } });
  const shellName = [...stores.keys()].find((name) => name.startsWith("quota-dashboard-shell-v3-"))!;
  const shell = stores.get(shellName)!;
  assert.equal([...shell.keys()].filter((url) => url.includes("/icons/")).length, 10);
  assert.equal([...shell.keys()].filter((url) => /\/icon-(192|512)-[a-f0-9]+\.png$/.test(url)).length, 2);
  assert.equal(await (await request("/icons/openai.svg?v=first"))!.text(), "updated");
  assert.equal(stores.get("quota-dashboard-icons-v1")!.size, 1);
  assert.equal(await (await request("/icons/maker-deepseek.svg?v=first"))!.text(), "updated");
  server.respond = async () => { throw new Error("Offline"); };
  assert.equal(await (await request("/icons/openai.svg?v=second"))!.text(), "updated");
  assert.equal(await (await request("/icons/maker-deepseek.svg?v=second"))!.text(), "updated");
  assert.equal(await (await request("/icons/hermes.svg?v=second"))!.text(), "bundled /icons/hermes.svg");
  assert.equal(await (await request("/icons/gemini.svg?v=second"))!.text(), "bundled /icons/gemini.svg");
  const assets = [...page.matchAll(/(?:href|src)="(\/(?:styles\.css|app\.js)[^"]*)"/g)].map((match) => match[1]);
  assert.equal(assets.length, 2);
  for (const path of ["/", "/index.html"]) assert.equal(await (await request(path))!.text(), page);
  for (const path of assets) assert.equal(await (await request(path))!.text(), files[pathOf(path)]);
  assert.equal((await request("/app.js?v=older"))!.status, 503);
  server.respond = async () => new Response("Not an SVG", { status: 500 });
  assert.equal(await (await request("/icons/openai.svg"))!.text(), "updated");
  assert.equal(await request("/api/v1/icons/refresh", "POST"), undefined);
});

test("service worker keeps the old offline copy when the server moves to another release during the install", async () => {
  const { stores, server, status, lifecycle } = loadWorker();
  const others: [string, () => Response][] = [
    ["/", () => new Response(page.replace(/\?v=[^"]+/g, "?v=newer"))],
    ["/index.html", () => new Response(page, { status: 503 })],
    ["/app.js", () => new Response("old script")],
    // The server answers with the page when a file is missing.
    ["/styles.css", () => new Response(page)],
  ];
  for (const [path, respond] of others) {
    server.respond = async (request) => pathOf(request) === path ? respond() : currentRelease(request);
    await assert.rejects(lifecycle("install"), new RegExp(` ${path.replace(".", "\\.")}(\\?\\S+)? is from another release`));
  }
  assert.equal(status.skippedWaiting, false);
  assert.equal(await stores.get("quota-dashboard-shell-v1")!.get("https://dashboard.test/")!.clone().text(), "old page");
  for (const [name, store] of stores) if (name !== "quota-dashboard-shell-v1") assert.equal(store.has("https://dashboard.test/"), false);
  server.respond = currentRelease;
  await lifecycle("install");
  assert.equal(status.skippedWaiting, true);
});

test("service worker loads the page after the script and styles", async () => {
  const { stores, server, lifecycle } = loadWorker();
  // A rebuild that changes only the page finishes copying it while the script and styles load.
  const loaded = new Set<string>();
  server.respond = async (request) => {
    const path = pathOf(request);
    if (path !== "/" && path !== "/index.html") {
      await new Promise((resolve) => setTimeout(resolve, 5));
      loaded.add(path);
      return currentRelease(request);
    }
    return new Response(loaded.has("/app.js") && loaded.has("/styles.css") ? page : `${page}<!-- old -->`);
  };
  await lifecycle("install");
  const shell = [...stores].find(([name]) => name.startsWith("quota-dashboard-shell-v3-"))![1];
  for (const path of ["/", "/index.html"]) assert.equal(await shell.get(`https://dashboard.test${path}`)!.text(), page);
});
