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
export const MODEL_FAMILIES_FORMAT = 3;

/** `name` is for display. `maker` is the models.dev ID of the company that makes the family, such as "openai". */
export type ModelFamily = { name: string; maker: string };
/** Families by the word that names them in lower case, such as "gpt". */
export type ModelFamilies = Record<string, ModelFamily>;
/** `models` has the family word of each model by its models.dev ID in lower case, such as "openai/gpt-6.2-sol". */
export type ModelCatalog = { families: ModelFamilies; models: Record<string, string> };
export type ModelFamilySnapshot = ModelCatalog & { format: number; checkedAt: number; etag?: string };

/** Families models.dev does not list. Cursor makes Composer, and the dashboard counts Cursor as part of xAI's Grok Build. */
const EXTRA_FAMILIES: ModelFamilies = { composer: { name: "Composer", maker: "xai" } };
// Routers use "auto" as a model name, which says nothing about the model. The page groups unknown models as "other".
const NOT_FAMILIES = new Set(["auto", "other"]);

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isFamilyWord = (value: string): boolean => /^[a-z]{1,32}$/.test(value) && !NOT_FAMILIES.has(value);
const isModelId = (value: string): boolean => /^[!-~]{1,200}$/.test(value) && value.includes("/");
const modelName = (id: string): string => id.toLowerCase().split("/").pop()!;
export const isMaker = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);

function mostCommon(counts: Map<string, number>): string | undefined {
  // Alphabetical on a tie, so the order of the catalog does not matter.
  return [...counts].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))[0]?.[0];
}

/**
 * Reads the families out of the catalog. A model's `family` is finer than the page needs ("gpt-sol", "gpt-luna"), so
 * only its first word counts. Throws if the document does not look like the catalog.
 */
export function parseModelCatalog(document: unknown): ModelCatalog {
  if (!isObject(document)) throw new Error("Model catalog is not an object");
  const found = new Map<string, { makers: Map<string, number>; names: Map<string, number> }>();
  const words = new Map<string, string>();
  for (const [id, model] of Object.entries(document)) {
    const maker = id.split("/")[0];
    if (!id.includes("/") || !isMaker(maker) || !isObject(model) || typeof model.family !== "string") continue;
    const word = model.family.toLowerCase().split(/[^a-z]/)[0];
    if (!isFamilyWord(word)) continue;
    if (isModelId(id)) words.set(id.toLowerCase(), word);
    const entry = found.get(word) ?? { makers: new Map<string, number>(), names: new Map<string, number>() };
    found.set(word, entry);
    entry.makers.set(maker, (entry.makers.get(maker) ?? 0) + 1);
    // The model's name has the family's spelling: "GPT-6.2 Sol", "DeepSeek V4", "MiMo-V2.6-Pro".
    const spelled = typeof model.name === "string" ? model.name.match(new RegExp(`(?<![a-z])${word}(?![a-z])`, "i"))?.[0] : undefined;
    if (spelled) entry.names.set(spelled, (entry.names.get(spelled) ?? 0) + 1);
  }
  if (words.size < MIN_MODELS || found.size < MIN_FAMILIES) throw new Error("Model catalog is incomplete");
  const families = Object.fromEntries([...found].sort(([a], [b]) => a < b ? -1 : 1).map(([word, { makers, names }]) => [word, {
    // OpenAI's o1, o3 and o4 have the family "o".
    name: word.length === 1 ? `${word}-series` : mostCommon(names) ?? word[0].toUpperCase() + word.slice(1),
    maker: mostCommon(makers)!,
  }]));
  return { families, models: Object.fromEntries([...words].sort(([a], [b]) => a < b ? -1 : 1)) };
}

/** Adds a newer catalog to an older one. Families and models that have left models.dev stay, so past usage keeps its group. */
export function mergeModelCatalogs(older: ModelCatalog, newer: ModelCatalog): ModelCatalog {
  return { families: { ...older.families, ...newer.families }, models: { ...older.models, ...newer.models } };
}

/** Checks a saved or bundled copy. Throws if it cannot be used. */
export function parseSnapshot(value: unknown): ModelFamilySnapshot {
  if (!isObject(value) || !isObject(value.families) || typeof value.checkedAt !== "number" || !Number.isFinite(value.checkedAt)) throw new Error("Invalid model families");
  const families: ModelFamilies = {};
  for (const [word, family] of Object.entries(value.families)) {
    if (isFamilyWord(word) && isObject(family) && typeof family.name === "string" && family.name.length > 0 && family.name.length <= 64 && isMaker(family.maker)) families[word] = { name: family.name, maker: family.maker };
  }
  if (Object.keys(families).length < MIN_FAMILIES) throw new Error("Invalid model families");
  // Copies in format 1 have no models, and those in format 2 have them without the maker.
  const models = Object.fromEntries(Object.entries(isObject(value.models) ? value.models : {}).filter((entry): entry is [string, string] => isModelId(entry[0]) && typeof entry[1] === "string" && Object.hasOwn(families, entry[1])));
  return { format: Number(value.format), checkedAt: value.checkedAt, ...(typeof value.etag === "string" ? { etag: value.etag } : {}), families, models };
}

