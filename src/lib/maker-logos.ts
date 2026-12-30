import { readFile } from "node:fs/promises";
import { isMaker, MODEL_FAMILIES_REFRESH_MS, MODEL_FAMILIES_RETRY_MS, readBody, savePrivateFile } from "./model-families.js";
import { iconRevision, ICON_TIMEOUT_MS, MAX_ICON_BYTES, validateIconSvg } from "./provider-icons.js";

/** models.dev answers with a generic picture for a company it has no logo of. No company has this name. */
const NO_SUCH_MAKER = "no-such-company";
const PARALLEL_DOWNLOADS = 6;
// In December 2026 the catalog's families had 98 makers. A damaged catalog must not start thousands of requests.
const MAX_MAKERS = 400;

/** models.dev keeps the logos of the companies that make models under "labs", and those of API providers beside it. */
export const makerLogoUrl = (maker: string): string => `https://models.dev/logos/labs/${maker}.svg`;
/** Some companies have a logo only as a provider, under the same ID. */
export const providerLogoUrl = (maker: string): string => `https://models.dev/logos/${maker}.svg`;
/** Checked SVG code by the models.dev ID of the company, such as "deepseek". */
export type MakerLogos = Record<string, string>;
/** `dates` has the time each logo was downloaded, which is before `checkedAt` if a later download failed. */
export type MakerLogoSnapshot = { checkedAt: number; logos: MakerLogos; dates: Record<string, number> };

/** Reads a saved or bundled copy, without the logos that fail the check. Throws if it is not such a copy. */
export function parseMakerLogos(value: unknown): MakerLogoSnapshot {
  const { checkedAt, logos, dates } = (value ?? {}) as { checkedAt?: unknown; logos?: unknown; dates?: Record<string, unknown> };
  if (typeof checkedAt !== "number" || !Number.isFinite(checkedAt) || !logos || typeof logos !== "object") throw new Error("Invalid company logos");
  const valid: MakerLogos = {};
  for (const [maker, svg] of Object.entries(logos)) {
    if (!isMaker(maker) || typeof svg !== "string") continue;
    try { valid[maker] = validateIconSvg(svg); } catch { /* The family has a square instead. */ }
  }
  const date = (maker: string): number => { const saved = dates?.[maker]; return typeof saved === "number" && Number.isFinite(saved) ? saved : checkedAt; };
  return { checkedAt, logos: valid, dates: Object.fromEntries(Object.keys(valid).map((maker) => [maker, date(maker)])) };
}

async function download(url: string, fetchLogo: typeof fetch): Promise<string> {
  const response = await fetchLogo(url, { redirect: "error", signal: AbortSignal.timeout(ICON_TIMEOUT_MS), headers: { Accept: "image/svg+xml" } });
  if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0].trim() !== "image/svg+xml") {
    await response.body?.cancel();
    throw new Error(`Invalid logo response, HTTP ${response.status}`);
  }
  return readBody(response, MAX_ICON_BYTES);
}

/**
 * The logos models.dev has of the given makers, those it could not give, and those that failed the check. Throws if
 * models.dev cannot be reached, or if its generic picture is not known, since that would then count as a logo.
 */
export async function downloadMakerLogos(makers: Iterable<string>, fetchLogo: typeof fetch = fetch): Promise<{ logos: MakerLogos; failed: string[]; rejected: string[] }> {
  const generic = await download(makerLogoUrl(NO_SUCH_MAKER), fetchLogo);
  const all = [...new Set(makers)].filter(isMaker).sort().slice(0, MAX_MAKERS);
  const waiting = [...all];
  const logos: MakerLogos = {};
  const failed: string[] = [];
  const rejected: string[] = [];
  await Promise.all(Array.from({ length: PARALLEL_DOWNLOADS }, async () => {
    for (let maker = waiting.shift(); maker !== undefined; maker = waiting.shift()) {
      let svg: string;
      try {
        svg = await download(makerLogoUrl(maker), fetchLogo);
        if (svg === generic) svg = await download(providerLogoUrl(maker), fetchLogo);
      } catch { failed.push(maker); continue; }
      if (svg === generic) continue;
      try { logos[maker] = validateIconSvg(svg); } catch { rejected.push(maker); }
    }
  }));
  // The generic picture can come from a cache in front of a site that is down, for one company or for all.
  if (all.length && !Object.keys(logos).length) throw new Error("No logo could be downloaded");
  return { logos, failed: failed.sort(), rejected: rejected.sort() };
}

