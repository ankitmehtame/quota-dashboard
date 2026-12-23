import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const source = app.slice(app.indexOf("const VERSION_CHECK_INTERVAL_MS"), app.indexOf("async function checkProviderIcons("));

function harness(pageVersion = "1.2.0", page: "current" | "v0.122.0" | "older" = "current") {
  const element = () => {
    const listeners = new Map<string, () => void>();
    return { hidden: true, title: "", textContent: `Build ${pageVersion}`, dataset: { version: pageVersion }, addEventListener: (name: string, listener: () => void) => { listeners.set(name, listener); }, fire: (name: string) => listeners.get(name)!() };
  };
  const elements: Record<string, ReturnType<typeof element>> = page === "older" ? { "#app-version": element() } : {
    "#app-version": element(), ...(page === "current" ? { "#app-version-tip": element(), "#server-version": { ...element(), textContent: "Server: not known yet" } } : {}),
    "#update-notice": element(), "#update-reload": element(), "#update-dismiss": element(),
  };
  const document = { ...element(), visibilityState: "visible" };
  const timers: Array<{ run: () => void; delay: number }> = [];
  const requests: string[] = [];
  const server = { reply: async (): Promise<unknown> => ({ ok: true, json: async () => ({ version: pageVersion }) }) };
  let reloads = 0;
  const positioned: unknown[][] = [];
  const bound: unknown[][] = [];
  const popup = { activeQuotaTooltip: null as { tooltip: unknown } | null };
  const context = Object.assign(popup, {
    bindQuotaTooltipTrigger: (...args: unknown[]) => { assert.ok(args[1], "the real one throws without a popup"); bound.push(args); }, positionQuotaTooltip: (...args: unknown[]) => { positioned.push(args); },
    $: (selector: string) => elements[selector], document, AbortSignal,
    location: { reload: () => { reloads += 1; } },
    setInterval: (run: () => void, delay: number) => { timers.push({ run, delay }); },
    fetch: (url: string) => { requests.push(url); return server.reply(); },
  });
  const ask = runInNewContext(`const USAGE_REQUEST_TIMEOUT_MS = 20_000;\n${source}\nbindUpdateNotice();\naskServerVersion;`, context) as () => (version: unknown) => void;
  const note = (version: unknown) => ask()(version);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { ask, note, popup, bound, positioned, elements, notice: elements["#update-notice"], page: document, timers, requests, server, settle, reloads: () => reloads };
}

test("the notice shows only while the server runs another version, older ones included", () => {
  for (const version of ["1.2.0", "0.1.0-dev.3+gba87213"]) {
    const { note, notice } = harness(version);
    note(version);
    assert.equal(notice.hidden, true);
  }
  const { note, notice, elements, reloads } = harness();
  for (const version of ["1.3.0", "1.1.0"]) {
    note(version);
    assert.equal(notice.hidden, false, version);
  }
  assert.equal(reloads(), 0, "the page never reloads by itself");
  elements["#update-reload"].fire("click");
  assert.equal(reloads(), 1);
  note("1.2.0");
  assert.equal(notice.hidden, true, "the server is back on the page's version");
});

test("a dismissed notice stays hidden until the server's version changes again", () => {
  const { note, notice, elements } = harness();
  note("1.3.0");
  elements["#update-dismiss"].fire("click");
  assert.equal(notice.hidden, true);
  note("1.3.0");
  assert.equal(notice.hidden, true);
  note("1.4.0");
  assert.equal(notice.hidden, false);
});

test("a late reply from the old server cannot undo a dismissal or the hover text", () => {
  const { ask, note, notice, elements } = harness();
  const late = ask();
  note("1.3.0");
  elements["#update-dismiss"].fire("click");
  late("1.2.0");
  assert.equal(elements["#server-version"].textContent, "Server: 1.3.0");
  note("1.3.0");
  assert.equal(notice.hidden, true);
  // A failed later request says nothing, so the earlier one's reply still counts.
  const earlier = ask();
  ask();
  earlier("1.4.0");
  assert.equal(notice.hidden, false);
});

