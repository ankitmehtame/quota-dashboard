import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelFamilyStore, MODEL_CATALOG_URL, MODEL_FAMILIES_REFRESH_MS, MODEL_FAMILIES_RETRY_MS, mergeModelCatalogs, parseModelCatalog, parseSnapshot } from "./model-families.js";

const word = (index: number) => `fam${String.fromCharCode(97 + Math.floor(index / 26), 97 + index % 26)}`;
/** A catalog large enough to be accepted: 30 made-up families of five models each, plus the given models. */
function catalog(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`maker/${word(index % 30)}-${index}`, { name: `Model ${index}`, family: word(index % 30) }])),
    ...extra,
  };
}
const families = (names: string[]) => Object.fromEntries([...Array.from({ length: 25 }, (_, index) => word(index)), ...names].map((name) => [name, { name, maker: "maker" }]));

test("families take the first word of the catalog's families, the models' spelling and their most common maker", () => {
  const { families: parsed } = parseModelCatalog(catalog({
    "openai/gpt-6.2-sol": { name: "GPT-6.2 Sol", family: "gpt-sol" },
    "openai/gpt-6-luna": { name: "GPT-6 Luna", family: "gpt-luna" },
    "copycat/gpt-clone": { name: "Gpt clone", family: "gpt" },
    "deepseek/deepseek-v4": { name: "DeepSeek V4", family: "deepseek" },
    "openai/o3": { name: "o3", family: "o" },
    "nameless/plain": { family: "plain" },
    "router/auto": { name: "Auto", family: "auto" },
    "x/other": { name: "Other", family: "other" },
    "no-maker": { name: "Lost", family: "lost" },
    "bad/family": { name: "Bad", family: 5 },
    "__proto__/x": { name: "Proto", family: "proto" },
  }));
  assert.deepEqual(parsed.gpt, { name: "GPT", maker: "openai" });
  assert.deepEqual(parsed.deepseek, { name: "DeepSeek", maker: "deepseek" });
  assert.deepEqual(parsed.o, { name: "o-series", maker: "openai" });
  assert.deepEqual(parsed.plain, { name: "Plain", maker: "nameless" });
  for (const missing of ["auto", "other", "lost", "bad", "proto"]) assert.equal(Object.hasOwn(parsed, missing), false, missing);
});

test("a document that is not the whole catalog is refused", () => {
  for (const bad of [null, [], "text", {}, { error: "busy" }, Object.fromEntries(Object.entries(catalog()).slice(0, 50))]) assert.throws(() => parseModelCatalog(bad));
});

test("the copy that ships with the release is valid and knows the common families", async () => {
  const bundled = parseSnapshot(JSON.parse(await readFile(fileURLToPath(new URL("../model-families.json", import.meta.url)), "utf8")));
  assert.deepEqual(["claude", "gpt", "gemini", "gemma", "grok"].map((name) => bundled.families[name].maker), ["anthropic", "openai", "google", "google", "xai"]);
  assert.deepEqual(["gpt", "glm", "mimo", "deepseek", "minimax"].map((name) => bundled.families[name].name), ["GPT", "GLM", "MiMo", "DeepSeek", "MiniMax"]);
});

