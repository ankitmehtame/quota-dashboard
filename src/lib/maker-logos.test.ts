import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMakerLogoStore, downloadMakerLogos, makerLogoUrl, parseMakerLogos, providerLogoUrl } from "./maker-logos.js";
import { MODEL_FAMILIES_REFRESH_MS, MODEL_FAMILIES_RETRY_MS } from "./model-families.js";
import { iconRevision, validateIconSvg } from "./provider-icons.js";

const svg = (path: string) => `<svg xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="${path}"/></svg>`;
const clean = (path: string) => validateIconSvg(svg(path));
// The real generic picture has an attribute the check refuses, so it must be recognized before the check.
const generic = '<svg xmlns="http://www.w3.org/2000/svg"><path shape-rendering="geometricPrecision" d="M9 9z"/></svg>';
const start = 1_800_000_000_000;
const makers = async () => ["acme", "beta", "plain"];

type Site = Record<string, string | number>;
/** models.dev with the given company logos, or HTTP errors. "provider/x" is a provider's. Everything else has the generic picture. */
function fakeSite(site: Site) {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const fetchLogo = (async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    if (site.offline) throw new Error("Offline");
    const name = url.slice("https://models.dev/logos/".length, -4);
    const answer = site[name.startsWith("labs/") ? name.slice(5) : `provider/${name}`] ?? generic;
    return typeof answer === "number" ? new Response("no", { status: answer }) : new Response(answer, { headers: { "content-type": "image/svg+xml" } });
  }) as unknown as typeof fetch;
  return { requests, fetchLogo };
}

async function harness(saved: unknown, bundled: unknown, site: Site, run: (tools: {
  store: () => ReturnType<typeof createMakerLogoStore>; requests: ReturnType<typeof fakeSite>["requests"]; clock: { now: number }; logs: string[]; changes: () => number; root: string; path: string;
}) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "quota-maker-logos-"));
  const path = join(root, "data", "maker-logos.json");
  const bundledPath = join(root, "bundled.json");
  if (bundled !== undefined) await writeFile(bundledPath, JSON.stringify(bundled));
  if (saved !== undefined) {
    await mkdir(join(root, "data"));
    await writeFile(path, typeof saved === "string" ? saved : JSON.stringify(saved));
  }
  const { requests, fetchLogo } = fakeSite(site);
  const clock = { now: start };
  const logs: string[] = [];
  let changes = 0;
  try {
    await run({ store: () => createMakerLogoStore({ path, bundledPath, fetch: fetchLogo, now: () => clock.now, log: (message) => logs.push(message), onChange: () => { changes++; } }), requests, clock, logs, changes: () => changes, root, path });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the logos that ship with the release all pass the check and cover the common companies", async () => {
  const file = JSON.parse(await readFile(fileURLToPath(new URL("../maker-logos.json", import.meta.url)), "utf8"));
  const { logos } = parseMakerLogos(file);
  assert.deepEqual(logos, file.logos);
  for (const maker of ["tencent", "deepseek", "zhipuai", "moonshotai", "xiaomi", "minimax", "nvidia", "alibaba"]) assert.ok(logos[maker], maker);
  assert.equal(Object.hasOwn(logos, "nousresearch"), false);
});

test("a company's logo comes before its provider logo, the generic picture is none, and unsafe or failed ones are named", async () => {
  const { requests, fetchLogo } = fakeSite({ acme: svg("M1 1z"), "provider/acme": svg("M5 5z"), "provider/seller": svg("M6 6z"), broken: 500, unsafe: '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>', huge: svg("M1 1z".repeat(40_000)) });
  assert.deepEqual(await downloadMakerLogos(["plain", "seller", "acme", "acme", "broken", "unsafe", "huge", "../models"], fetchLogo), { logos: { acme: clean("M1 1z"), seller: clean("M6 6z") }, failed: ["broken", "huge"], rejected: ["unsafe"] });
  // The generic picture first, then each company once. A name that is not an ID is never put in an address.
  assert.equal(requests[0].url, makerLogoUrl("no-such-company"));
  assert.deepEqual(requests.map(({ url }) => url).sort(), [...["no-such-company", "acme", "broken", "huge", "plain", "seller", "unsafe"].map(makerLogoUrl), ...["plain", "seller"].map(providerLogoUrl)].sort());
  assert.ok(requests.every(({ init }) => init.redirect === "error" && Object.keys(init.headers!).join() === "Accept"));
});

test("if no logo comes back, the check fails and is tried again after an hour", async () => {
  // Every download fails, or every company has the generic picture.
  for (const [site, count] of [[{ acme: 503, beta: 503, plain: 503 }, 4], [{}, 7]] as Array<[Site, number]>) {
    await harness({ checkedAt: 1, logos: {} }, undefined, site, async ({ store, requests, clock }) => {
      const logos = store();
      await logos.refresh(makers);
      assert.equal(requests.length, count);
      clock.now += MODEL_FAMILIES_RETRY_MS;
      await logos.refresh(makers);
      assert.equal(requests.length, 2 * count);
    });
  }
});