test("an older page without the notice still works with this script", () => {
  const { note, timers } = harness("1.2.0", "older");
  note("1.3.0");
  assert.equal(timers.length, 0);
});

test("v0.122.0's page, which has the notice but no popup, keeps both its notice and its tooltip with this script", () => {
  const { note, notice, bound, elements } = harness("0.122.0", "v0.122.0");
  note("0.123.0");
  assert.equal(notice.hidden, false);
  assert.equal(elements["#app-version"].title, "Client: 0.122.0\nServer: 0.123.0");
  assert.equal(bound.length, 0);
});

test("the footer keeps the page's version, and its popup shows the server's separately", () => {
  const { note, elements, popup, bound, positioned } = harness();
  const [build, tip] = [elements["#app-version"], elements["#app-version-tip"]];
  assert.deepEqual(bound, [[build, tip]], "the shared popup opens it, not the browser's own tooltip");
  note("1.3.0");
  assert.equal(build.textContent, "Build 1.2.0");
  assert.equal(elements["#server-version"].textContent, "Server: 1.3.0");
  assert.equal(positioned.length, 0, "a closed popup is not moved");
  popup.activeQuotaTooltip = { tooltip: tip };
  note("1.4.0");
  assert.deepEqual(positioned, [[build, tip]], "an open popup is placed again for its new text");
});

test("the popup marks whether the page matches the server, once the server's version is known", () => {
  const { note, elements } = harness();
  const { dataset } = elements["#app-version-tip"] as unknown as { dataset: { status?: string } };
  assert.equal(dataset.status, undefined);
  note("1.2.0");
  assert.equal(dataset.status, "match");
  note("1.3.0");
  assert.equal(dataset.status, "mismatch");
  elements["#update-dismiss"].fire("click");
  assert.equal(dataset.status, "mismatch", "dismissing the notice does not make the versions match");
  note("1.2.0");
  assert.equal(dataset.status, "match");
  // The page's icons and the styles that show them use the same names.
  const [html, styles] = ["index.html", "styles.css"].map((file) => readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8"));
  for (const status of ["match", "mismatch"]) {
    assert.match(html, new RegExp(`<strong>Client:[^\n]*<svg class="version-${status}"[^\n]*</strong>`));
    assert.ok(styles.includes(`.app-version-tip[data-status="${status}"] .version-${status} {`));
  }
});

test("the version is checked on returning to the tab and every 15 minutes while it is visible", async () => {
  const { page, notice, timers, requests, server, settle } = harness();
  server.reply = async () => ({ ok: true, json: async () => ({ version: "1.3.0" }) });
  assert.deepEqual(timers.map(({ delay }) => delay), [15 * 60_000]);
  page.visibilityState = "hidden";
  page.fire("visibilitychange");
  timers[0].run();
  assert.deepEqual(requests, []);
  page.visibilityState = "visible";
  page.fire("visibilitychange");
  await settle();
  assert.equal(notice.hidden, false);
  timers[0].run();
  assert.deepEqual(requests, ["/api/v1/time", "/api/v1/time"]);
});

test("a failed reply or one without a version changes nothing", async () => {
  const { note, notice, elements, timers, server, settle } = harness();
  const replies: Array<() => Promise<unknown>> = [
    async () => { throw new Error("Offline"); },
    async () => ({ ok: false, json: async () => ({ version: "1.4.0" }) }),
    async () => ({ ok: true, json: async () => { throw new SyntaxError("Not JSON"); } }),
    async () => ({ ok: true, json: async () => ({}) }),
    async () => ({ ok: true, json: async () => ({ version: "" }) }),
  ];
  for (const shown of [false, true]) {
    if (shown) note("1.3.0");
    const shownServer = elements["#server-version"].textContent;
    for (const reply of replies) {
      server.reply = reply;
      timers[0].run();
      await settle();
      assert.equal(notice.hidden, !shown);
      assert.equal(elements["#server-version"].textContent, shownServer);
    }
  }
});