type Reply = () => Response | Promise<Response>;
async function harness(saved: unknown, bundled: unknown, run: (tools: {
  store: () => ReturnType<typeof createModelFamilyStore>; path: string; replies: Reply[]; requests: Array<{ url: string; headers: Record<string, string>; redirect?: string }>;
  clock: { now: number }; logs: string[]; changes: () => number; readSaved: () => Promise<any>; files: () => Promise<string[]>;
}) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "quota-model-families-"));
  const path = join(root, "model-families.json");
  const bundledPath = join(root, "bundled.json");
  if (saved !== undefined) await writeFile(path, typeof saved === "string" ? saved : JSON.stringify(saved));
  if (bundled !== undefined) await writeFile(bundledPath, JSON.stringify(bundled));
  const replies: Reply[] = [];
  const requests: Array<{ url: string; headers: Record<string, string>; redirect?: string }> = [];
  const clock = { now: 1_800_000_000_000 };
  const logs: string[] = [];
  let changes = 0;
  try {
    await run({
      store: () => createModelFamilyStore({ path, bundledPath, now: () => clock.now, log: (message) => logs.push(message), onChange: () => { changes++; },
        fetch: (async (url: string, init: RequestInit) => {
          requests.push({ url, headers: init.headers as Record<string, string>, redirect: init.redirect });
          const reply = replies.shift();
          if (!reply) throw new Error("Offline");
          return reply();
        }) as unknown as typeof fetch }),
      path, replies, requests, clock, logs, changes: () => changes,
      readSaved: async () => JSON.parse(await readFile(path, "utf8")), files: () => readdir(root),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const ok = (document: unknown, etag = '"v2"'): Reply => () => new Response(JSON.stringify(document), { headers: { etag } });
const start = 1_800_000_000_000;

test("the saved copy is used however old it is, without a request, and Composer always belongs to xAI", async () => {
  await harness({ format: 3, checkedAt: start - 400 * MODEL_FAMILIES_REFRESH_MS, etag: '"v1"', families: families(["saved"]) }, { format: 3, checkedAt: 1, families: families(["bundled"]) }, async ({ store, requests }) => {
    const result = await store().families();
    // Families only the bundled copy has are there too: this copy never saw them.
    assert.ok(result.saved && result.bundled);
    assert.deepEqual(result.composer, { name: "Composer", maker: "xai" });
    assert.equal(requests.length, 0);
  });
});

test("the bundled copy is used when the saved one is missing or damaged, or is older", async () => {
  const bundled = { format: 3, checkedAt: start - 1000, families: families(["bundled"]) };
  for (const saved of [undefined, "{\"format\":3,\"fam", { format: 3, checkedAt: start, families: { gpt: { name: "GPT", maker: "openai" } } }]) {
    await harness(saved, bundled, async ({ store }) => { assert.ok((await store().families()).bundled); });
  }
  await harness({ format: 3, checkedAt: start - 5000, etag: '"v1"', families: families(["saved"]) }, bundled, async ({ store, replies, requests, clock }) => {
    const current = store();
    const result = await current.families();
    // A family only the saved copy has stays.
    assert.ok(result.bundled && result.saved);
    clock.now += MODEL_FAMILIES_REFRESH_MS;
    replies.push(ok(catalog()));
    await current.refresh();
    assert.equal(requests[0].headers["If-None-Match"], undefined);
  });
});

test("without any copy there are only the fixed families", async () => {
  await harness(undefined, undefined, async ({ store }) => { assert.deepEqual(Object.keys(await store().families()), ["composer"]); });
});

test("a check runs once a day, sends the ETag and nothing else, and an unchanged catalog keeps the copy", async () => {
  await harness({ format: 3, checkedAt: start - MODEL_FAMILIES_REFRESH_MS + 1, etag: '"v1"', families: families(["saved"]) }, undefined, async ({ store, replies, requests, clock, changes, readSaved, files }) => {
    const current = store();
    await current.refresh();
    assert.equal(requests.length, 0);
    clock.now++;
    replies.push(() => new Response(null, { status: 304 }));
    await Promise.all([current.refresh(), current.refresh()]);
    assert.deepEqual(requests, [{ url: MODEL_CATALOG_URL, headers: { Accept: "application/json", "If-None-Match": '"v1"' }, redirect: "error" }]);
    assert.equal((await readSaved()).checkedAt, clock.now);
    assert.equal((await readSaved()).etag, '"v1"');
    assert.equal(changes(), 0);
    // A restart does not repeat the check.
    await store().refresh();
    assert.equal(requests.length, 1);
    assert.deepEqual(await files(), ["model-families.json"]);
  });
});

test("a changed catalog replaces the copy but keeps families that left it", async () => {
  await harness({ format: 3, checkedAt: 0, etag: '"v1"', families: { ...families(["gone"]), gpt: { name: "Gpt", maker: "old" } } }, undefined, async ({ store, replies, changes, readSaved }) => {
    const current = store();
    replies.push(ok(catalog({ "openai/gpt-7": { name: "GPT-7", family: "gpt" } })));
    await current.refresh();
    const result = await current.families();
    assert.ok(result.gone);
    assert.deepEqual(result.gpt, { name: "GPT", maker: "openai" });
    assert.equal(changes(), 1);
    const saved = await readSaved();
    assert.equal(saved.etag, '"v2"');
    assert.ok(saved.families.gone && saved.families.gpt);
    // The fixed families are the code's, not the catalog's.
    assert.equal(saved.families.composer, undefined);
  });
});

test("a failed or broken download leaves the saved copy alone and is tried again after an hour", async () => {
  const saved = { format: 3, checkedAt: 0, etag: '"v1"', families: families(["saved"]) };
  const failures: Reply[] = [
    () => { throw new Error("Offline"); },
    () => new Response("busy", { status: 503 }),
    () => new Response("<html>Sign in</html>"),
    () => new Response(JSON.stringify(catalog()).slice(0, -20)),
    ok({}),
    () => new Response(new Uint8Array(9 * 1024 * 1024)),
  ];
  for (const failure of failures) {
    await harness(saved, undefined, async ({ store, replies, requests, clock, logs, readSaved }) => {
      const current = store();
      replies.push(failure, ok(catalog({ "new/new-1": { name: "New 1", family: "new" } })));
      assert.equal(await current.refresh(), false);
      assert.deepEqual(await readSaved(), saved);
      assert.ok((await current.families()).saved);
      assert.match(logs[0], /^\[models\] family refresh failed/);
      clock.now += MODEL_FAMILIES_RETRY_MS - 1;
      await current.refresh();
      assert.equal(requests.length, 1);
      clock.now++;
      // True once the families are current. The server downloads logos only then.
      assert.equal(await current.refresh(), true);
      assert.equal(await current.refresh(), true);
      assert.equal(requests.length, 2);
      assert.ok((await current.families()).new);
    });
  }
});

test("a copy with a time in the future or another format is still used, and checked at once", async () => {
  for (const [saved, etag] of [[{ format: 3, checkedAt: start * 2, etag: '"v1"', families: families(["saved"]) }, '"v1"'], [{ format: 0, checkedAt: start, etag: '"v1"', families: families(["saved"]) }, undefined]] as const) {
    await harness(saved, undefined, async ({ store, replies, requests }) => {
      const current = store();
      assert.ok((await current.families()).saved);
      replies.push(ok(catalog()));
      await current.refresh();
      assert.equal(requests.length, 1);
      assert.equal(requests[0].headers["If-None-Match"], etag);
    });
  }
});

test("listed models keep the catalog's family, whatever their names say", async () => {
  const listed = catalog({
    "meta/llama-4": { name: "Llama 4", family: "llama" },
    "nvidia/Llama-3.1-Nemotron-70b": { name: "Llama Nemotron", family: "nemotron" },
    "one/shared": { name: "Shared", family: "llama" }, "two/shared": { name: "Shared", family: "nemotron" }, "three/shared": { name: "Shared", family: "llama" },
  });
  await harness(undefined, undefined, async ({ store, replies }) => {
    const current = store();
    replies.push(ok(listed));
    await current.refresh();
    const names = ["nvidia/llama-3.1-nemotron-70b:free", "llama-3.1-nemotron-70b", "llama-4", "shared", "one/shared", "openrouter/two/shared:free", "constructor", "llama-4"];
    const expected = { "nvidia/llama-3.1-nemotron-70b:free": "nemotron", "llama-3.1-nemotron-70b": "nemotron", "llama-4": "llama", "one/shared": "llama", "openrouter/two/shared:free": "nemotron" };
    assert.deepEqual(await current.familyByModel(names), expected);
    // After a restart too.
    assert.deepEqual(await store().familyByModel(names), expected);
  });
});

test("merging catalogs keeps what left and prefers what is newer", () => {
  const gone = { name: "Gone", maker: "a" };
  assert.deepEqual(
    mergeModelCatalogs({ families: { gone, gpt: { name: "Gpt", maker: "old" } }, models: { "gone-1": "gone", "x-1": "gone" } }, { families: { gpt: { name: "GPT", maker: "openai" } }, models: { "x-1": "gpt" } }),
    { families: { gone, gpt: { name: "GPT", maker: "openai" } }, models: { "gone-1": "gone", "x-1": "gpt" } });
});

test("a download that cannot be saved is used, and saving is tried again after an hour", async () => {
  await harness(undefined, undefined, async ({ store, path, replies, requests, clock, logs, changes, readSaved }) => {
    await mkdir(path);
    const current = store();
    replies.push(ok(catalog({ "new/new-1": { name: "New 1", family: "new" } })), () => new Response(null, { status: 304 }));
    await current.refresh();
    assert.ok((await current.families()).new);
    assert.equal(logs.length, 1);
    await rm(path, { recursive: true });
    clock.now += MODEL_FAMILIES_RETRY_MS;
    await current.refresh();
    assert.equal(requests[1].headers["If-None-Match"], '"v2"');
    assert.ok((await readSaved()).families.new);
    assert.equal((await readSaved()).checkedAt, clock.now);
    assert.equal(changes(), 1);
    clock.now += MODEL_FAMILIES_RETRY_MS;
    await current.refresh();
    assert.equal(requests.length, 2);
  });
});

test("a saved copy with a time in the future is not replaced by an older bundled one", async () => {
  const named = (name: string) => ({ ...families(["saved"]), gpt: { name, maker: "openai" } });
  await harness({ format: 3, checkedAt: start * 2, etag: '"v1"', families: named("Saved") }, { format: 3, checkedAt: start - 1000, families: named("Bundled") }, async ({ store, replies, requests }) => {
    const current = store();
    assert.equal((await current.families()).gpt.name, "Saved");
    replies.push(() => new Response(null, { status: 304 }));
    await current.refresh();
    assert.equal(requests[0].headers["If-None-Match"], '"v1"');
  });
});

test("a newer saved copy from before models were kept takes them from the bundled copy", async () => {
  const saved = { format: 1, checkedAt: start - 1000, etag: '"v1"', families: { ...families(["saved"]), gpt: { name: "Saved", maker: "openai" } } };
  const bundled = { format: 3, checkedAt: start - 5000, families: families(["gpt", "nemotron"]), models: { "nvidia/llama-3.1-nemotron-70b": "nemotron" } };
  await harness(saved, bundled, async ({ store, requests }) => {
    const current = store();
    // Offline, so nothing else can supply the models.
    await current.refresh();
    assert.equal(requests[0].headers["If-None-Match"], undefined);
    assert.deepEqual(await current.familyByModel(["nvidia/llama-3.1-nemotron-70b"]), { "nvidia/llama-3.1-nemotron-70b": "nemotron" });
    const result = await current.families();
    assert.ok(result.saved && result.nemotron);
    assert.equal(result.gpt.name, "Saved");
  });
});

test("families and models that only an older bundled copy has survive an unchanged catalog", async () => {
  const saved = { format: 3, checkedAt: start - MODEL_FAMILIES_REFRESH_MS, etag: '"v1"', families: { ...families(["saved"]), gpt: { name: "Saved", maker: "openai" } }, models: {} };
  const bundled = { format: 3, checkedAt: 1, families: families(["retired", "gpt"]), models: { "maker/old-1": "retired" } };
  await harness(saved, bundled, async ({ store, replies, requests, readSaved }) => {
    const current = store();
    replies.push(() => new Response(null, { status: 304 }));
    await current.refresh();
    assert.equal(requests[0].headers["If-None-Match"], '"v1"');
    assert.deepEqual(await current.familyByModel(["old-1"]), { "old-1": "retired" });
    const result = await current.families();
    assert.ok(result.retired && result.saved);
    assert.equal(result.gpt.name, "Saved");
    assert.ok((await readSaved()).families.retired);
  });
});