test("a failed download does not make an old logo count as newer than the release's", async () => {
  const old = { checkedAt: 1, logos: { acme: svg("M1 1z"), beta: svg("M3 3z") } };
  await harness(old, undefined, { acme: 500, beta: svg("M4 4z") }, async ({ store, root }) => {
    await store().refresh(makers);
    await writeFile(join(root, "bundled.json"), JSON.stringify({ checkedAt: 2, logos: { acme: svg("M2 2z"), beta: svg("M3 3z") } }));
    const logos = store();
    assert.equal((await logos.get("acme"))!.svg, clean("M2 2z"));
    assert.equal((await logos.get("beta"))!.svg, clean("M4 4z"));
  });
});

test("without the generic picture nothing counts as a logo", async () => {
  await assert.rejects(downloadMakerLogos(["acme"], fakeSite({ "no-such-company": 503, acme: svg("M1 1z") }).fetchLogo));
});

test("a check runs once a day, saves what it finds and keeps logos that failed or left", async () => {
  const site: Site = { acme: svg("M2 2z"), beta: 500 };
  await harness({ checkedAt: start - MODEL_FAMILIES_REFRESH_MS, logos: { acme: svg("M1 1z"), beta: svg("M3 3z"), plain: svg("M4 4z") } }, undefined, site, async ({ store, requests, clock, logs, changes, root, path }) => {
    const logos = store();
    const before = await logos.revisions();
    await Promise.all([logos.refresh(makers), logos.refresh(makers)]);
    assert.equal(requests.length, 5);
    assert.equal(changes(), 1);
    assert.match(logs.join(), /failed=beta rejected=$/);
    const expected = { acme: clean("M2 2z"), beta: clean("M3 3z"), plain: clean("M4 4z") };
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { checkedAt: start, logos: expected, dates: { acme: start, beta: start - MODEL_FAMILIES_REFRESH_MS, plain: start - MODEL_FAMILIES_REFRESH_MS } });
    assert.deepEqual(await readdir(join(root, "data")), ["maker-logos.json"]);
    assert.deepEqual(await logos.get("acme"), { svg: expected.acme, revision: iconRevision(expected.acme) });
    assert.equal(await logos.get("constructor"), undefined);
    const after = await logos.revisions();
    assert.notEqual(after.acme, before.acme);
    assert.equal(after.beta, before.beta);
    assert.ok(iconRevision(expected.acme).startsWith(after.acme));
    // A new process does not check again either.
    clock.now += MODEL_FAMILIES_REFRESH_MS - 1;
    await store().refresh(makers);
    assert.equal(requests.length, 5);
    clock.now += 1;
    await logos.refresh(makers);
    assert.equal(requests.length, 10);
    assert.equal(changes(), 1);
  });
});

test("offline, the saved copy is used and the check is tried again after an hour", async () => {
  await harness({ checkedAt: 1, logos: { acme: svg("M1 1z") } }, undefined, { offline: 1 }, async ({ store, requests, clock, logs }) => {
    const logos = store();
    await logos.refresh(makers);
    await logos.refresh(makers);
    assert.equal(requests.length, 1);
    assert.match(logs.join(), /refresh failed error="Offline"/);
    assert.equal((await logos.get("acme"))!.svg, clean("M1 1z"));
    clock.now += MODEL_FAMILIES_RETRY_MS;
    await logos.refresh(makers);
    assert.equal(requests.length, 2);
  });
});

test("the newer of the saved and bundled copies counts, the other fills in, and a damaged one is ignored", async () => {
  const read = async (saved: unknown, bundled: unknown) => {
    let found: Array<string | undefined> = [];
    await harness(saved, bundled, {}, async ({ store }) => { const logos = store(); found = await Promise.all(["acme", "beta"].map(async (maker) => (await logos.get(maker))?.svg)); });
    return found;
  };
  const older = { checkedAt: 1, logos: { acme: svg("M1 1z"), beta: svg("M3 3z") } };
  const newer = { checkedAt: 2, logos: { acme: svg("M2 2z"), beta: "<svg onload='x'/>" } };
  const expected = [clean("M2 2z"), clean("M3 3z")];
  assert.deepEqual(await read(older, newer), expected);
  assert.deepEqual(await read(newer, older), expected);
  assert.deepEqual(await read("{", older), [clean("M1 1z"), clean("M3 3z")]);
  assert.deepEqual(await read(undefined, undefined), [undefined, undefined]);
});

test("a saved copy with a time in the future is checked at once", async () => {
  await harness({ checkedAt: start + 1, logos: {} }, undefined, { acme: svg("M1 1z") }, async ({ store, requests }) => {
    await store().refresh(makers);
    assert.equal(requests.length, 6);
  });
});
