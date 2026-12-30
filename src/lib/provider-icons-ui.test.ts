import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const presentation = app.slice(app.indexOf("const escapeHtml ="), app.indexOf("const HOT_USAGE_POLL_INTERVAL_MS"));
const behavior = app.slice(app.indexOf("function markFailedIcon("), app.indexOf("bindRefreshTooltip(\"refresh-button\"", app.indexOf("function markFailedIcon(")));

test("opening and visibility checks use only the server and update icons from the opening snapshot", async () => {
  const listeners = new Map<string, (event?: unknown) => void>();
  const calls: string[] = [];
  const classes = new Set<string>();
  class Image {
    dataset = { icon: "openai" };
    complete = false;
    naturalWidth = 0;
    src = "/icons/openai.svg";
    getAttribute() { return this.src; }
    matches() { return true; }
    closest() { return { classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name), contains: (name: string) => classes.has(name) } }; }
  }
  const image = new Image();
  const document = { visibilityState: "visible", querySelectorAll: (selector: string) => selector === "[data-logo]" ? [] : [image], addEventListener: (name: string, listener: (event?: unknown) => void, capture?: boolean) => {
    listeners.set(name, listener);
    if (name === "error") assert.equal(capture, true);
  } };
  let resyncs = 0;
  const context = { document, HTMLImageElement: Image, escapeHtml: String, resyncServerClock: () => { resyncs += 1; }, fetch: async (url: string, init: RequestInit) => {
    assert.equal(init.method, "POST");
    calls.push(url);
    return { ok: true, json: async () => ({ icons: { openai: "a".repeat(64) } }) };
  } };
  await runInNewContext(`${presentation}\n${behavior}\ncheckProviderIcons();`, context);
  assert.equal(image.src, `/icons/openai.svg?v=${"a".repeat(64)}`);
  assert.ok(calls.every((url) => url === "/api/v1/icons/refresh"));
  listeners.get("error")!({ target: image });
  assert.ok(classes.has("icon-failed"));
  const count = calls.length;
  document.visibilityState = "hidden";
  listeners.get("visibilitychange")!();
  assert.equal(calls.length, count);
  assert.equal(resyncs, 0);
  document.visibilityState = "visible";
  listeners.get("visibilitychange")!();
  assert.equal(calls.length, count + 1);
  // Coming back into view also checks whether a sleep left the server clock estimate behind.
  assert.equal(resyncs, 1);
});

