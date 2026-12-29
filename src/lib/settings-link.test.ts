import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

/** Stands in for any DOM object: every property is another one, every call returns one, and it lists nothing. */
function anything(overrides: Record<PropertyKey, unknown> = {}): any {
  const known: Record<PropertyKey, unknown> = { [Symbol.iterator]: () => [][Symbol.iterator](), [Symbol.toPrimitive]: () => "", then: undefined, length: 0, ...overrides };
  return new Proxy(function () {}, {
    get: (_target, key) => (Object.hasOwn(known, key) ? known[key] : (known[key] = anything())),
    set: (_target, key, value) => { known[key] = value; return true; },
    apply: () => anything(),
  });
}

type Reply = { ok: boolean; json: () => Promise<unknown> };

/** Runs the whole page script at this address. The test answers its requests, and the first dashboard load fails. */
function load(hash: string) {
  let settingsRequests = 0;
  let deadline = new AbortController();
  let hung: (() => void) | undefined;
  let hangIcons = false;
  const waiting = new Map<string, (reply: Reply) => void>();
  const listeners: Record<string, () => void> = {};
  const timers: Array<{ callback: () => void; ms: number }> = [];
  const stored = new Map<string, string>();
  const pushed: string[] = [];
  const location = { hash, pathname: "/", search: "", hostname: "localhost" };
  const toast = anything({ textContent: "" });
  const dialogEvents: Record<string, () => void> = {};
  const dialog = anything({ open: false, showModal: () => { dialog.open = true; }, close: () => { dialog.open = false; dialogEvents.close(); }, addEventListener: (name: string, callback: () => void) => { dialogEvents[name] = callback; } });
  const button = anything({ addEventListener: (_name: string, callback: () => void) => { listeners.button = callback; } });
  const known: Record<string, unknown> = { "#toast": toast, "#settings-dialog": dialog, "#settings-button": button };
  const history = {
    pushState: (_state: unknown, _title: string, url: string) => { pushed.push(url); location.hash = url; },
    replaceState: (_state: unknown, _title: string, url: string) => { location.hash = url.includes("#") ? url.slice(url.indexOf("#")) : ""; },
    back: (): void => { throw new Error("left the page"); },
  };
  runInNewContext(app, {
    document: anything({ visibilityState: "visible", querySelectorAll: () => [], querySelector: (selector: string) => known[selector] ?? anything() }),
    window: anything({ addEventListener: (name: string, callback: () => void) => { listeners[name] = callback; } }),
    console, URL, URLSearchParams, AbortController, AbortSignal: { timeout: () => { deadline = new AbortController(); return deadline.signal; } }, location, history, navigator: {},
    localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem() {} },
    matchMedia: () => anything({ matches: false }), getComputedStyle: () => anything(),
    HTMLElement: class {}, HTMLImageElement: class {}, Element: class {}, ResizeObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: (callback: () => void, ms: number) => { timers.push({ callback, ms }); return 0; }, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: () => 0,
    fetch: (url: string, options?: { signal?: AbortSignal }) => {
      const path = String(url).split("?")[0];
      if (hangIcons && path === "/api/v1/appearance/icons") return new Promise((resolve) => { hung = () => resolve({ ok: false, json: async () => ({}) }); });
      if (!["/api/v1/dashboard", "/api/v1/providers"].includes(path)) return Promise.resolve({ ok: false, json: async () => ({}) });
      if (path === "/api/v1/providers") settingsRequests++;
      return new Promise((resolve, reject) => {
        waiting.set(path, resolve);
        options?.signal?.addEventListener("abort", () => { waiting.delete(path); reject(options.signal!.reason); });
      });
    },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const answer = async (path: string, reply: Reply) => { const resolve = waiting.get(path); assert.ok(resolve, `${path} was not requested`); waiting.delete(path); resolve(reply); await settle(); };
  return {
    location, pushed, dialog, history,
    settingsRequests: () => settingsRequests,
    shown: () => [toast.textContent, dialog.open, dialog.open ? stored.get("quota-dashboard.settings-section") : null],
    asked: () => waiting.has("/api/v1/providers"),
    failDashboard: () => answer("/api/v1/dashboard", { ok: false, json: async () => ({}) }),
    answerSettings: () => answer("/api/v1/providers", { ok: true, json: async () => ({ providers: {}, providerOrder: [], usageSources: {} }) }),
    failSettings: () => answer("/api/v1/providers", { ok: false, json: async () => { throw new SyntaxError("Unexpected token '<'"); } }),
    hangIcons: (hang: boolean) => { hangIcons = hang; },
    releaseIcons: async () => { assert.ok(hung); hung(); await settle(); },
    stallSettings: async () => { deadline.abort(); await settle(); },
    click: async () => { listeners.button(); await settle(); },
    navigate: async (next: string) => { location.hash = next; listeners.popstate(); await settle(); },
    timeOut: async () => { for (const { callback, ms } of timers.splice(0)) if (ms === 20_000) callback(); await settle(); },
    settle,
  };
}
const failed = "Dashboard request failed";

test("a page loaded at a Settings address opens that section after the first dashboard load", async () => {
  for (const section of ["appearance", "sources", "usage"]) {
    const page = load(`#settings/${section}`);
    await page.settle();
    // Settings shows data from the dashboard, so it is not even requested yet.
    assert.equal(page.asked(), false);
    assert.deepEqual(page.shown(), ["", false, null]);
    await page.failDashboard();
    await page.answerSettings();
    assert.deepEqual(page.shown(), [failed, true, section]);
    // Closing stays on the page and takes the section out of the address.
    page.dialog.close();
    assert.equal(page.location.hash, "");
    assert.deepEqual(page.pushed, []);
  }
  const plain = load("");
  await plain.settle();
  await plain.failDashboard();
  assert.equal(plain.asked(), false);
});

test("a dashboard that does not answer holds a Settings address back for 20 seconds only", async () => {
  const page = load("#settings/usage");
  await page.settle();
  await page.timeOut();
  await page.answerSettings();
  assert.deepEqual(page.shown(), ["", true, "usage"]);
});

test("Settings follows an address that changes while it loads", async () => {
  // Back while the dashboard loads, or while Settings itself loads: it stays closed.
  const early = load("#settings/usage");
  await early.settle();
  await early.navigate("");
  await early.failDashboard();
  assert.equal(early.asked(), false);
  const late = load("#settings/usage");
  await late.settle();
  await late.failDashboard();
  await late.navigate("");
  await late.answerSettings();
  assert.deepEqual(late.shown(), [failed, false, null]);
  assert.deepEqual(late.pushed, []);
  // Back also cancels a click on the button that joined the load.
  const clicked = load("");
  await clicked.settle();
  await clicked.failDashboard();
  await clicked.navigate("#settings/usage");
  await clicked.click();
  await clicked.navigate("");
  await clicked.answerSettings();
  assert.deepEqual(clicked.shown(), [failed, false, null]);
  assert.deepEqual(clicked.pushed, []);
});

test("a Settings load that fails or stalls says so once, and the button can try again", async () => {
  for (const [stalled, message] of [[false, "Settings could not be loaded"], [true, "Settings request timed out"]] as const) {
    // The button starts the load and the address joins it.
    const page = load("#settings/usage");
    await page.settle();
    await page.click();
    await page.failDashboard();
    assert.equal(page.settingsRequests(), 1);
    // A failure is reported at once, without waiting for icons or reading a proxy's HTML error page as JSON.
    page.hangIcons(true);
    await (stalled ? page.stallSettings() : page.failSettings());
    assert.deepEqual(page.shown(), [message, false, null]);
    page.hangIcons(false);
    await page.click();
    await page.answerSettings();
    assert.deepEqual(page.shown(), [message, true, "usage"]);
    assert.equal(page.settingsRequests(), 2);
  }
  // Part of the load can outlast the deadline, such as a pending icon save. It then neither holds the button nor draws.
  const page = load("");
  await page.settle();
  await page.failDashboard();
  page.hangIcons(true);
  await page.click();
  await page.answerSettings();
  await page.stallSettings();
  assert.deepEqual(page.shown(), ["Settings request timed out", false, null]);
  page.hangIcons(false);
  await page.click();
  await page.answerSettings();
  assert.deepEqual(page.shown(), ["Settings request timed out", true, "sources"]);
  await page.releaseIcons();
  assert.deepEqual(page.pushed, ["#settings/sources"]);
});

test("Back and Forward while a Settings address loads still open Settings once, from one load", async () => {
  // Another load would redraw Settings after it opened and undo edits.
  for (const [during, click] of [["dashboard", false], ["settings", false], ["dashboard", true], ["settings", true]] as const) {
    const page = load("#settings/usage");
    await page.settle();
    if (during === "settings") await page.failDashboard();
    await page.navigate("");
    await page.navigate("#settings/sources");
    // The button joins in, but does not change that Forward led here.
    if (click) await page.click();
    if (during === "dashboard") {
      assert.equal(page.asked(), click);
      await page.failDashboard();
    }
    await page.answerSettings();
    assert.deepEqual(page.shown(), [failed, true, "sources"]);
    assert.equal(page.settingsRequests(), 1);
    assert.equal(page.asked(), false);
    // Forward opened it, so closing goes back.
    let back = 0;
    page.history.back = () => { back++; };
    page.dialog.close();
    assert.equal(back, 1);
  }
});

test("the Settings button opens Settings after Back cancelled the address, and a double click loads it once", async () => {
  const page = load("#settings/usage");
  await page.settle();
  await page.failDashboard();
  await page.navigate("");
  await page.click();
  await page.click();
  await page.answerSettings();
  assert.deepEqual(page.shown(), [failed, true, "sources"]);
  assert.deepEqual(page.pushed, ["#settings/sources"]);
  assert.equal(page.settingsRequests(), 1);
});

test("the Settings button works while a Settings address waits, without a second history entry", async () => {
  const page = load("#settings/usage");
  await page.settle();
  await page.click();
  await page.answerSettings();
  assert.deepEqual(page.shown(), ["", true, "usage"]);
  assert.deepEqual(page.pushed, []);
  page.dialog.close();
  assert.equal(page.location.hash, "");
  // Closed by the time the dashboard answers: it does not open again.
  await page.failDashboard();
  assert.equal(page.asked(), false);
  assert.equal(page.dialog.open, false);
  // From a plain address the button still adds one entry.
  await page.click();
  await page.answerSettings();
  assert.deepEqual(page.pushed, ["#settings/usage"]);
});
