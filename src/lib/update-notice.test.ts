import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const source = app.slice(app.indexOf("const VERSION_CHECK_INTERVAL_MS"), app.indexOf("async function checkProviderIcons("));

function harness(pageVersion = "1.2.0") {
  const element = () => {
    const listeners = new Map<string, () => void>();
    return { hidden: true, title: "", textContent: `Build ${pageVersion}`, dataset: { version: pageVersion }, addEventListener: (name: string, listener: () => void) => { listeners.set(name, listener); }, fire: (name: string) => listeners.get(name)!() };
  };
  const elements: Record<string, ReturnType<typeof element>> = { "#app-version": element(), "#update-notice": element(), "#update-reload": element(), "#update-dismiss": element() };
  const page = { ...element(), visibilityState: "visible" };
  const timers: Array<{ run: () => void; delay: number }> = [];
  const requests: string[] = [];
  const server = { reply: async (): Promise<unknown> => ({ ok: true, json: async () => reply(pageVersion) }) };
  let reloads = 0;
  const noteReply = runInNewContext(`const USAGE_REQUEST_TIMEOUT_MS = 20_000;\n${source}\nbindUpdateNotice();\nnoteServerVersion;`, {
    $: (selector: string) => elements[selector], document: page, AbortSignal,
    location: { reload: () => { reloads += 1; } },
    setInterval: (run: () => void, delay: number) => { timers.push({ run, delay }); },
    fetch: (url: string) => { requests.push(url); return server.reply(); },
  }) as (reply: { version?: unknown; serverNow?: unknown }) => void;
  let seconds = 0;
  /** Each reply is a second newer than the one before, unless `at` says when the server sent it. */
  const reply = (version?: unknown, at = ++seconds) => ({ version, serverNow: new Date(Date.UTC(2026, 11, 23) + at * 1000).toISOString() });
  const note = (version: unknown, at?: number) => noteReply(reply(version, at));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { note, reply, elements, notice: elements["#update-notice"], page, timers, requests, server, settle, reloads: () => reloads };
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
  const { note, notice, elements } = harness();
  note("1.3.0", 10);
  elements["#update-dismiss"].fire("click");
  note("1.2.0", 5);
  assert.equal(elements["#app-version"].title, "This page: 1.2.0\nServer: 1.3.0");
  note("1.3.0", 11);
  assert.equal(notice.hidden, true);
});

test("the footer keeps the page's version, and its hover text shows the server's separately", () => {
  const { note, elements } = harness();
  note("1.3.0");
  assert.equal(elements["#app-version"].textContent, "Build 1.2.0");
  assert.equal(elements["#app-version"].title, "This page: 1.2.0\nServer: 1.3.0");
});

test("the version is checked on returning to the tab and every 15 minutes while it is visible", async () => {
  const { page, notice, timers, requests, server, settle, reply } = harness();
  server.reply = async () => ({ ok: true, json: async () => reply("1.3.0") });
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
  const { note, notice, elements, timers, server, settle, reply: body } = harness();
  const replies: Array<() => Promise<unknown>> = [
    async () => { throw new Error("Offline"); },
    async () => ({ ok: false, json: async () => body("1.4.0") }),
    async () => ({ ok: true, json: async () => { throw new SyntaxError("Not JSON"); } }),
    async () => ({ ok: true, json: async () => body() }),
    async () => ({ ok: true, json: async () => body("") }),
  ];
  for (const shown of [false, true]) {
    if (shown) note("1.3.0");
    const title = elements["#app-version"].title;
    for (const reply of replies) {
      server.reply = reply;
      timers[0].run();
      await settle();
      assert.equal(notice.hidden, !shown);
      assert.equal(elements["#app-version"].title, title);
    }
  }
});