type MakerLogoStoreOptions = {
  /** The last good copy, kept in the data folder. */
  path: string;
  /** The copy that ships with the release. */
  bundledPath: string;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
  onChange?: () => void;
};

/** The logos of the companies that make the model families, from the last good copy, and a daily check for newer ones. */
export function createMakerLogoStore(options: MakerLogoStoreOptions) {
  const now = options.now ?? Date.now;
  let loading: Promise<MakerLogoSnapshot> | undefined;
  let refreshing: Promise<void> | undefined;
  let failedAt: number | undefined;

  async function read(path: string): Promise<MakerLogoSnapshot | null> {
    try { return parseMakerLogos(JSON.parse(await readFile(path, "utf8"))); } catch { return null; }
  }

  function load(): Promise<MakerLogoSnapshot> {
    return loading ??= (async () => {
      const [saved, bundled] = await Promise.all([read(options.path), read(options.bundledPath)]);
      const logos: MakerLogos = {};
      const dates: Record<string, number> = {};
      // The newer copy of each logo counts. The saved one can be older than the release if its last downloads failed.
      for (const copy of [bundled, saved]) for (const [maker, svg] of Object.entries(copy?.logos ?? {})) {
        if (Object.hasOwn(dates, maker) && dates[maker] > copy!.dates[maker]) continue;
        logos[maker] = svg;
        dates[maker] = copy!.dates[maker];
      }
      // A time in the future comes from a wrong clock and would block every check until then.
      const checkedAt = saved && saved.checkedAt <= now() ? saved.checkedAt : 0;
      return { checkedAt, logos, dates };
    })();
  }

  async function check(makers: () => Promise<Iterable<string>>): Promise<void> {
    const current = await load();
    if (now() - current.checkedAt < MODEL_FAMILIES_REFRESH_MS || (failedAt !== undefined && now() - failedAt < MODEL_FAMILIES_RETRY_MS)) return;
    try {
      const { logos, failed, rejected } = await downloadMakerLogos(await makers(), options.fetch);
      if (failed.length + rejected.length) options.log?.(`[models] company logos keep their last copy failed=${failed.join(",")} rejected=${rejected.join(",")}`);
      const checkedAt = now();
      const next = { checkedAt, logos: { ...current.logos, ...logos }, dates: { ...current.dates, ...Object.fromEntries(Object.keys(logos).map((maker) => [maker, checkedAt])) } };
      // Used at once, but the check counts as done only when the copy is saved, so a failed save is tried again.
      loading = Promise.resolve({ ...next, checkedAt: current.checkedAt });
      if (Object.entries(logos).some(([maker, svg]) => current.logos[maker] !== svg)) options.onChange?.();
      await savePrivateFile(options.path, JSON.stringify(next));
      loading = Promise.resolve(next);
      failedAt = undefined;
    } catch (error) {
      failedAt = now();
      options.log?.(`[models] company logo refresh failed error=${JSON.stringify(error instanceof Error ? error.message : "unknown")}`);
    }
  }

  return {
    /** The logo and its revision, or undefined for a company without one. */
    async get(maker: string): Promise<{ svg: string; revision: string } | undefined> {
      const { logos } = await load();
      return Object.hasOwn(logos, maker) ? { svg: logos[maker], revision: iconRevision(logos[maker]) } : undefined;
    },
    /** The start of each logo's revision, which the page puts in the logo's address. */
    async revisions(): Promise<Record<string, string>> {
      return Object.fromEntries(Object.entries((await load()).logos).map(([maker, svg]) => [maker, iconRevision(svg).slice(0, 16)]));
    },
    /**
     * Checks models.dev if the last check is over a day old. Never rejects. `makers` has to give every company of the
     * catalog, not those of the models in use, so the requests say nothing about usage.
     */
    refresh(makers: () => Promise<Iterable<string>>): Promise<void> {
      return refreshing ??= check(makers).finally(() => { refreshing = undefined; });
    },
  };
}