test("a company logo is loaded once, has the square until then, and is tried again after a failure", async () => {
  const places = [1, 2].map(() => {
    const classes = new Set(["icon-failed"]);
    return { dataset: { logo: "maker-moonshotai" }, style: { maskImage: "" }, classes, closest: () => ({ classList: { remove: (name: string) => classes.delete(name) } }) };
  });
  const svg = { ok: true, headers: new Headers(), text: async () => "<svg fill='#fff'/>" };
  const answers = [{ ...svg, ok: false }, { ...svg, text: async () => "<html>Sign in</html>" }, svg];
  const makerLogos = { moonshotai: "abc123" };
  const requests: string[] = [];
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const api = runInNewContext(`${presentation}\n${behavior}\n({ draw: () => sourceIcon("family:kimi"), check: checkProviderIcons })`, {
    escapeHtml: (value: string) => value.replaceAll('"', "&quot;"),
    document: { querySelectorAll: (selector: string) => selector === "[data-logo]" ? places : [], addEventListener() {} }, HTMLImageElement: class {},
    state: { dashboard: { usage: { modelFamilies: { kimi: { name: "Kimi", maker: "moonshotai" } }, makerLogos } } },
    Image: class { src = ""; async decode() { if (!this.src.startsWith("data:image/svg+xml,%3Csvg")) throw new Error("Not an image"); } },
    fetch: async (url: string) => { if (url.startsWith("/api/")) return { ok: false }; requests.push(url); return answers.shift(); },
  });
  const square = api.draw() as string;
  api.draw();
  assert.match(square, /^<span class="source-icon icon-failed"/);
  assert.doesNotMatch(square, /<img|mask-image/);
  await settle();
  // One request for both, and its failure leaves the squares.
  assert.deepEqual(requests, ["/icons/maker-moonshotai.svg?v=abc123"]);
  assert.ok(places.every((place) => place.classes.has("icon-failed")));
  // Neither does an answer that is not an image.
  await api.check();
  await settle();
  assert.equal(requests.length, 2);
  assert.ok(places.every((place) => place.classes.has("icon-failed")));
  await api.check();
  await settle();
  assert.equal(requests.length, 3);
  assert.ok(places.every((place) => place.classes.size === 0 && place.style.maskImage.startsWith('url("data:image/svg+xml,%3Csvg')));
  assert.match(api.draw(), /^<span class="source-icon" .*;mask-image:url\(&quot;data:image\/svg\+xml,%3Csvg/);
  await api.check();
  assert.equal(requests.length, 3);
  // A slow answer for an older logo does not replace the newer one.
  let finish = (_answer: typeof svg) => {};
  answers.push(new Promise<typeof svg>((resolve) => { finish = resolve; }) as unknown as typeof svg);
  makerLogos.moonshotai = "older";
  api.draw();
  makerLogos.moonshotai = "newer";
  answers.push(svg);
  api.draw();
  await settle();
  places.forEach((place) => { place.style.maskImage = "newer"; });
  finish(svg);
  await settle();
  assert.equal(requests.length, 5);
  assert.ok(places.every((place) => place.style.maskImage === "newer"));
  // The offline copy can answer with an older logo. It is shown, and asked for again until the right one comes.
  makerLogos.moonshotai = "newest";
  answers.push({ ...svg, headers: new Headers({ etag: '"older000"' }) }, { ...svg, headers: new Headers({ etag: '"newest000"' }) });
  api.draw();
  await settle();
  assert.match(api.draw(), /mask-image/);
  await settle();
  api.draw();
  await settle();
  assert.equal(requests.length, 7);
});

test("offline opening and invalid revision data leave local fallbacks available without UI errors", async () => {
  const images: unknown[] = [];
  const document = { querySelectorAll: () => images, addEventListener() {} };
  await runInNewContext(`${presentation}\n${behavior}\ncheckProviderIcons();`, { document, fetch: async () => { throw new Error("Offline"); } });
  const result = await runInNewContext(`${presentation}\n${behavior}\ncheckProviderIcons().then(() => sourceIcon('codex'));`, {
    document, fetch: async () => ({ ok: true, json: async () => ({ icons: { openai: '"><script>' } }) }),
  });
  assert.match(result, /src="\/icons\/openai.svg"/);
  assert.doesNotMatch(result, /<script>/);
});

test("Gemini sources use the sparkle while Antigravity keeps its own icon", () => {
  for (const id of ["gemini", "gemini-cli"]) {
    const html = runInNewContext(`${presentation}\nsourceIcon('${id}');`);
    assert.match(html, /data-icon="gemini" src="\/icons\/gemini.svg"/);
    const tooltip = runInNewContext(`${presentation}\nsourceIcon('${id}', 14, true);`);
    assert.match(tooltip, /data-icon="gemini"/);
  }
  assert.match(runInNewContext(`${presentation}\nsourceIcon('antigravity');`), /data-icon="antigravity"/);
});

test("day detail breakdowns use icons for known sources and squares for unknown sources", () => {
  const details = app.slice(app.indexOf("function openUsageDetails("), app.indexOf("function ", app.indexOf("function openUsageDetails(") + 10));
  const elements = new Map<string, { innerHTML: string; textContent: string; showModal: () => void; classList: { add: () => void } }>();
  const bucket = { date: "2026-10-04", costUsd: 1, totalTokens: 10, byModel: [
    { provider: "hermes", models: [{ model: "example", costUsd: 1, totalTokens: 10 }] },
    { provider: "gemini", models: [{ model: "gemini-3-pro", costUsd: 0, totalTokens: 0 }] },
    { provider: "new-tool", models: [{ model: "example", costUsd: 0, totalTokens: 0 }] },
  ] };
  runInNewContext(`${presentation}\n${details}\nopenUsageDetails(bucket, 'day');`, {
    bucket, state: { dashboard: { usage: {} } }, activeDetailsTrigger: null, activeChartTooltip: null,
    $: (selector: string) => { if (!elements.has(selector)) elements.set(selector, { innerHTML: "", textContent: "", showModal() {}, classList: { add() {} } }); return elements.get(selector); },
    document: { activeElement: null },
    selectedUsage: () => ({}), filterUsageByHosts: () => ({}), reconcileHostSelections: () => ({ selectedHostIds: new Set() }),
    activeRepresentation: () => "day", usageBuckets: () => [bucket], usageBucketLabel: () => bucket.date,
    escapeHtml: String, money: String, formatTokens: String, spend: String, modelSpend: () => "$1.00",
  });
  const html = [...elements.values()].map((element) => element.innerHTML).join("");
  assert.match(html, /data-icon="hermes"[^>]*width="14" height="14"/);
  assert.match(html, /data-icon="gemini"[^>]*width="14" height="14"/);
  assert.match(html, /class="legend-key" data-tool="new-tool" style="--tool-color:var\(--\w+\)"><\/span><span class="detail-group-label" title="New Tool">New Tool<\/span>/);
});
