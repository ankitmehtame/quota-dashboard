import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Every model on models.dev, by an ID of the form "maker/model". */
export const MODEL_CATALOG_URL = "https://models.dev/models.json";
export const MODEL_FAMILIES_REFRESH_MS = 24 * 60 * 60 * 1000;
export const MODEL_FAMILIES_RETRY_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 30_000;
const MAX_BYTES = 8 * 1024 * 1024;
// A download with fewer than these is not the catalog. In December 2026 it had 737 models in 134 families.
const MIN_MODELS = 100;
const MIN_FAMILIES = 20;
// Raise this when parseModelCatalog changes, so an unchanged catalog is downloaded and read again.
const FORMAT = 1;

/** `name` is for display. `maker` is the models.dev ID of the company that makes the family, such as "openai". */
export type ModelFamily = { name: string; maker: string };
/** Families by the word that names them in lower case, such as "gpt". */
export type ModelFamilies = Record<string, ModelFamily>;
export type ModelFamilySnapshot = { format: number; checkedAt: number; etag?: string; families: ModelFamilies };

/** Families models.dev does not list. Cursor makes Composer, and the dashboard counts Cursor as part of xAI's Grok Build. */
const EXTRA_FAMILIES: ModelFamilies = { composer: { name: "Composer", maker: "xai" } };
// Routers use "auto" as a model name, which says nothing about the model. The page groups unknown models as "other".
const NOT_FAMILIES = new Set(["auto", "other"]);

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isFamilyWord = (value: string): boolean => /^[a-z]{1,32}$/.test(value) && !NOT_FAMILIES.has(value);
const isMaker = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);

function mostCommon(counts: Map<string, number>): string | undefined {
  // Alphabetical on a tie, so the order of the catalog does not matter.
  return [...counts].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))[0]?.[0];
}

/**
 * Reads the families out of the catalog. A model's `family` is finer than the page needs ("gpt-sol", "gpt-luna"), so
 * only its first word counts. Throws if the document does not look like the catalog.
 */
export function parseModelCatalog(document: unknown): ModelFamilies {
  if (!isObject(document)) throw new Error("Model catalog is not an object");
  const found = new Map<string, { makers: Map<string, number>; names: Map<string, number> }>();
  let models = 0;
  for (const [id, model] of Object.entries(document)) {
    const maker = id.split("/")[0];
    if (!id.includes("/") || !isMaker(maker) || !isObject(model) || typeof model.family !== "string") continue;
    const word = model.family.toLowerCase().split(/[^a-z]/)[0];
    if (!isFamilyWord(word)) continue;
    models++;
    const entry = found.get(word) ?? { makers: new Map<string, number>(), names: new Map<string, number>() };
    found.set(word, entry);
    entry.makers.set(maker, (entry.makers.get(maker) ?? 0) + 1);
    // The model's name has the family's spelling: "GPT-6.2 Sol", "DeepSeek V4", "MiMo-V2.6-Pro".
    const spelled = typeof model.name === "string" ? model.name.match(new RegExp(`(?<![a-z])${word}(?![a-z])`, "i"))?.[0] : undefined;
    if (spelled) entry.names.set(spelled, (entry.names.get(spelled) ?? 0) + 1);
  }
  if (models < MIN_MODELS || found.size < MIN_FAMILIES) throw new Error("Model catalog is incomplete");
  return Object.fromEntries([...found].sort(([a], [b]) => a < b ? -1 : 1).map(([word, { makers, names }]) => [word, {
    // OpenAI's o1, o3 and o4 have the family "o".
    name: word.length === 1 ? `${word}-series` : mostCommon(names) ?? word[0].toUpperCase() + word.slice(1),
    maker: mostCommon(makers)!,
  }]));
}

/** Checks a saved or bundled copy. Throws if it cannot be used. */
export function parseSnapshot(value: unknown): ModelFamilySnapshot {
  if (!isObject(value) || !isObject(value.families) || typeof value.checkedAt !== "number" || !Number.isFinite(value.checkedAt)) throw new Error("Invalid model families");
  const families: ModelFamilies = {};
  for (const [word, family] of Object.entries(value.families)) {
    if (isFamilyWord(word) && isObject(family) && typeof family.name === "string" && family.name.length > 0 && family.name.length <= 64 && isMaker(family.maker)) families[word] = { name: family.name, maker: family.maker };
  }
  if (Object.keys(families).length < MIN_FAMILIES) throw new Error("Invalid model families");
  return { format: Number(value.format), checkedAt: value.checkedAt, ...(typeof value.etag === "string" ? { etag: value.etag } : {}), families };
}

