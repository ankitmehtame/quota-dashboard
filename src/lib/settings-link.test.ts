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

/** Runs the whole page script at this address and returns what it requested and the toast it showed. */
async function load(hash: string): Promise<{ requests: string[]; toast: string }> {
  const requests: string[] = [];
  const toast = anything({ textContent: "" });
  const dialog = anything({ open: false });
  const document = anything({
    visibilityState: "visible",
    querySelectorAll: () => [],
    querySelector: (selector: string) => (selector === "#toast" ? toast : selector === "#settings-dialog" ? dialog : anything()),
  });
  const window = anything();
  runInNewContext(app, {
    document, window, console, URL, URLSearchParams, AbortController, AbortSignal,
    location: { hash, pathname: "/", search: "", hostname: "localhost" }, history: anything(), navigator: {}, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    matchMedia: () => anything({ matches: false }), getComputedStyle: () => anything(),
    HTMLElement: class {}, HTMLImageElement: class {}, Element: class {}, ResizeObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: () => 0,
    fetch: (url: string) => { requests.push(String(url)); return new Promise(() => {}); },
  });
  await new Promise((resolve) => setImmediate(resolve));
  return { requests, toast: toast.textContent };
}

test("a page loaded at a Settings address starts opening Settings", async () => {
  for (const section of ["appearance", "sources", "usage"]) {
    const { requests, toast } = await load(`#settings/${section}`);
    assert.equal(toast, "");
    assert.ok(requests.includes("/api/v1/providers"), section);
  }
  assert.ok(!(await load("")).requests.includes("/api/v1/providers"));
});