async function readSnapshot(path: string): Promise<ModelFamilySnapshot | null> {
  try { return parseSnapshot(JSON.parse(await readFile(path, "utf8"))); } catch { return null; }
}

/** The text of a response, which may not be longer than `maxBytes`. */
export async function readBody(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) throw new Error("Empty response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error("Response exceeds size limit");
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

/** Replaces a file of the data folder in one step, so a stop halfway leaves the old one. */
export async function savePrivateFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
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
  let refreshing: Promise<boolean> | undefined;
  let failedAt: number | undefined;

  function load(): Promise<ModelFamilySnapshot> {
    return loading ??= (async () => {
      const [saved, bundled] = await Promise.all([readSnapshot(options.path), readSnapshot(options.bundledPath)]);
      if (!saved) return { format: MODEL_FAMILIES_FORMAT, checkedAt: 0, families: bundled?.families ?? {}, models: bundled?.models ?? {} };
      // A time in the future comes from a wrong clock and would block every check until then.
      const checkedAt = saved.checkedAt > now() ? 0 : saved.checkedAt;
      const bundledIsNewer = Boolean(bundled && bundled.checkedAt > saved.checkedAt);
      const sameFormat = saved.format === MODEL_FAMILIES_FORMAT;
      return {
        format: MODEL_FAMILIES_FORMAT,
        // A copy in another format can lack something, so the catalog is read again at once.
        checkedAt: sameFormat ? checkedAt : 0,
        // Without the ETag the next check downloads the catalog, whatever version the saved copy came from.
        ...(sameFormat && !bundledIsNewer && saved.etag ? { etag: saved.etag } : {}),
        // Either copy can have families the other never saw.
        ...mergeModelCatalogs(...(bundledIsNewer ? [saved, bundled!] as const : [bundled ?? saved, saved] as const)),
      };
    })();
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
        const catalog = parseModelCatalog(JSON.parse(await readBody(response, MAX_BYTES)));
        const etag = response.headers.get("etag");
        next = { format: MODEL_FAMILIES_FORMAT, checkedAt: now(), ...(etag ? { etag } : {}), ...mergeModelCatalogs(current, catalog) };
      }
      // Used at once, but the check counts as done only when the copy is saved, so a failed save is tried again.
      loading = Promise.resolve({ ...next, checkedAt: current.checkedAt });
      if (JSON.stringify([next.families, next.models]) !== JSON.stringify([current.families, current.models])) options.onChange?.();
      await savePrivateFile(options.path, JSON.stringify(next));
      loading = Promise.resolve(next);
      failedAt = undefined;
    } catch (error) {
      failedAt = now();
      options.log?.(`[models] family refresh failed error=${JSON.stringify(error instanceof Error ? error.message : "unknown")}`);
    }
  }

  return {
    async families(): Promise<ModelFamilies> {
      return { ...(await load()).families, ...EXTRA_FAMILIES };
    },
    /**
     * The catalog's family word for each given model it lists. A tag (":free") is ignored, and so is a route before the
     * maker. A name without a known maker counts only if all makers of a model with that name agree on the family.
     */
    async familyByModel(names: Iterable<string>): Promise<Record<string, string>> {
      const { models } = await load();
      const byName = new Map<string, string | null>();
      for (const [id, word] of Object.entries(models)) {
        const name = modelName(id);
        byName.set(name, byName.has(name) && byName.get(name) !== word ? null : word);
      }
      const found: Array<[string, string]> = [];
      for (const model of new Set(names)) {
        const id = model.toLowerCase().replace(/:[^/]*$/, "").split("/").slice(-2).join("/");
        const word = Object.hasOwn(models, id) ? models[id] : byName.get(modelName(id));
        if (word) found.push([model, word]);
      }
      return Object.fromEntries(found);
    },
    /**
     * Checks models.dev if the last check is over a day old. A failed check is tried again after an hour. Never rejects.
     * Returns whether the families are now from a check of the last day.
     */
    refresh(): Promise<boolean> {
      return refreshing ??= check().then(async () => now() - (await load()).checkedAt < MODEL_FAMILIES_REFRESH_MS).finally(() => { refreshing = undefined; });
    },
  };
}