async function readSnapshot(path: string): Promise<ModelFamilySnapshot | null> {
  try { return parseSnapshot(JSON.parse(await readFile(path, "utf8"))); } catch { return null; }
}

async function readBody(response: Response): Promise<string> {
  if (!response.body) throw new Error("Empty response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error("Model catalog exceeds size limit");
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

type ModelFamilyStoreOptions = {
  /** The last good copy, kept in the data folder. */
  path: string;
  /** The copy that ships with the release. */
  bundledPath: string;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
  onChange?: () => void;
};

/** The model families, from the last good copy however old it is, and a daily check for a newer one. */
export function createModelFamilyStore(options: ModelFamilyStoreOptions) {
  const now = options.now ?? Date.now;
  let loading: Promise<ModelFamilySnapshot> | undefined;
  let refreshing: Promise<void> | undefined;
  let failedAt: number | undefined;

  function load(): Promise<ModelFamilySnapshot> {
    return loading ??= (async () => {
      const [saved, bundled] = await Promise.all([readSnapshot(options.path), readSnapshot(options.bundledPath)]);
      // A time in the future comes from a wrong clock and would block every check until then.
      if (saved && saved.checkedAt > now()) saved.checkedAt = 0;
      if (!saved) return { format: FORMAT, checkedAt: 0, families: bundled?.families ?? {} };
      if (bundled && bundled.checkedAt > saved.checkedAt) {
        // The dashboard was updated after a long time offline. Families only the saved copy has are kept. Without the
        // ETag the next check downloads the catalog, whatever version the saved copy came from.
        return { format: FORMAT, checkedAt: saved.checkedAt, families: { ...saved.families, ...bundled.families } };
      }
      return saved.format === FORMAT ? saved : { ...saved, format: FORMAT, checkedAt: 0, etag: undefined };
    })();
  }

  async function save(snapshot: ModelFamilySnapshot): Promise<void> {
    await mkdir(dirname(options.path), { recursive: true, mode: 0o700 });
    const temporary = `${options.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(snapshot), { mode: 0o600 });
      await rename(temporary, options.path);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  async function check(): Promise<void> {
    const current = await load();
    if (now() - current.checkedAt < MODEL_FAMILIES_REFRESH_MS || (failedAt !== undefined && now() - failedAt < MODEL_FAMILIES_RETRY_MS)) return;
    try {
      const response = await (options.fetch ?? fetch)(MODEL_CATALOG_URL, {
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Accept: "application/json", ...(current.etag ? { "If-None-Match": current.etag } : {}) },
      });
      let next: ModelFamilySnapshot;
      if (response.status === 304 && current.etag) {
        next = { ...current, checkedAt: now() };
      } else {
        if (response.status !== 200) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        const families = parseModelCatalog(JSON.parse(await readBody(response)));
        const etag = response.headers.get("etag");
        // Families that have left models.dev stay, so past usage keeps its group.
        next = { format: FORMAT, checkedAt: now(), ...(etag ? { etag } : {}), families: { ...current.families, ...families } };
      }
      loading = Promise.resolve(next);
      failedAt = undefined;
      if (JSON.stringify(next.families) !== JSON.stringify(current.families)) options.onChange?.();
      await save(next);
    } catch (error) {
      failedAt = now();
      options.log?.(`[models] family refresh failed error=${JSON.stringify(error instanceof Error ? error.message : "unknown")}`);
    }
  }

  return {
    async families(): Promise<ModelFamilies> {
      return { ...(await load()).families, ...EXTRA_FAMILIES };
    },
    /** Checks models.dev if the last check is over a day old. A failed check is tried again after an hour. Never rejects. */
    refresh(): Promise<void> {
      return refreshing ??= check().finally(() => { refreshing = undefined; });
    },
  };
}
