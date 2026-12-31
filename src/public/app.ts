type QuotaWindow = { name?: string; usedPercent?: number | null; usedValue?: number | null; limitValue?: number | null; requestCount?: number | null; windowStart?: string | null; windowEnd?: string | null; unit?: string | null; resetAt?: string | null; windowSeconds?: number | null; valueLabel?: string | null; balanceLabel?: string | null; spentLabel?: string | null; group?: string; limitName?: "budget" | "credit"; snapshotLines?: string[] };
type Provider = { id: string; name: string; shortName: string; accent: string; description: string; enabled: boolean; configured: boolean; status: string };
type OpenRouterKeyResult = { id: string; label: string; configured: boolean; status: string; error: string | null; fetchedAt: string; windows: QuotaWindow[]; accountBalanceUsd?: number; creditAccount?: true; duplicateOf?: string; byokWindows?: QuotaWindow[]; effectiveBudget?: { scope: string; limitUsd: number; remainingUsd: number | null }; spendingLimit?: { limitUsd: number; remainingUsd: number | null; reset: "daily" | "weekly" | "monthly" | "unknown" | null; includesByok: boolean | null } };
type ApiSpend = { budgetUsd: number | null; monthUsd: number | null; pastYearUsd: number | null; fetchedAt: string; error: string | null };
type ApiCredit = { creditUsd: number | null; spentUsd: number | null; periodStart: string | null; resetsAt: string | null; dataAt: string | null; fetchedAt: string; nextReadAt?: string; error: string | null };
type CodexAccountResult = { id: string; label: string; inUseByOpenCode?: boolean; configured: boolean; status: string; error: string | null; fetchedAt: string; windows: QuotaWindow[]; planType?: string; subscriptionActiveUntil?: string | null; resetCredits?: Array<{ id: string; title: string; description?: string | null; expiresAt?: string | null }>; apiSpend?: ApiSpend };
type PricingStatus = { missingPricing?: boolean };
type ModelUsageItem = PricingStatus & { model: string; costUsd: number; totalTokens?: number };
type UsageModel = ModelUsageItem & { provider: string };
type UsageModelGroup = { provider: string; models: ModelUsageItem[] };
type UsageDay = PricingStatus & { date: string; costUsd: number; totalTokens: number; byProvider?: Record<string, PricingStatus & { costUsd: number; totalTokens: number }>; byModel?: UsageModelGroup[] };
type ChartRepresentation = "auto" | "day" | "week" | "month";
type ConcreteRepresentation = Exclude<ChartRepresentation, "auto">;
type UsageBucket = UsageDay & { from: string; to: string; days: UsageDay[] };
type UsageRecord = PricingStatus & { hostId?: string; date: string; provider: string; model: string; inputTokens: number; cachedInputTokens: number; cacheCreationTokens: number; outputTokens: number; reasoningTokens: number; costUsd: number };
type ModelFamilyInfo = { name: string; maker: string };
type UsageHost = { hostId: string; generatedAt?: string | null; category?: string | null; status: string; severity?: "warning" | "error" | null; error?: string | null; warning?: string | null; stale?: boolean; local?: boolean; active?: boolean; included?: boolean; complete?: boolean; missingDates?: string[]; usable?: boolean; disabledReason?: string | null; unreachable?: boolean };
type UsageSourceStatus = { provider: string; status?: string; severity?: string | null; error?: string | null; complete?: boolean; completeSinceStart?: boolean; lastDateComplete?: boolean; snapshotCoverage?: boolean };
type Usage = PricingStatus & { totalCostUsd: number; totalTokens?: number; from?: string; to?: string; providers?: string[]; sources?: UsageSourceStatus[]; sourceLabels?: Record<string, string>; makerLogos?: Record<string, string>; modelFamilies?: Record<string, ModelFamilyInfo>; familyByModel?: Record<string, string>; analyticsRefreshing?: boolean; daily?: UsageDay[]; byModel?: UsageModel[]; byProvider?: Array<PricingStatus & { provider: string; costUsd: number; totalTokens: number }>; records?: UsageRecord[]; error?: string | null; hosts?: UsageHost[] };
type Dashboard = { version: string; providerOrder: string[]; providers: Record<string, Provider>; quotas: Record<string, { windows?: QuotaWindow[]; openrouterKeys?: OpenRouterKeyResult[]; codexAccounts?: CodexAccountResult[]; openCodeAccountUnlisted?: boolean; accountBalanceUsd?: number; sharedMonthlyUsd?: number; sharedKeys?: number; sharedFetchedAt?: string; byokWindows?: QuotaWindow[]; effectiveBudget?: OpenRouterKeyResult["effectiveBudget"]; spendingLimit?: OpenRouterKeyResult["spendingLimit"]; creditBalance?: { includedUsd: number; purchasedUsd: number | null }; planType?: string; subscriptionActiveUntil?: string | null; resetCredits?: Array<{ id: string; title: string; description?: string | null; expiresAt?: string | null }>; apiSpend?: ApiSpend; apiCredit?: ApiCredit; fetchedAt?: string; error?: string | null; status?: string; errorKind?: string; cooldownUntil?: number; stale?: boolean; cached?: boolean }>; usage: Usage; serverNow: string; cache?: { fetchedAt?: string } };
type UsageResponse = { version: string; apiVersion: number; serverNow: string; timezone: string; from: string; to: string; usage: Usage };
type ProvidersResponse = { providerOrder: string[]; providers: Record<string, Provider>; usageSources: Record<string, UsageSourceConfig>; usageSourceLabels?: Record<string, string>; cursorLastEventTime?: string | null; remoteTriggerPort?: number };
type AppState = { days: number; range: string; modelsRange: "today" | "selected"; representation: ChartRepresentation; dashboard: Dashboard | null; hostSelections: Map<string, boolean>; sourceSelections: Map<string, boolean>; chartGroup: "tool" | "family"; familySelections: Map<string, boolean>; chartScrollLeft: number; serverClock?: { time: number; monotonic: number; wall: number; resyncing?: boolean }; quotaRefreshing: Set<string>; quotaRefreshed: Set<string>; quotaGridRefreshing: boolean; quotaExpanded?: string | null };
const timeFormatStorageKey = "quota-dashboard.time-format";
const storedTimeFormat = localStorage.getItem(timeFormatStorageKey);
const chartGroupStorageKey = "quota-dashboard.chart-group";
function storedChartGroup(): "tool" | "family" {
  try { return localStorage.getItem(chartGroupStorageKey) === "family" ? "family" : "tool"; } catch { return "tool"; }
}
const quotaExpandedStorageKey = "quota-dashboard.expanded-quota-row";
// Set on the one device that also runs a remote agent, so a refresh here wakes it at once. Off by default: Chrome asks
// for local network access the first time a page calls 127.0.0.1, and other devices should never see that prompt.
const localAgentStorageKey = "quota-dashboard.local-agent";
let remoteTriggerPort: number | null = null;

function localAgentEnabled(): boolean {
  try { return localStorage.getItem(localAgentStorageKey) === "1"; } catch { return false; }
}

/**
 * Best effort: tell this device's remote agent to fetch its commands now. Called only after the dashboard accepted the
 * refresh, so the command is already queued. The agent answers only { ok }, and any failure is ignored.
 */
async function wakeLocalAgent(): Promise<void> {
  if (!localAgentEnabled()) return;
  try {
    if (remoteTriggerPort === null) remoteTriggerPort = ((await (await fetch("/api/v1/providers")).json()) as ProvidersResponse).remoteTriggerPort ?? null;
    if (!remoteTriggerPort) return;
    // Long enough for the first request to outlast Chrome's local network permission prompt. Nothing waits on it.
    await fetch(`http://127.0.0.1:${remoteTriggerPort}/trigger`, { method: "POST", mode: "cors", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(60_000) });
  } catch {
    // No agent on this device, or the browser blocked the request.
  }
}
function storedQuotaExpanded(): string | null {
  try { return localStorage.getItem(quotaExpandedStorageKey); } catch { return null; }
}
const defaultHour12 = new Intl.DateTimeFormat([], { hour: "numeric" }).resolvedOptions().hour12 ?? true;
const state: AppState & { hour12: boolean } = { days: 1, range: "today", modelsRange: "today", representation: "auto", dashboard: null, hostSelections: new Map(), sourceSelections: new Map(), chartGroup: storedChartGroup(), familySelections: new Map(), chartScrollLeft: 0, quotaRefreshing: new Set(), quotaRefreshed: new Set(), quotaGridRefreshing: false, quotaExpanded: storedQuotaExpanded(), hour12: storedTimeFormat === "12" || (storedTimeFormat !== "24" && defaultHour12) };
const $ = (selector: string): any => document.querySelector(selector);
const element = (target: EventTarget | null): HTMLElement => target as HTMLElement;
const escapeHtml = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] || character);
const usageSourceNames: Record<string, string> = { codex: "Codex", opencode: "OpenCode", hermes: "Hermes", antigravity: "Antigravity", claude: "Claude", grok: "Grok Build", cursor: "Cursor", shared: "Shared" };
// Sources the server stores separately but the usage view shows as one tool: Gemini CLI became Antigravity,
// and Cursor on the xAI plan is now part of Grok Build. Settings still toggle each stored source.
const mergedUsageSources: Record<string, string> = { gemini: "antigravity", "gemini-cli": "antigravity", cursor: "grok" };
function usageDisplaySource(id: string): string {
  return Object.hasOwn(mergedUsageSources, id) ? mergedUsageSources[id] : id;
}
type ProviderTotals = PricingStatus & { costUsd: number; totalTokens: number };
function mergeProviderTotals(entries: Array<[string, ProviderTotals]>): Map<string, ProviderTotals> {
  const merged = new Map<string, ProviderTotals>();
  for (const [id, entry] of entries) {
    const key = usageDisplaySource(id);
    const total = merged.get(key);
    merged.set(key, total ? { ...total, costUsd: total.costUsd + entry.costUsd, totalTokens: total.totalTokens + entry.totalTokens, missingPricing: Boolean(total.missingPricing || entry.missingPricing) } : { ...entry });
  }
  return merged;
}
function mergeModelGroups(groups: UsageModelGroup[]): UsageModelGroup[] {
  const merged = new Map<string, Map<string, ModelUsageItem>>();
  for (const group of groups) {
    const key = usageDisplaySource(group.provider);
    const models = merged.get(key) ?? new Map<string, ModelUsageItem>();
    merged.set(key, models);
    for (const model of group.models) {
      const total = models.get(model.model);
      models.set(model.model, total ? { ...total, costUsd: total.costUsd + model.costUsd, totalTokens: (total.totalTokens ?? 0) + (model.totalTokens ?? 0), missingPricing: Boolean(total.missingPricing || model.missingPricing) } : { ...model });
    }
  }
  return [...merged].map(([provider, models]) => ({ provider, models: [...models.values()] }));
}
function mergeSourceStatuses(sources: UsageSourceStatus[] | undefined, providers: string[] | undefined, sourceLabels?: Record<string, string>): UsageSourceStatus[] | undefined {
  const isOpenRouter = (id: string) => /^openrouter-[a-f0-9]{24}$/.test(id) || Boolean(sourceLabels && Object.hasOwn(sourceLabels, id));
  const entries: UsageSourceStatus[] | undefined = sources ?? providers?.map((provider) => ({
    provider,
    snapshotCoverage: provider !== "cursor" && !isOpenRouter(provider),
  }));
  if (!entries) return undefined;
  const merged = new Map<string, UsageSourceStatus>();
  for (const entry of entries) {
    const key = usageDisplaySource(entry.provider);
    const snapshotCoverage = entry.snapshotCoverage ?? (entry.provider !== "cursor" && !isOpenRouter(entry.provider));
    const current = merged.get(key);
    const lastDateComplete = entry.lastDateComplete ?? entry.complete;
    if (!current) {
      merged.set(key, { ...entry, provider: key, snapshotCoverage });
    } else {
      merged.set(key, {
        ...current,
        error: current.error ?? entry.error ?? null,
        complete: current.complete === false || entry.complete === false ? false : (current.complete ?? entry.complete),
        lastDateComplete: [current.lastDateComplete ?? current.complete, lastDateComplete].includes(false) ? false : (current.lastDateComplete ?? lastDateComplete),
        snapshotCoverage: Boolean(current.snapshotCoverage || snapshotCoverage),
      });
    }
  }
  return [...merged.values()];
}
/** Relabels merged sources in a usage response so every view (chart, legend, models, details) sees one tool. */
function mergeUsageSources(usage: Usage): Usage {
  if (!usage) return usage;
  const merges = (id: string) => Object.hasOwn(mergedUsageSources, id);
  const touched = usage.providers?.some(merges) || usage.records?.some((record) => merges(record.provider)) || usage.byProvider?.some((entry) => merges(entry.provider)) || usage.sources?.some((entry) => merges(entry.provider));
  if (!touched) return usage;
  return {
    ...usage,
    providers: usage.providers && [...new Set(usage.providers.map(usageDisplaySource))],
    sources: mergeSourceStatuses(usage.sources, usage.providers, usage.sourceLabels),
    records: usage.records?.map((record) => merges(record.provider) ? { ...record, provider: usageDisplaySource(record.provider) } : record),
    byProvider: usage.byProvider && [...mergeProviderTotals(usage.byProvider.map((entry) => [entry.provider, entry]))].map(([provider, entry]) => ({ ...entry, provider })),
    byModel: usage.byModel && mergeModelGroups(usage.byModel.map(({ provider, ...model }) => ({ provider, models: [model] }))).flatMap((group) => group.models.map((model) => ({ ...model, provider: group.provider }))).sort((a, b) => b.costUsd - a.costUsd),
    daily: usage.daily?.map((day) => ({ ...day, ...(day.byProvider ? { byProvider: Object.fromEntries(mergeProviderTotals(Object.entries(day.byProvider))) } : {}), ...(day.byModel ? { byModel: mergeModelGroups(day.byModel) } : {}) })),
  };
}
// Model families have IDs such as "family:gpt", which no tool ID can equal, so names, colors and icons of tools and
// families go through the same functions. The server sends the families, which it reads from models.dev.
const familyPrefix = "family:";
const otherFamily = "family:other";
/** The tool whose color a company's families take. Companies without a tool here get a color of their own. */
const makerTools: Record<string, string> = { anthropic: "claude", openai: "codex", google: "antigravity", xai: "grok" };
/** Logos the dashboard also has for tools. Other companies have the one from models.dev in the family's color, or else a square. */
const makerIcons: Record<string, string> = { anthropic: "claude", openai: "openai", google: "gemini", xai: "grok" };
const familyIcons: Record<string, string> = { "family:composer": "cursor" };
/** Hermes Agent records these names of its own settings in place of a model, so they are not Nous Research's Hermes. */
const settingsNames = new Set(["hermes-agent", "hermes-default"]);
/** The most sources the chart's hover text lists. It cannot scroll, and a bar can have dozens of families. */
const chartTooltipRows = 12;
const makerColorPalette = ["olive", "teal", "coral", "plum", "indigo", "rose", "yellow", "orange", "violet", "blue"] as const;
const noFamilies: Record<string, ModelFamilyInfo> = {};
let familyMatcher: { families: Record<string, ModelFamilyInfo>; pattern: RegExp | null; ids: Map<string, string> } | null = null;
function modelFamilies(): Record<string, ModelFamilyInfo> {
  return (typeof state !== "undefined" ? state.dashboard?.usage?.modelFamilies : undefined) ?? noFamilies;
}
function familyInfo(id: string): ModelFamilyInfo | undefined {
  if (id === otherFamily) return { name: "Other", maker: "" };
  const word = id.startsWith(familyPrefix) ? id.slice(familyPrefix.length) : "";
  return word && Object.hasOwn(modelFamilies(), word) ? modelFamilies()[word] : undefined;
}
/**
 * The family of a model: the one models.dev lists for it, or else the first one its name has, so "deepseek-r1-distill-qwen"
 * is DeepSeek. A route such as "openai/" is ignored. Names that hide the model, such as "auto" and "hermes-default", are Other.
 */
function modelFamily(model: string): string {
  const families = modelFamilies();
  if (familyMatcher?.families !== families) {
    const words = Object.keys(families).filter((word) => /^[a-z]+$/.test(word)).sort((a, b) => b.length - a.length);
    // One letter is too common to look for anywhere, so OpenAI's "o" has to start the name and precede a digit: "o3".
    const letters = words.filter((word) => word.length === 1);
    const longer = words.filter((word) => word.length > 1);
    const parts = [...(longer.length ? [`(?:^|[^a-z0-9])(${longer.join("|")})(?![a-z])`] : []), ...(letters.length ? [`^([${letters.join("")}])(?=\\d)`] : [])];
    familyMatcher = { families, pattern: parts.length ? new RegExp(parts.join("|")) : null, ids: new Map() };
  }
  let id = familyMatcher.ids.get(model);
  if (id === undefined) {
    const listed = typeof state !== "undefined" ? state.dashboard?.usage?.familyByModel : undefined;
    const known = listed && Object.hasOwn(listed, model) && Object.hasOwn(families, listed[model]) ? listed[model] : undefined;
    const name = model.toLowerCase().split("/").pop()!;
    const word = settingsNames.has(name) ? undefined : known ?? familyMatcher.pattern?.exec(name)?.slice(1).find(Boolean);
    id = word ? `${familyPrefix}${word}` : otherFamily;
    familyMatcher.ids.set(model, id);
  }
  return id;
}
/** The tool whose color a family takes until it is given its own. */
function familyTool(id: string): string | undefined {
  const maker = familyInfo(id)?.maker;
  return maker && Object.hasOwn(makerTools, maker) ? makerTools[maker] : undefined;
}
/** In alphabetical order, with Other last, so refreshes and new periods do not shuffle the legend and the bars. */
function sortFamilies(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort((a, b) => Number(a === otherFamily) - Number(b === otherFamily) || usageSourceName(a).localeCompare(usageSourceName(b), "en", { sensitivity: "base" }));
}
function chartByFamily(): boolean {
  return typeof state !== "undefined" && state.chartGroup === "family";
}
function chartGroupSelections(): Map<string, boolean> {
  return chartByFamily() ? state.familySelections : state.sourceSelections;
}
/** What the chart and its legend count a record under: its model's family or its tool. */
function chartGroupOf(record: { provider: string; model: string }): string {
  return chartByFamily() ? modelFamily(record.model) : record.provider;
}
function chartGroupTotals(bucket: UsageDay): Record<string, ProviderTotals> {
  if (!chartByFamily()) return bucket.byProvider || {};
  const totals: Record<string, ProviderTotals> = {};
  for (const model of (bucket.byModel || []).flatMap((group) => group.models)) {
    const total = totals[modelFamily(model.model)] ??= { costUsd: 0, totalTokens: 0, missingPricing: false };
    total.costUsd += model.costUsd;
    total.totalTokens += model.totalTokens || 0;
    total.missingPricing = Boolean(total.missingPricing || model.missingPricing);
  }
  return totals;
}
function updateChartGroupControls(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-chart-group]").forEach((button) => {
    const active = (button.dataset.chartGroup === "family") === chartByFamily();
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}
let settingsUsageSourceLabels: Record<string, string> = {};
const usageSourceColors: Record<string, string> = { codex: "mint", opencode: "violet", hermes: "yellow", antigravity: "antigravity", claude: "claude", gemini: "gemini", "gemini-cli": "gemini", openrouter: "teal", ollama: "neutral", grok: "grok", cursor: "cursor", shared: "neutral" };
const usageColorPalette = ["mint", "violet", "neutral", "rose", "yellow", "teal"] as const;
// Mirrors the --<token> custom properties in styles.css so defaults can seed <input type="color">.
const colorTokenHex: Record<string, string> = { mint: "#a8f2cf", violet: "#c7b8ff", neutral: "#aeb8b2", rose: "#ed9dcc", yellow: "#e6d477", teal: "#66c9bf", claude: "#e8a285", antigravity: "#8ab4f8", gemini: "#9fa8f5", grok: "#dfe3ea", cursor: "#c3e88d", orange: "#f4b67e", blue: "#8ac9f7", coral: "#f08a8a", indigo: "#6f86dd", olive: "#93ad4e", plum: "#a97fd0" };
// User color overrides by canonical tool id, previewed live and persisted separately.
let toolColors: Record<string, string> = {};
// Quota providers and usage sources of one tool share a canonical id and color.
function toolId(id: string): string {
  return id === "opencode-go" ? "opencode" : id === "gemini-cli" ? "gemini" : id;
}
function usageSourceName(id: string): string {
  if (id.startsWith(familyPrefix)) return familyInfo(id)?.name ?? usageSourceName(id.slice(familyPrefix.length));
  return settingsUsageSourceLabels[id] || (typeof state !== "undefined" ? state.dashboard?.usage?.sourceLabels?.[id] : "") || (Object.hasOwn(usageSourceNames, id) ? usageSourceNames[id] : "") || id.split(/[-_.~\s]+/).filter(Boolean).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ") || id;
}
function usageSourceColor(id: string): string {
  if (id.startsWith(familyPrefix)) {
    const tool = familyTool(id);
    if (tool) return usageSourceColor(tool);
    if (id === otherFamily) return "neutral";
    // By company, so its families match. The "20:" gives the nine companies with the most used families nine colors.
    return makerColorPalette[stableHash(`20:${familyInfo(id)?.maker ?? id}`) % makerColorPalette.length];
  }
  if (Object.hasOwn(usageSourceColors, id)) return usageSourceColors[id];
  return usageColorPalette[stableHash(id) % usageColorPalette.length];
}
/** FNV-1a keeps the color of an unknown ID stable without depending on source list order. */
function stableHash(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  return hash >>> 0;
}
function defaultToolHex(id: string): string {
  const inherited = familyTool(id);
  if (inherited) return toolColors[inherited] ?? defaultToolHex(inherited);
  return colorTokenHex[usageSourceColor(toolId(id))] || colorTokenHex.neutral;
}
function toolColorValue(id: string): string {
  const tool = toolId(id);
  const inherited = familyTool(id);
  if (inherited && !Object.hasOwn(toolColors, tool)) return toolColorValue(inherited);
  return Object.hasOwn(toolColors, tool) ? toolColors[tool] : `var(--${usageSourceColor(tool)})`;
}
function applyToolColors(ids?: Iterable<string>): void {
  const only = ids ? new Set(ids) : null;
  document.querySelectorAll<HTMLElement>("[data-tool]").forEach((item) => { if (!only || only.has(item.dataset.tool!) || only.has(familyTool(item.dataset.tool!) ?? "")) item.style.setProperty("--tool-color", toolColorValue(item.dataset.tool!)); });
}
// Brand assets from https://selfh.st/icons/ and https://thesvg.org/.
// Sources, licenses, and modifications are recorded in icons/ATTRIBUTION.md.
const sourceIcons: Record<string, string> = { claude: "claude", codex: "openai", openrouter: "openrouter", ollama: "ollama", hermes: "hermes", antigravity: "antigravity", gemini: "gemini", "gemini-cli": "gemini", opencode: "opencode", "opencode-go": "opencode", grok: "grok", cursor: "cursor" };
let labelIcons: Record<string, string> = {};
let configuredLabelNames: Record<string, string> = {};
const builtInIconSources: Record<string, string> = { claude: "selfh.st: claude", openai: "selfh.st: openai-light", openrouter: "selfh.st: openrouter-light", ollama: "selfh.st: ollama", hermes: "theSVG: nousresearch-hermes/default", antigravity: "theSVG: google-antigravity/default", gemini: "theSVG: google-gemini/default", opencode: "theSVG: opencode/default", grok: "selfh.st: grok-light", cursor: "theSVG: cursor/default" };
let iconRevisions: Record<string, string> = {};
const makerLogoPrefix = "maker-";
const noLogos: Record<string, string> = {};
/** The companies the server has a models.dev logo of, with the logo's revision. */
function makerLogos(): Record<string, string> {
  return (typeof state !== "undefined" ? state.dashboard?.usage?.makerLogos : undefined) ?? noLogos;
}
function familyIcon(id: string): string | undefined {
  if (Object.hasOwn(familyIcons, id)) return familyIcons[id];
  const maker = familyInfo(id)?.maker;
  if (!maker) return undefined;
  if (Object.hasOwn(makerIcons, maker)) return makerIcons[maker];
  return Object.hasOwn(makerLogos(), maker) ? `${makerLogoPrefix}${maker}` : undefined;
}
function hasSourceIcon(id: string): boolean {
  return Object.hasOwn(sourceIcons, id) || Boolean(familyIcon(id)) || Boolean(labelIcons[id] && iconRevisions[`selfhst-${labelIcons[id]}`]);
}
function sourceIconUrl(icon: string): string {
  const revision = icon.startsWith(makerLogoPrefix) ? makerLogos()[icon.slice(makerLogoPrefix.length)] : iconRevisions[icon];
  return `/icons/${icon}.svg${revision ? `?v=${revision}` : ""}`;
}
/** The company logos loaded so far, as CSS images by address. */
const makerLogoMasks = new Map<string, string>();
const makerLogoLoads = new Set<string>();
/** Addresses whose logo is an older one from the offline copy. It is shown, and asked for again. */
const oldMakerLogos = new Set<string>();
/**
 * Loads a company logo once for all the places that show it. A company logo is a shape filled with the family's color,
 * and a page is not told when such a shape fails to load, so each place has the square until the logo is here.
 */
function loadMakerLogo(icon: string): void {
  const url = sourceIconUrl(icon);
  if (makerLogoMasks.has(url) && !oldMakerLogos.has(url) || makerLogoLoads.has(url)) return;
  makerLogoLoads.add(url);
  const revision = makerLogos()[icon.slice(makerLogoPrefix.length)];
  void (async () => {
    try {
      const response = await fetch(url);
      if (!response.ok) return;
      const image = new Image();
      image.src = `data:image/svg+xml,${encodeURIComponent(await response.text())}`;
      // Rejects what the browser cannot draw, such as the sign-in page of a proxy.
      await image.decode();
      const mask = `url("${image.src}")`;
      makerLogoMasks.set(url, mask);
      const etag = response.headers.get("etag");
      if (etag && !etag.includes(revision)) oldMakerLogos.add(url); else oldMakerLogos.delete(url);
      // A newer logo can have come in meanwhile.
      if (sourceIconUrl(icon) !== url) return;
      document.querySelectorAll<HTMLElement>("[data-logo]").forEach((logo) => {
        if (logo.dataset.logo !== icon) return;
        logo.style.maskImage = mask;
        logo.closest(".source-icon")?.classList.remove("icon-failed");
      });
    } catch { /* The square stays. The next time the logo is drawn, or the page comes back into view, it is tried again. */
    } finally { makerLogoLoads.delete(url); }
  })();
}
function sourceIcon(id: string, size = 14, tooltip = false): string {
  const tool = `data-tool="${escapeHtml(toolId(id))}" style="--tool-color:${toolColorValue(id)}"`;
  const swatch = tooltip ? `<i class="tooltip-harness-dot" ${tool}></i>` : `<span class="legend-key" ${tool}></span>`;
  const icon = Object.hasOwn(sourceIcons, id) ? sourceIcons[id] : familyIcon(id) ?? (labelIcons[id] && iconRevisions[`selfhst-${labelIcons[id]}`] ? `selfhst-${labelIcons[id]}` : undefined);
  if (!icon) return swatch;
  const open = (failed: boolean): string => `<span class="source-icon${size === 20 ? " source-icon-large" : ""}${failed ? " icon-failed" : ""}" aria-hidden="true"><span class="icon-fallback">${swatch}</span>`;
  if (icon.startsWith(makerLogoPrefix)) {
    loadMakerLogo(icon);
    const mask = makerLogoMasks.get(sourceIconUrl(icon));
    return `${open(!mask)}<i class="icon-tinted" data-logo="${escapeHtml(icon)}" ${tool.slice(0, -1)}${mask ? `;mask-image:${escapeHtml(mask)}` : ""}"></i></span>`;
  }
  return `${open(false)}<img data-icon="${icon}" src="${sourceIconUrl(icon)}" width="${size}" height="${size}" alt="" /></span>`;
}
// Quota rows (see quotaRow): kept outside the renderer so the renderer can be evaluated more than once in tests.
const QUOTA_COLUMNS: QuotaColumn[] = ["short", "weekly", "other"];
const QUOTA_COLUMN_TITLES: Record<QuotaColumn, string> = { short: "Short window", weekly: "Weekly", other: "Other" };
/** Usage limit resets that expire within this long are highlighted. */
const RESET_EXPIRY_WARNING_MS = 72 * 3_600_000;
/** A month-to-date spend rate is too noisy to project from before this much of the month has passed. */
const MONTH_PROJECTION_GRACE_MS = 3 * 86_400_000;
/** How far a window's use may run from its elapsed share, in percentage points, and still count as on pace. */
const PACE_TOLERANCE = 5;
type QuotaPace = "ahead" | "on" | "under";
const PACE_TEXT: Record<QuotaPace, { title: string; detail: string }> = {
  ahead: { title: "Ahead of pace", detail: "Spending faster than the window elapses" },
  on: { title: "On pace", detail: "Spending in step with the window" },
  under: { title: "Under pace", detail: "Headroom left for the rest of the window" },
};
// Lucide's trending-up, gauge and trending-down, as T3 Code uses for the same three states.
const PACE_ICON_PATHS: Record<QuotaPace, string> = {
  ahead: `<path d="M16 7h6v6"/><path d="m22 7-8.5 8.5-5-5L2 17"/>`,
  on: `<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>`,
  under: `<path d="M16 17h6v-6"/><path d="m22 17-8.5-8.5-5 5L2 7"/>`,
};
const REFRESH_ICON = `<svg class="refresh-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.1 6.1A8 8 0 0 1 20 12M4 12a8 8 0 0 0 13.9 5.9"/></svg>`;
const CHEVRON_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>`;

let providerOrder = ["codex", "openrouter", "opencode-go", "ollama", "claude", "grok", "antigravity"];
type UsageSourceConfig = { enabled: boolean };
const HOT_USAGE_POLL_INTERVAL_MS = 5_000;
const HOT_USAGE_RETRY_GRACE_PERIOD_MS = 15_000;
/** Room for a hot run whose online attempt times out (2 minutes by default) before it falls back to cached pricing. */
const HOT_USAGE_POLL_TIMEOUT_MS = 4 * 60 * 1000;
/** A usage request of a refresh that gets no answer in this time is abandoned, so a hung request cannot stall it. */
const USAGE_REQUEST_TIMEOUT_MS = 20_000;
let activeChartTooltip: { anchor: HTMLElement; tooltip: HTMLElement } | null = null;
/** `seen`: the control has been in the window while its tooltip was open. Keyboard focus can open one before the page has
 * scrolled to its control. */
let activeQuotaTooltip: { anchor: HTMLElement; tooltip: HTMLElement; seen?: boolean } | null = null;
// Set while a redraw puts focus back, so a tooltip the user had dismissed does not reopen by itself.
let suppressQuotaTooltipFocus = false;
/** A focused control whose open tooltip a hover on another control replaced; it comes back once that hover ends. */
let replacedQuotaTooltipAnchor: HTMLElement | null = null;
// Opens a bound tooltip without a pointer or focus event, so a redraw can bring back one the user was reading.
const quotaTooltipOpeners = new WeakMap<HTMLElement, () => void>();
let activeHostStatusPopover: { anchor: HTMLButtonElement; popover: HTMLElement } | null = null;
let activeDetailsTrigger: HTMLButtonElement | null = null;
let activeModelDetails: { model: string; provider: string } | null = null;
type HotUsageBaseline = Map<string, { generatedAt: number; error: string | null }>;
let hotUsagePoller: { timer: number; startedAt: number; baseline: HotUsageBaseline; targetHostIds: Set<string>; retryGraceHostIds: Set<string>; requestInFlight: boolean; request: AbortController | null } | null = null;
let activeRefreshes = 0;
/** True until the page's first dashboard load settles. A refresh then waits for it instead of starting a second load. */
let firstDashboardLoadPending = true;
let activeRefreshButton: string | null = null;
let completedRefreshButton: string | null = null;
let refreshCompletionTimer: number | null = null;
/** Quotas older than this turn the Refresh all icon yellow. */
const STALE_REFRESH_MS = 60 * 60_000;
/** How long a touch must rest on Refresh all to open its popup instead of refreshing. */
const REFRESH_LONG_PRESS_MS = 500;
/** How long after a long press's touch ends its context menu still belongs to it (Windows sends it on release). */
const REFRESH_LONG_PRESS_MENU_GRACE_MS = 1_000;

function positionChartTooltip(anchor: HTMLElement, tooltip: HTMLElement): void {
  const margin = 8;
  const gap = 10;
  tooltip.style.position = "fixed";
  tooltip.style.visibility = "hidden";

  const anchorRect = anchor.getBoundingClientRect();
  const tooltipRect = tooltip.getBoundingClientRect();
  const maxLeft = Math.max(margin, window.innerWidth - tooltipRect.width - margin);
  const centeredLeft = anchorRect.left + (anchorRect.width - tooltipRect.width) / 2;
  const left = Math.min(Math.max(centeredLeft, margin), maxLeft);
  const aboveTop = anchorRect.top - tooltipRect.height - gap;
  const belowTop = anchorRect.bottom + gap;
  const maxTop = Math.max(margin, window.innerHeight - tooltipRect.height - margin);
  const top = aboveTop >= margin ? aboveTop : belowTop <= maxTop ? belowTop : maxTop;

  tooltip.style.left = `${Math.round(left)}px`;
  tooltip.style.top = `${Math.round(top)}px`;
  tooltip.style.bottom = "auto";
  tooltip.style.transform = "none";
  tooltip.style.visibility = "visible";
}

/** How far above or below the average line, in pixels, the pointer still counts as being on it. */
const AVERAGE_LINE_HOVER_PX = 6;
/** The width the average line is drawn with in styles.css. */
const AVERAGE_LINE_WIDTH_PX = 2;
/** Where the mouse is while it is over the usage chart. */
let chartPointer: { x: number; y: number } | null = null;

/** The average line's height on the screen at `x`, and the point of the line nearest to it. The points are evenly
 * spaced, one over each bar. Null beside the line's ends. */
function averageLineAt(points: ArrayLike<HTMLElement>, x: number): { y: number; point: HTMLElement } | null {
  if (points.length < 2) return null;
  const center = (point: HTMLElement) => {
    const rect = point.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  const last = points.length - 1;
  const [startX, endX] = [center(points[0]).x, center(points[last]).x];
  if (!(endX > startX) || x < startX - AVERAGE_LINE_HOVER_PX || x > endX + AVERAGE_LINE_HOVER_PX) return null;
  const position = Math.min(last, Math.max(0, (x - startX) / (endX - startX) * last));
  const before = Math.floor(position);
  const from = center(points[before]).y;
  const to = center(points[Math.ceil(position)]).y;
  return { y: from + (to - from) * (position - before), point: points[Math.round(position)] };
}

/** Whether the pointer, over `hit`, is on the average line. A bar that the line's hover area covers almost completely
 * comes first, or its own tooltip could never open. On a segment that reaches no more than a pixel out of the area,
 * where a mouse may never land, only the drawn line itself counts, so the rest of the segment can still name its source. */
function pointsAtAverageLine(lineY: number, hit: Element, pointerY: number): boolean {
  const distance = Math.abs(pointerY - lineY);
  if (distance > AVERAGE_LINE_HOVER_PX) return false;
  // How far an element reaches outside the hover area, above or below it.
  const reach = (element: Element) => {
    const box = element.getBoundingClientRect();
    return Math.max(lineY - AVERAGE_LINE_HOVER_PX - box.top, box.bottom - lineY - AVERAGE_LINE_HOVER_PX);
  };
  const bar = hit.closest(".chart-stack");
  if (bar && reach(bar) < AVERAGE_LINE_HOVER_PX) return false;
  const segment = hit.closest(".chart-segment");
  return !segment || reach(segment) > 1 || distance <= AVERAGE_LINE_WIDTH_PX / 2;
}

/** Shows the tooltip of the average line's nearest point while the mouse is on the line, and otherwise hides it. The line itself takes no
 * pointer events, so the bars under it stay clickable; this compares the mouse's position with the line's instead. It
 * also runs when the chart moves or is redrawn under a mouse that stays still. */
function updateAverageLineTooltip(chart: HTMLElement): void {
  const hit = chartPointer && document.elementFromPoint(chartPointer.x, chartPointer.y);
  const line = chartPointer && hit && chart.contains(hit) ? averageLineAt(chart.querySelectorAll<HTMLElement>(".chart-average-point"), chartPointer.x) : null;
  const point = chartPointer && line && pointsAtAverageLine(line.y, hit!, chartPointer.y) ? line.point : null;
  const activePoint = chart.querySelector<HTMLElement>(".chart-average-point.active");
  if (activePoint !== point) activePoint?.classList.remove("active");
  const tooltip = point?.querySelector<HTMLElement>(".chart-tooltip");
  if (point && tooltip) {
    chart.classList.add("average-hover");
    point.classList.add("active");
    activeChartTooltip = { anchor: point, tooltip };
    positionChartTooltip(point, tooltip);
    return;
  }
  if (!chart.classList.contains("average-hover")) return;
  chart.classList.remove("average-hover");
  activeChartTooltip = null;
  // The bar's own tooltip was hidden, so it could not be measured when the pointer entered the bar.
  const segment = hit && chart.contains(hit) ? hit.closest<HTMLElement>(".chart-segment") : null;
  const segmentTooltip = segment?.querySelector<HTMLElement>(".chart-tooltip");
  if (!segment || !segmentTooltip) return;
  activeChartTooltip = { anchor: segment, tooltip: segmentTooltip };
  positionChartTooltip(segment, segmentTooltip);
}

function bindChartTooltips(chart: HTMLElement): void {
  // The chart element outlives each redraw, so these replace the last redraw's handlers instead of adding to them.
  const followPointer = (event: PointerEvent) => {
    chartPointer = event.pointerType === "mouse" ? { x: event.clientX, y: event.clientY } : null;
    updateAverageLineTooltip(chart);
  };
  // A scroll or a closing dialog can put the chart under a still mouse, which then enters it without moving.
  chart.onpointerenter = followPointer;
  chart.onpointermove = followPointer;
  chart.onpointerleave = () => {
    chartPointer = null;
    updateAverageLineTooltip(chart);
  };
  updateAverageLineTooltip(chart);
  chart.querySelectorAll<HTMLElement>(".chart-segment").forEach((segment) => {
    const tooltip = segment.querySelector<HTMLElement>(".chart-tooltip");
    if (!tooltip) return;
    segment.addEventListener("pointerenter", () => {
      // The average line's tooltip is open in place of this one.
      if (chart.classList.contains("average-hover")) return;
      activeChartTooltip = { anchor: segment, tooltip };
      positionChartTooltip(segment, tooltip);
    });
    segment.addEventListener("pointerleave", () => {
      if (activeChartTooltip?.tooltip === tooltip) activeChartTooltip = null;
    });
  });
}

function positionQuotaTooltip(anchor: HTMLElement, tooltip: HTMLElement): void {
  const margin = 8;
  const gap = 10;
  tooltip.classList.add("is-positioned");
  tooltip.style.position = "fixed";
  tooltip.style.visibility = "hidden";
  // Moved to <body>, the tooltip no longer inherits its row's provider colour, which a ring tooltip's bar fills with.
  const accent = getComputedStyle(anchor).getPropertyValue("--accent").trim();
  if (accent) tooltip.style.setProperty("--accent", accent);
  else tooltip.style.removeProperty("--accent");

  // Clearing the cap to measure the tooltip's full height would drop its scroll position; a redraw keeps it.
  const scrollTop = tooltip.scrollTop;
  tooltip.style.maxHeight = "";
  const anchorRect = anchor.getBoundingClientRect();
  const tooltipRect = tooltip.getBoundingClientRect();
  const maxLeft = Math.max(margin, window.innerWidth - tooltipRect.width - margin);
  const centeredLeft = anchorRect.left + (anchorRect.width - tooltipRect.width) / 2;
  const left = Math.min(Math.max(centeredLeft, margin), maxLeft);
  // A scrolling tooltip that fits neither above nor below its anchor (Refresh usage with many hosts) is cut to the
  // larger side, so it never covers the anchor: a click on a covered button would land on the tooltip instead. One
  // that cannot scroll (a ring's reset details) is never cut, which would hide its last lines, and keeps the screen.
  const roomAbove = anchorRect.top - gap - margin;
  const roomBelow = window.innerHeight - anchorRect.bottom - gap - margin;
  let height = tooltipRect.height;
  const scrolls = /^(auto|scroll)$/.test(getComputedStyle(tooltip).overflowY);
  if (scrolls && height > roomAbove && height > roomBelow) {
    height = Math.max(0, Math.floor(Math.max(roomAbove, roomBelow)));
    tooltip.style.maxHeight = `${height}px`;
  }
  if (scrollTop) tooltip.scrollTop = scrollTop;
  const aboveTop = anchorRect.top - height - gap;
  const belowTop = anchorRect.bottom + gap;
  const maxTop = Math.max(margin, window.innerHeight - height - margin);
  const top = clearOfUpdateNotice(anchorRect, { left, top: aboveTop >= margin ? aboveTop : belowTop <= maxTop ? belowTop : maxTop, width: tooltipRect.width, height });
  if (activeQuotaTooltip?.tooltip === tooltip && quotaAnchorInWindow(anchor)) activeQuotaTooltip.seen = true;

  tooltip.style.left = `${Math.round(left)}px`;
  tooltip.style.top = `${Math.round(top)}px`;
  tooltip.style.bottom = "auto";
  tooltip.style.transform = "none";
  tooltip.style.visibility = "visible";
}

/** The top for a tooltip whose control sits under the update notice, such as the Build number on a phone: over the notice
 * instead of behind it, so both can be read and Reload stays free. It stays put where moving would cover its control. */
function clearOfUpdateNotice(anchor: { top: number }, box: { left: number; top: number; width: number; height: number }): number {
  const notice = document.getElementById("update-notice");
  if (!notice || notice.hidden) return box.top;
  const area = notice.getBoundingClientRect();
  const overlaps = box.left < area.right && box.left + box.width > area.left && box.top < area.bottom && box.top + box.height > area.top;
  const bottom = area.top - 10;
  const over = bottom - box.height;
  return overlaps && bottom <= anchor.top && over >= 8 ? over : box.top;
}

function clearQuotaTooltip(tooltip: HTMLElement): void {
  tooltip.classList.remove("is-positioned");
  tooltip.style.position = "";
  tooltip.style.visibility = "";
  tooltip.style.maxHeight = "";
  tooltip.style.left = "";
  tooltip.style.top = "";
  tooltip.style.bottom = "";
  tooltip.style.transform = "";
  tooltip.style.removeProperty("--accent");
}

function closeActiveQuotaTooltip(): void {
  if (!activeQuotaTooltip) return;
  const { anchor, tooltip } = activeQuotaTooltip;
  tooltip.hidden = true;
  clearQuotaTooltip(tooltip);
  if (tooltip.parentElement === document.body) anchor.appendChild(tooltip);
  activeQuotaTooltip = null;
}

/** What a mouse can point at to open a control's tooltip: the control, or for the Claude API credit's pill the amount
 * beside it too, as that is the larger thing to point at. */
function quotaHoverArea(anchor: HTMLElement): HTMLElement {
  return anchor.closest<HTMLElement>(".quota-row-note.has-pace") ?? anchor;
}

/** `focusVisibleOnly`: focus opens the tooltip, and keeps it open after the pointer leaves, only when the browser shows
 * a focus ring (keyboard focus), so clicking a button that does something else does not leave its tooltip up. */
function bindQuotaTooltipTrigger(anchor: HTMLElement, tooltip: HTMLElement, showOnClick = true, focusVisibleOnly = false): void {
  const holdsOpen = () => document.activeElement === anchor && (!focusVisibleOnly || anchor.matches(":focus-visible"));
  // Set by a press in the ring's cell until the click that follows it, or the close the release schedules.
  let pressedInCell = false;
  const show = () => {
    cancelHide();
    pressedInCell = false;
    const previous = activeQuotaTooltip;
    // Only a tooltip open on a focused control counts as replaced; one closed by Escape or a scroll stays closed. The
    // pointer coming back onto this same control keeps the record, so the replaced tooltip still returns afterwards.
    if (previous?.tooltip !== tooltip) replacedQuotaTooltipAnchor = previous && previous.anchor === document.activeElement ? previous.anchor : null;
    if (activeQuotaTooltip?.tooltip !== tooltip) closeActiveQuotaTooltip();
    if (tooltip.parentElement !== document.body) document.body.appendChild(tooltip);
    tooltip.hidden = false;
    activeQuotaTooltip = { anchor, tooltip };
    positionQuotaTooltip(anchor, tooltip);
  };
  let hideTimer: number | undefined;
  const cancelHide = () => { if (hideTimer !== undefined) window.clearTimeout(hideTimer); hideTimer = undefined; };
  const hide = () => {
    cancelHide();
    pressedInCell = false;
    // A close scheduled before the anchor took focus (Tab within the grace period) does not apply to it now.
    if (holdsOpen() || activeQuotaTooltip?.tooltip !== tooltip) return;
    closeActiveQuotaTooltip();
    // This hover took over from a focused control's open tooltip; once the pointer leaves, that tooltip shows again.
    const replaced = replacedQuotaTooltipAnchor;
    replacedQuotaTooltipAnchor = null;
    if (replaced && replaced === document.activeElement) quotaTooltipOpeners.get(replaced)?.();
  };
  // A short grace period lets the pointer cross the gap and stay on the tooltip to read it (WCAG 1.4.13).
  const hideSoon = () => { cancelHide(); hideTimer = window.setTimeout(hide, 200); };
  const hoverArea = quotaHoverArea(anchor);
  hoverArea.addEventListener("pointerenter", (event) => { if (event.pointerType !== "touch") { cancelHide(); show(); } });
  // While the anchor has focus (by Tab, a click or a tap) its tooltip stays when the pointer leaves; blurring, Escape or
  // a press elsewhere closes it.
  hoverArea.addEventListener("pointerleave", (event) => { if (event.pointerType !== "touch" && !holdsOpen()) hideSoon(); });
  tooltip.addEventListener("pointerenter", (event) => { if (event.pointerType !== "touch") cancelHide(); });
  tooltip.addEventListener("pointerleave", (event) => { if (event.pointerType !== "touch" && !holdsOpen()) hideSoon(); });
  // A press on the text beside a ring counts as a press on the ring: a hover's pending close does not cut in, and focus
  // leaving the ring for the text does not close the tooltip, before the click opens it again. A release that brings no
  // click into the cell, such as a drag out of it, closes the tooltip after the usual grace period unless the ring holds it.
  // A release on the tooltip leaves it to the tooltip's own pointerleave, as after a hover.
  anchor.closest(".quota-cell.has-ring")?.addEventListener("pointerdown", () => {
    cancelHide();
    pressedInCell = true;
    const released = () => {
      document.removeEventListener("pointerup", released);
      document.removeEventListener("pointercancel", released);
      if (!tooltip.matches?.(":hover")) hideSoon();
    };
    document.addEventListener("pointerup", released);
    document.addEventListener("pointercancel", released);
  });
  if (showOnClick) anchor.addEventListener("click", show);
  quotaTooltipOpeners.set(anchor, show);
  anchor.addEventListener("focus", () => { if (!suppressQuotaTooltipFocus && (!focusVisibleOnly || anchor.matches(":focus-visible"))) show(); });
  // Pressing on the tooltip's text moves focus off the chip; keep the tooltip while the pointer is on it.
  anchor.addEventListener("blur", () => { if (!pressedInCell && !tooltip.matches?.(":hover")) hide(); });
}

/** Whether a ring or tick is still in the quota list's visible area: its middle lies between the list's top and
 * bottom edges. */
function quotaAnchorInList(anchor: { top: number; bottom: number }, list: { top: number; bottom: number }): boolean {
  const middle = (anchor.top + anchor.bottom) / 2;
  return middle >= list.top && middle <= list.bottom;
}

/** Whether a control outside the quota list is in view: in the window, and not under the sticky top bar unless it is one
 * of the bar's own. */
function quotaAnchorInWindow(anchor: HTMLElement): boolean {
  const bar = anchor.closest(".topbar") ? null : document.querySelector(".topbar");
  return quotaAnchorInList(anchor.getBoundingClientRect(), { top: Math.max(0, bar?.getBoundingClientRect().bottom ?? 0), bottom: window.innerHeight });
}

function bindQuotaTooltipDismissal(): void {
  document.addEventListener("pointerdown", (event) => {
    // A press on the text beside an open ring counts as a press on the ring (the grid's click handler), so it stays open.
    const target = event.target as Node;
    const area = activeQuotaTooltip?.anchor.closest(".quota-cell.has-ring") ?? activeQuotaTooltip?.anchor;
    if (activeQuotaTooltip && !area?.contains(target) && !activeQuotaTooltip.tooltip.contains(target)) closeActiveQuotaTooltip();
  });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeActiveQuotaTooltip(); });
}

function bindQuotaTooltips(): void {
  document.querySelectorAll<HTMLElement>(".quota-now-marker, .quota-ring, .quota-reset-chip, .quota-pace, .quota-in-use").forEach((marker) => {
    const tooltip = marker.querySelector<HTMLElement>(".quota-now-tooltip");
    if (tooltip) bindQuotaTooltipTrigger(marker, tooltip);
  });
}

function positionHostStatusPopover(anchor: HTMLElement, popover: HTMLElement): void {
  const margin = 8;
  const gap = 10;
  popover.style.position = "fixed";
  popover.style.visibility = "hidden";

  const anchorRect = anchor.getBoundingClientRect();
  const popoverRect = popover.getBoundingClientRect();
  const maxLeft = Math.max(margin, window.innerWidth - popoverRect.width - margin);
  const left = Math.min(Math.max(anchorRect.left + (anchorRect.width - popoverRect.width) / 2, margin), maxLeft);
  const aboveTop = anchorRect.top - popoverRect.height - gap;
  const belowTop = anchorRect.bottom + gap;
  const maxTop = Math.max(margin, window.innerHeight - popoverRect.height - margin);
  const top = aboveTop >= margin ? aboveTop : belowTop <= maxTop ? belowTop : maxTop;

  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
  popover.style.visibility = "visible";
}

function closeHostStatusPopover(): void {
  if (!activeHostStatusPopover) return;
  activeHostStatusPopover.popover.hidden = true;
  activeHostStatusPopover.popover.style.position = "";
  activeHostStatusPopover.popover.style.left = "";
  activeHostStatusPopover.popover.style.top = "";
  activeHostStatusPopover.popover.style.visibility = "";
  activeHostStatusPopover.anchor.setAttribute("aria-expanded", "false");
  activeHostStatusPopover = null;
}

function toggleHostStatusPopover(anchor: HTMLButtonElement): void {
  if (activeHostStatusPopover?.anchor === anchor) {
    closeHostStatusPopover();
    return;
  }
  closeHostStatusPopover();
  const targetId = anchor.dataset.statusTarget;
  const popover = targetId ? document.getElementById(targetId) : null;
  if (!popover) return;
  popover.hidden = false;
  anchor.setAttribute("aria-expanded", "true");
  activeHostStatusPopover = { anchor, popover };
  positionHostStatusPopover(anchor, popover);
}

function money(value: number | null | undefined): string {
  if (!Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(value ?? 0);
}

function spend(value: number, missingPricing = false): string {
  return `${money(value)}${missingPricing && Number.isFinite(value) ? "+" : ""}`;
}

function modelSpend(model: ModelUsageItem): string {
  if (!model.missingPricing) return money(model.costUsd);
  return model.costUsd > 0 ? `${spend(model.costUsd, true)} · Pricing unavailable` : "Pricing unavailable";
}

function usagePresetLabel(range: string): string {
  return ({ today: "Today", "calendar-week": "This week", "calendar-month": "This month", "calendar-year": "This year", "relative-7": "Last 7 days", "relative-15": "Last 15 days", "relative-30": "Last 30 days", "relative-90": "Last 90 days", "relative-180": "Last 180 days", "relative-365": "Last 365 days" } as Record<string, string>)[range] || range;
}

function representationLabel(representation: ChartRepresentation): string {
  return ({ auto: "Auto", day: "Day", week: "Week", month: "Month" } as Record<ChartRepresentation, string>)[representation];
}

function defaultRepresentationForDays(days: number): ConcreteRepresentation {
  const safeDays = Math.max(1, Math.trunc(days) || 1);
  return safeDays > 90 ? "month" : safeDays > 30 ? "week" : "day";
}

function autoRepresentationForRange(range: string, days: number): ConcreteRepresentation {
  if (range === "today" || range === "calendar-week" || range === "calendar-month") return "day";
  if (range === "calendar-year") return "month";
  return defaultRepresentationForDays(days);
}

function activeRepresentation(): ConcreteRepresentation {
  return state.range === "today" || state.representation === "auto"
    ? autoRepresentationForRange(state.range, state.days)
    : state.representation;
}

function updateRepresentationControls(): void {
  const button = $("#representation-menu-button") as HTMLButtonElement | null;
  if (!button) return;
  const active = activeRepresentation();
  const selectedLabel = state.representation === "auto" ? `Auto · ${representationLabel(active)}` : representationLabel(active);
  const selectedValue = state.representation === "auto" ? "auto" : active;
  if (button.firstChild) button.firstChild.textContent = `${selectedLabel} `;
  button.setAttribute("aria-label", `View usage by ${selectedLabel.toLowerCase()}`);
  document.querySelectorAll<HTMLButtonElement>("[data-representation]").forEach((item) => {
    const value = item.dataset.representation as ChartRepresentation | undefined;
    item.classList.toggle("active", value === selectedValue);
    item.setAttribute("aria-checked", String(value === selectedValue));
    item.disabled = state.range === "today" && (value === "week" || value === "month");
  });
}

function localApiDate(value: string | undefined): Date | null {
  const match = value?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  // Use local noon so a DST transition at local midnight cannot move the
  // displayed calendar date to an adjacent day.
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
  return date.getFullYear() === Number(match[1]) && date.getMonth() === Number(match[2]) - 1 && date.getDate() === Number(match[3]) ? date : null;
}

function calendarDate(value: string | undefined): Date | null {
  const match = value?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  // Usage dates are server-local calendar dates, so group them at UTC noon.
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12));
  return date.getUTCFullYear() === Number(match[1]) && date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3]) ? date : null;
}

function usageRangeDayCount(from: string | undefined, to: string | undefined): number {
  const start = calendarDate(from);
  const end = calendarDate(to);
  if (!start || !end || start > end) return 0;
  return Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1;
}

/** How many days, weeks or months a range spans. A partial week or month counts as the fraction of it in the range. */
function usageRangePeriodCount(from: string | undefined, to: string | undefined, representation: ConcreteRepresentation): number {
  const days = usageRangeDayCount(from, to);
  if (representation === "day" || !days) return days;
  if (representation === "week") return days / 7;
  const monthIndex = (date: Date): number => date.getUTCFullYear() * 12 + date.getUTCMonth();
  const monthFraction = (date: Date): number => (date.getUTCDate() - 1) / new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  const start = calendarDate(from)!;
  const end = new Date(start.getTime() + days * 86_400_000);
  // Whole months apart from the fractions: added to a large month number, a fraction loses digits that decide a cent.
  return monthIndex(end) - monthIndex(start) + (monthFraction(end) - monthFraction(start));
}

/** The spend per day, week or month of the selected usage, or null when there is none to show: the range has to be
 * longer than one such period, and its usage complete. */
function usageAverage(usage: Usage, hosts: UsageHost[], selectedUsage: Usage, selectedHostIds: Set<string>, noHostsSelected: boolean, representation: ConcreteRepresentation): number | null {
  const periods = usageRangePeriodCount(usage.from, usage.to, representation);
  if (periods <= 1 || !Number.isFinite(selectedUsage.totalCostUsd)) return null;
  if (!usageRangeCoverage(usage, hosts, selectedHostIds, noHostsSelected).complete) return null;
  return selectedUsage.totalCostUsd / periods;
}

/** The average from the start of the range up to the end of each bucket. The last is `average`, the whole range's, as
 * summing in another order could round to another cent. Until the range covers one whole week or month, a point is the
 * spend so far: a day's spend projected to a full month would tower over the chart. */
function usageRunningAverages(from: string | undefined, buckets: UsageBucket[], representation: ConcreteRepresentation, average: number): Array<{ amount: number; soFar: boolean }> {
  let spent = 0;
  return buckets.map((bucket, index) => {
    spent += bucket.costUsd;
    const periods = usageRangePeriodCount(from, bucket.to, representation);
    if (index === buckets.length - 1) return { amount: average, soFar: false };
    return { amount: spent / Math.max(1, periods), soFar: periods < 1 };
  });
}

function usageAverageLabel(representation: ConcreteRepresentation): string {
  return { day: "Daily average", week: "Weekly average", month: "Monthly average" }[representation];
}

function isOpenRouterUsageSource(provider: string, usage: Usage): boolean {
  return /^openrouter-[a-f0-9]{24}$/.test(provider) || Boolean(usage.sourceLabels && Object.hasOwn(usage.sourceLabels, provider));
}

// Source completeness covers the range from where each source's stored history starts or, with lastDateOnly, just usage.to.
function usageRangeCoverage(usage: Usage, hosts: UsageHost[], selectedHostIds: Set<string>, noHostsSelected: boolean, lastDateOnly = false): { complete: boolean; sourcesComplete: boolean; usesSnapshotCoverage: boolean } {
  if (usage.providers?.length === 0 || noHostsSelected) return { complete: true, sourcesComplete: true, usesSnapshotCoverage: false };
  const selectedProviders = usage.providers;
  if (!selectedProviders) return { complete: !hosts.some((host) => selectedHostIds.has(host.hostId) && host.complete === false), sourcesComplete: true, usesSnapshotCoverage: true };
  const sourceById = new Map((usage.sources || []).map((source) => [source.provider, source]));
  // OpenRouter usage always belongs to the local host, so deselecting that host
  // leaves nothing to cover. Read the saved choice: selectedHostIds also omits
  // unusable hosts, which the viewer may not have deselected.
  const localHostDeselected = hosts.some((host) => host.local && state.hostSelections.get(host.hostId) === false);
  let usesSnapshotCoverage = false;
  for (const provider of selectedProviders) {
    const source = sourceById.get(provider);
    const openRouter = isOpenRouterUsageSource(provider, usage);
    if (openRouter && localHostDeselected) continue;
    const sourceComplete = (lastDateOnly ? source?.lastDateComplete : source?.completeSinceStart) ?? source?.complete;
    if (openRouter ? sourceComplete !== true : sourceComplete === false) return { complete: false, sourcesComplete: false, usesSnapshotCoverage };
    const needsSnapshots = source?.snapshotCoverage ?? (!openRouter && provider !== "cursor");
    if (needsSnapshots) usesSnapshotCoverage = true;
  }
  if (!usesSnapshotCoverage) return { complete: true, sourcesComplete: true, usesSnapshotCoverage: false };
  return { complete: !hosts.some((host) => selectedHostIds.has(host.hostId) && host.complete === false), sourcesComplete: true, usesSnapshotCoverage: true };
}

// Whether missing records establish zero usage. A healthy host vouches only for
// the ccusage snapshots it publishes, not for an OpenRouter or Cursor source.
function emptyUsageKnown(usage: Usage, hosts: UsageHost[], selectedHostIds: Set<string>, { lastDateOnly = false, everyHost = false } = {}): boolean {
  const { sourcesComplete, usesSnapshotCoverage } = usageRangeCoverage(usage, hosts, selectedHostIds, false, lastDateOnly);
  if (!sourcesComplete) return false;
  if (!usesSnapshotCoverage) return true;
  const selectedHosts = hosts.filter((host) => selectedHostIds.has(host.hostId));
  return everyHost ? selectedHosts.length > 0 && selectedHosts.every(hostHealthy) : selectedHosts.some(hostHealthy);
}

function compactUsageDateRange(from: string | undefined, to: string | undefined): string {
  const start = localApiDate(from);
  const end = localApiDate(to);
  if (!start || !end || start > end) return "—";
  // Day before month, as everywhere else: "1 – 14 Dec", "20 Nov – 14 Dec", "20 Dec 2025 – 14 Dec 2026".
  const thisYear = new Date().getFullYear();
  const year = start.getFullYear() !== thisYear || end.getFullYear() !== thisYear;
  const sameYear = start.getFullYear() === end.getFullYear();
  const sameMonth = sameYear && start.getMonth() === end.getMonth();
  const last = formatDay(end, { year });
  if (sameMonth && start.getDate() === end.getDate()) return last;
  return `${sameMonth ? start.getDate() : formatDay(start, { year: year && !sameYear })} – ${last}`;
}

function missingUsageDateRanges(dates: string[] = []): string[] {
  const sorted = [...new Set(dates)].filter((date) => calendarDate(date)).sort();
  const format = (date: string): string => formatCalendarDay(date);
  const ranges: string[] = [];
  for (let index = 0; index < sorted.length; index++) {
    const from = sorted[index];
    let to = from;
    while (index + 1 < sorted.length && sorted[index + 1] === shiftDate(to, 1)) to = sorted[++index];
    ranges.push(from === to ? format(from) : `${format(from)} to ${format(to)}`);
  }
  return ranges;
}

function missingUsageDetails(host: UsageHost): string {
  if ((host.disabledReason && host.severity !== "warning") || host.error || host.included === false || host.complete !== false) return "";
  const ranges = missingUsageDateRanges(host.missingDates);
  return ranges.length ? `<span class="usage-missing-dates"><span>Missing usage dates:</span>${ranges.map((range) => `<span>${escapeHtml(range)}</span>`).join("")}</span>` : "";
}

/** A day as the dashboard shows it, day before month: "14 Dec", "Mon, 14 Dec" with its weekday, and "Mon, 14 Dec 2025"
 * with its year. Names are English like the rest of the page, as some locales' parts read wrongly out of their own
 * order ("17 12" for Japanese). No zone means the browser's. */
function formatDay(date: Date, options: { weekday?: boolean; year?: boolean; timeZone?: string } = {}): string {
  const parts = dateFormatter({ weekday: "short", day: "numeric", month: "short", year: "numeric", ...(options.timeZone ? { timeZone: options.timeZone } : {}) }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${options.weekday ? `${part("weekday")}, ` : ""}${part("day")} ${part("month")}${options.year ? ` ${part("year")}` : ""}`;
}

/** An English formatter for these options, made once: a minute's redraw formats many times, and making one is slow. A
 * formatter keeps the zone it was made in, so at most once a minute the browser's zone is read again and a new zone
 * empties the cache: a tab left open across a zone change stops showing the old one. The zone's name is compared, not
 * its offset, as zones can share today's offset and differ on other dates (Denver and Phoenix in January). */
function dateFormatter(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const memo = dateFormatter.memo;
  const now = Date.now();
  if (!(Math.abs(now - memo.zoneReadAt) < 60_000)) {
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zone !== memo.zone) {
      memo.cache.clear();
      memo.clears += 1;
    }
    memo.zone = zone;
    memo.zoneReadAt = now;
  }
  const key = JSON.stringify(options);
  let formatter = memo.cache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", options);
    // One made between zone reads may be in a newer zone than the cache. The cache then starts over in that zone, so
    // every cached formatter without a zone of its own is always in memo.zone, and a change back is noticed.
    const zone = options.timeZone ? memo.zone : formatter.resolvedOptions().timeZone;
    if (zone !== memo.zone) {
      memo.cache.clear();
      memo.clears += 1;
      memo.zone = zone;
      memo.zoneReadAt = now;
    }
    memo.cache.set(key, formatter);
  }
  return formatter;
}
// A property rather than a const beside it, so the tests can load this code more than once into one context.
// `clears` counts the times the cache started over, so a caller can tell a zone change happened while it formatted.
dateFormatter.memo = { cache: new Map<string, Intl.DateTimeFormat>(), zone: "", zoneReadAt: -Infinity, clears: 0 };

/** The browser-local calendar day a time falls on, as a count of days, so two times compare by day. */
function localDayNumber(date: Date): number {
  const parts = dateFormatter({ year: "numeric", month: "numeric", day: "numeric" }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((item) => item.type === type)?.value);
  return Date.UTC(value("year"), value("month") - 1, value("day")) / 86_400_000;
}

/** A usage calendar date ("2026-12-14") as "Mon, 14 Dec", or "14 Dec" without its weekday, with the year when it is
 * not this year. Anything else, or a browser that cannot format dates, gets the text back as it is. */
function formatCalendarDay(value: string, weekday = true): string {
  const date = calendarDate(value);
  if (!date) return value;
  try {
    return formatDay(date, { weekday, year: date.getUTCFullYear() !== new Date().getFullYear(), timeZone: "UTC" });
  } catch {
    return value;
  }
}

/** Every time the dashboard shows, in one form: "Mon, 15 Dec, 14:00", or "02:00 PM" in 12-hour time. Yesterday, today
 * and tomorrow are named: "Today, 14:00". A time in another year than `now` adds it: "Fri, 21 Sep 2099, 13:34".
 * `short` leaves out the weekday, for places with little room: "15 Dec, 14:00". "unknown" when it is not a time. */
function formatDateTime(time: string | number | null | undefined, now = estimatedServerNow(), short = false): string {
  const clears = dateFormatter.memo.clears;
  const text = formatDateTimeOnce(time, now, short);
  // A zone change noticed partway through could pair one zone's clock with another's day. Formatting again then
  // uses only formatters made in the new zone.
  return dateFormatter.memo.clears === clears ? text : formatDateTimeOnce(time, now, short);
}

function formatDateTimeOnce(time: string | number | null | undefined, now: number, short: boolean): string {
  const timestamp = typeof time === "string" ? Date.parse(time) : time ?? NaN;
  if (!Number.isFinite(timestamp)) return "unknown";
  const date = new Date(timestamp);
  // An hour cycle rather than hour12, which in some engines shows midnight as "24:00".
  const clock = dateFormatter({ hour: "2-digit", minute: "2-digit", hourCycle: state.hour12 ? "h12" : "h23" }).format(date);
  const days = localDayNumber(date) - localDayNumber(new Date(now));
  if (Math.abs(days) <= 1) return `${days < 0 ? "Yesterday" : days > 0 ? "Tomorrow" : "Today"}, ${clock}`;
  const year = (at: Date) => dateFormatter({ year: "numeric" }).format(at);
  return `${formatDay(date, { weekday: !short, year: year(date) !== year(new Date(now)) })}, ${clock}`;
}

/** A time still ahead with how long is left: "Mon, 15 Dec, 14:00 (1d 01h to go)". A time already past has no count. */
function formatTimeLeft(time: string | number | null | undefined, now = estimatedServerNow()): string {
  const timestamp = typeof time === "string" ? Date.parse(time) : time ?? NaN;
  const date = formatDateTime(timestamp, now);
  return Number.isFinite(timestamp) && timestamp > now ? `${date} (${compactDuration(timestamp - now)} to go)` : date;
}

/** A time with how far it is from now either way, for the tooltip of a place that shows it short: "Mon, 15 Dec, 14:00
 * (1d 01h to go)" or "Today, 09:12 (3h 10m ago)". */
function formatTimeRelative(time: string | number | null | undefined, now = estimatedServerNow()): string {
  const timestamp = typeof time === "string" ? Date.parse(time) : time ?? NaN;
  if (!Number.isFinite(timestamp) || timestamp > now) return formatTimeLeft(timestamp, now);
  return `${formatDateTime(timestamp, now)} (${compactDuration(now - timestamp)} ago)`;
}

/** The usage chart's scale: the smallest round step that covers `highest` in at most five intervals, and its labels
 * from the top down. Steps are counted in cents, so they add up exactly. */
function usageAxis(highest: number): { max: number; intervals: number; labels: string[] } {
  // Amounts too large to count in cents, over $90 trillion, get no scale.
  if (!(highest > 0) || highest * 100 > Number.MAX_SAFE_INTEGER) return { max: 0, intervals: 4, labels: [] };
  const intervalsOf = (step: number) => Math.max(1, Math.ceil(highest * 100 / step - 1e-9));
  let step = 1;
  for (let power = 1; ; power *= 10) {
    // Steps of 1, 2.5 and 5, then ten times those. A 2.5 step stops at four intervals, so amounts over $10 use
    // multiples of $5 and amounts over $100 multiples of $50. Half a cent cannot be shown, so 2 cents replaces 2.5.
    const steps: Array<[number, number]> = [[power, 5], power === 1 ? [2, 5] : [2.5 * power, 4], [5 * power, 5]];
    const fit = steps.find(([size, limit]) => intervalsOf(size) <= limit);
    if (fit) { step = fit[0]; break; }
  }
  const intervals = intervalsOf(step);
  const digits = step % 100 === 0 ? 0 : 2;
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits });
  return { max: intervals * step / 100, intervals, labels: Array.from({ length: intervals + 1 }, (_, index) => format.format((intervals - index) * step / 100)) };
}

function formatTokens(value: number | null | undefined): string {
  return (value || 0).toLocaleString();
}

function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "not fetched";
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return minutes < 1 ? "just now" : `${minutes}m ago`;
}

function sampleServerClock(iso: unknown): void {
  const time = typeof iso === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(iso) ? Date.parse(iso) : NaN;
  state.serverClock = Number.isFinite(time) ? { time, monotonic: performance.now(), wall: Date.now() } : undefined;
}

function estimatedServerNow(): number {
  const anchor = state.serverClock;
  return anchor ? anchor.time + Math.max(0, performance.now() - anchor.monotonic) : Date.now();
}

/** Whether the browser's clock and the monotonic clock have parted by over a minute since the server's time was
 * sampled. Some browsers stop performance.now() while the computer sleeps, which leaves the estimate behind by the
 * whole sleep; a browser clock that was changed looks the same, and only the server can tell the two apart. */
function serverClockDrifted(): boolean {
  const anchor = state.serverClock;
  return Boolean(anchor) && Math.abs((Date.now() - anchor!.wall) - (performance.now() - anchor!.monotonic)) > 60_000;
}

/** After a sleep, asks the server for its time again, so Refresh usage cannot stay green on a stalled estimate. The
 * time endpoint answers at once, so slow usage pricing cannot hold the clock back. A sample newer than the stalled one
 * wins over a late answer. A refresh in progress samples the clock anyway. One ask at a time, within the usual usage
 * deadline; a failure (often a network still waking) leaves the stalled sample, so the next tick asks again. */
function resyncServerClock(): void {
  const anchor = state.serverClock;
  if (!anchor || anchor.resyncing || !serverClockDrifted() || !state.dashboard || hotUsagePoller || activeRefreshes > 0) return;
  anchor.resyncing = true;
  const noteVersion = askServerVersion();
  void fetch("/api/v1/time", { signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS) })
    .then((response) => response.ok ? response.json() as Promise<{ version?: unknown; serverNow?: unknown }> : null)
    .then((data) => {
      if (!data || state.serverClock !== anchor) return;
      sampleServerClock(data.serverNow);
      noteVersion(data.version);
      renderRefreshFreshness();
      if (state.serverClock) reloadUsageAfterSleep(state.serverClock);
    })
    .catch(() => undefined)
    .finally(() => { anchor.resyncing = false; });
}

/** The hosts' run times shown are as old as the sleep, so with the clock right the usage is loaded again quietly, and a
 * run made meanwhile shows. The answer is written only if nothing changed meanwhile: the same period is chosen, no
 * refresh is under way, and no other load has sampled the clock since (every load does), so it cannot replace newer
 * usage or another period's. A failure is left to the next refresh. */
function reloadUsageAfterSleep(sample: NonNullable<AppState["serverClock"]>): void {
  const query = usageQuery();
  const noteVersion = askServerVersion();
  void fetch(`/api/v1/usage?${query}`, { signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS) })
    .then((response) => response.ok ? response.json() as Promise<UsageResponse> : null)
    .then((data) => {
      if (!data || !state.dashboard || state.serverClock !== sample || usageQuery() !== query || hotUsagePoller || activeRefreshes > 0) return;
      noteVersion(data.version);
      showUsageResponse(data);
    })
    .catch(() => undefined);
}

function timeUntil(iso: string | null | undefined, now = estimatedServerNow()): string {
  if (!iso) return "no reset reported";
  if (!Number.isFinite(Date.parse(iso))) return "reset time unavailable";
  return `resets ${formatTimeLeft(iso, now)}`;
}

function quotaValue(value: number | null | undefined, unit: string | null | undefined): string | null {
  if (!Number.isFinite(value)) return null;
  const formatted = (value ?? 0).toLocaleString("en-US", { maximumFractionDigits: 6 });
  return unit ? `${formatted} ${unit}` : formatted;
}

/** A window's start and reset as timestamps, from its start or else its length. Null when either is unknown. */
function quotaWindowSpan(window: QuotaWindow | undefined): { start: number; end: number } | null {
  const end = window?.resetAt ? Date.parse(window.resetAt) : NaN;
  const start = window?.windowStart ? Date.parse(window.windowStart)
    : window?.windowSeconds ? end - window.windowSeconds * 1000 : NaN;
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end } : null;
}

function quotaNowPosition(window: QuotaWindow | undefined, now = Date.now()): number | null {
  const span = quotaWindowSpan(window);
  if (!span || now < span.start || now > span.end) return null;
  return ((now - span.start) / (span.end - span.start)) * 100;
}

function formatHeaderRefresh(iso: string | null | undefined, now = Date.now()): string {
  return `Refreshed ${formatRefreshAge(iso, now)}`;
}

/** How long ago a time was, as "just now", "24m ago", "1h 5m ago" or "2d 4h ago", and "—" when it is not a time. */
function formatRefreshAge(iso: string | null | undefined, now = Date.now()): string {
  const timestamp = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(timestamp)) return "—";
  const minutes = Math.floor(Math.max(0, now - timestamp) / 60_000);
  if (minutes === 0) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const pad = (value: number) => String(value).padStart(2, "0");
  if (days > 0) return `${days}d ${pad(hours % 24)}h ago`;
  return `${hours}h ${pad(minutes % 60)}m ago`;
}

/** Both refresh buttons' icon colours and popups. */
function renderRefreshFreshness(): void {
  renderHeaderRefresh();
  renderUsageRefresh();
}

/** The Refresh all icon shows how old the quotas are: green within the hour, yellow after it. Its popup (hover, keyboard
 * focus or a long press) says how long ago and at what time; screen readers hear it as the button's description. */
function renderHeaderRefresh(): void {
  const button = document.getElementById("refresh-button");
  const tooltip = document.getElementById("refresh-freshness");
  if (!button || !tooltip) return;
  const refreshedAt = state.dashboard?.cache?.fetchedAt || state.dashboard?.serverNow;
  const timestamp = refreshedAt ? Date.parse(refreshedAt) : NaN;
  const known = Number.isFinite(timestamp);
  // One clock for the age and the time's day name, so "Refreshed 1d 02h ago" never sits beside "Today, …".
  const now = Date.now();
  const stale = known && now - timestamp > STALE_REFRESH_MS;
  button.classList.toggle("is-fresh", known && !stale);
  button.classList.toggle("is-stale", stale);
  // The parts are lines on screen only through CSS; the spaces between them (collapsed between the lines) keep the
  // button's description from running them together while the popup is hidden.
  // A refresh in progress, or one that is waiting on hosts or failed, adds its status (setRefreshButtonTitle).
  const status = button.dataset.status;
  tooltip.innerHTML = `${known
    ? `<strong>${escapeHtml(formatHeaderRefresh(refreshedAt, now))}</strong> <span>${escapeHtml(formatDateTime(refreshedAt, now))}</span>${stale ? " <span>Over an hour old</span>" : ""}`
    : "<strong>Refresh time unavailable</strong>"}${status ? ` <span>${escapeHtml(status)}</span>` : ""}`;
  if (activeQuotaTooltip?.tooltip === tooltip) positionQuotaTooltip(button, tooltip);
}

/** Refresh usage's icon and popup work like Refresh all's. Usage comes from several hosts, each with its own latest hot
 * run: the newest of the active hosts' runs sets the colour and the headline, and each host gets a line of its own,
 * newest first, with how long ago and when its run was, and why it may be behind. A run stamped more than a minute
 * ahead (a host with a fast clock, which the server also counts as stale) is not taken as the newest. Ages are
 * measured on the server's clock, which the hosts' run times are judged by, not the browser's. */
function renderUsageRefresh(): void {
  const button = document.getElementById("usage-refresh-button");
  const tooltip = document.getElementById("usage-refresh-freshness");
  if (!button || !tooltip) return;
  const runAt = (host: UsageHost) => host.generatedAt ? Date.parse(host.generatedAt) : NaN;
  const hosts = (state.dashboard?.usage?.hosts || []).filter((host) => host.active !== false)
    .sort((a, b) => (Number.isFinite(runAt(b)) ? runAt(b) : -Infinity) - (Number.isFinite(runAt(a)) ? runAt(a) : -Infinity) || a.hostId.localeCompare(b.hostId));
  const now = estimatedServerNow();
  const ahead = (host: UsageHost) => runAt(host) > now + 60_000;
  const newest = hosts.find((host) => Number.isFinite(runAt(host)) && !ahead(host));
  const refreshedAt = newest?.generatedAt;
  const known = Boolean(newest);
  const stale = known && now - runAt(newest!) > STALE_REFRESH_MS;
  button.classList.toggle("is-fresh", known && !stale);
  button.classList.toggle("is-stale", stale);
  const hostLine = (host: UsageHost) => {
    const when = Number.isFinite(runAt(host)) ? `${formatRefreshAge(host.generatedAt, now)} · ${formatDateTime(host.generatedAt, now)}` : "no run yet";
    // Age by the same hour as the icon, so a host's line never calls it old while the icon is green for it.
    const note = host.error ? "error" : host.unreachable ? "not reachable" : host.status === "offline" ? "offline"
      : !Number.isFinite(runAt(host)) ? "" : ahead(host) ? "clock ahead" : now - runAt(host) > STALE_REFRESH_MS ? "over an hour old" : "";
    return ` <span>${escapeHtml(`${host.hostId}: ${when}${note ? ` · ${note}` : ""}`)}</span>`;
  };
  const status = button.dataset.status;
  tooltip.innerHTML = `${known
    ? `<strong>${escapeHtml(formatHeaderRefresh(refreshedAt, now))}</strong> <span>${escapeHtml(formatDateTime(refreshedAt, now))}</span>${stale ? " <span>Over an hour old</span>" : ""}`
    : "<strong>Refresh time unavailable</strong>"}${hosts.map(hostLine).join("")}${status ? ` <span>${escapeHtml(status)}</span>` : ""}`;
  if (activeQuotaTooltip?.tooltip === tooltip) positionQuotaTooltip(button, tooltip);
}

/** A refresh button's popup opens on mouse hover and keyboard focus like the quota tooltips, and on a touch screen on a
 * long press, whose release then does not refresh. A click or tap refreshes and opens nothing. */
function bindRefreshTooltip(buttonId: string, tooltipId: string): void {
  const button = document.getElementById(buttonId) as HTMLButtonElement;
  const tooltip = document.getElementById(tooltipId) as HTMLElement;
  bindQuotaTooltipTrigger(button, tooltip, false, true);
  let timer: number | undefined;
  let longPressed = false;
  // The touch that may become a long press: where it started, and when it ended (lifted or cancelled), if it has.
  let touch: { x: number; y: number; endedAt: number | null } | null = null;
  const cancel = () => { if (timer !== undefined) window.clearTimeout(timer); timer = undefined; };
  const open = () => { cancel(); longPressed = true; quotaTooltipOpeners.get(button)?.(); };
  const ended = () => { if (touch) touch.endedAt = Date.now(); };
  button.addEventListener("pointerdown", (event) => {
    cancel();
    longPressed = false;
    touch = event.pointerType === "touch" ? { x: event.clientX, y: event.clientY, endedAt: null } : null;
    if (touch) timer = window.setTimeout(open, REFRESH_LONG_PRESS_MS);
  });
  // A finger that moves is scrolling, not pressing, and one that lifts before the popup opened has ended a tap; neither
  // is a long press when a context menu comes later. A finger lifting after a long press keeps the touch for a moment:
  // Windows sends the long press's context menu on release, and it must not open over the popup.
  button.addEventListener("pointermove", (event) => { if (touch && touch.endedAt === null && Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 10) { cancel(); touch = null; } });
  button.addEventListener("pointerup", () => { cancel(); if (longPressed) ended(); else touch = null; });
  // A cancelled touch is followed by no click, so nothing is left to swallow. The touch is kept for a moment: Chrome
  // can cancel it as it recognizes the long press, just before the context menu that opens the popup.
  button.addEventListener("pointercancel", () => { cancel(); longPressed = false; ended(); });
  // The context menu of a long press, while the finger is down (Android, sometimes before the timer fires) or as it
  // ends (Windows, on release), opens the popup instead. It ends the gesture, so a later context menu, such as one
  // asked for from the keyboard, is the browser's.
  button.addEventListener("contextmenu", (event) => {
    const current = touch;
    touch = null;
    if (!current || (current.endedAt !== null && Date.now() - current.endedAt > REFRESH_LONG_PRESS_MENU_GRACE_MS)) return;
    event.preventDefault();
    if (!longPressed) open();
  });
  // The release that ends a long press is not a tap. Capturing runs this before the refresh handler. A keyboard press
  // (a click with no pointer, detail 0) always refreshes, even if a long press left no click of its own behind. Either
  // way the gesture is over.
  button.addEventListener("click", (event) => {
    if (!longPressed) return;
    longPressed = false;
    touch = null;
    if (event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  // A click or key press that refreshes closes the popup: the button is disabled while it refreshes, so the pointer
  // leaving or focus moving on would not close it.
  button.addEventListener("click", () => { if (activeQuotaTooltip?.tooltip === tooltip) closeActiveQuotaTooltip(); });
  // A popup taller than the screen scrolls inside itself (Refresh usage with many hosts). It closes when focus leaves the
  // button, so from the keyboard the button's arrow, page and Home/End keys scroll it instead of the page.
  button.addEventListener("keydown", (event) => {
    if (activeQuotaTooltip?.tooltip !== tooltip || tooltip.scrollHeight <= tooltip.clientHeight) return;
    const page = Math.max(40, tooltip.clientHeight - 40);
    const steps: Record<string, number> = { ArrowDown: 40, ArrowUp: -40, PageDown: page, PageUp: -page, End: tooltip.scrollHeight, Home: -tooltip.scrollHeight };
    const step = steps[event.key];
    if (step === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    tooltip.scrollTop += step;
  });
}

/** A renewal or expiry with how long is left, or null when none is reported. */
function formatRenewalDate(iso: string | null | undefined, now: number): string | null {
  return iso && Number.isFinite(Date.parse(iso)) ? formatTimeLeft(iso, now) : null;
}

function formatPercent(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}

function remainingMoney(value: number): string {
  if (value > 0 && value < 0.01) return "<$0.01";
  if (value < 0 && value > -0.01) return "−<$0.01";
  return money(value);
}

type Quota = Dashboard["quotas"][string];
type QuotaColumn = "short" | "weekly" | "other";
/** A summary cell's content, placed in its preferred column when that column is free. */
type QuotaCell = { column: QuotaColumn; html: string; percent?: number | null; meter?: boolean };
/** How a cell draws its share: a ring in a row's summary, a horizontal bar in its expanded details. */
type QuotaVisual = "ring" | "bar";

/** `title` is the note in full when `text` shortens it. */
type QuotaStatusNote = { text: string; tone: "ok" | "warning" | "danger" | "muted"; title?: string };

/** A length of time as every countdown shows it: "12d", "1d 01h", "5h 03m", "42m" or "<1m". From a week on, the hours
 * are left out. */
function compactDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const remainder = minutes % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return days >= 7 ? `${days}d` : days > 0 ? `${days}d ${pad(hours)}h` : hours > 0 ? `${hours}h ${pad(remainder)}m` : minutes > 0 ? `${minutes}m` : "<1m";
}

/** Whether a window length is a nominal one; lengths worked out from period timestamps can be off by a little. */
function nearSeconds(seconds: number, nominal: number): boolean {
  return Math.abs(seconds - nominal) <= 3_600;
}

/** Which summary column a window belongs in, from its length when known and its name otherwise. */
function quotaColumn(window: QuotaWindow): QuotaColumn {
  const seconds = window.windowSeconds;
  if (seconds) return seconds <= 86_400 + 3_600 ? "short" : nearSeconds(seconds, 604_800) ? "weekly" : "other";
  const name = (window.name || "").toLowerCase();
  return /\b5.?h|five.hour|daily/.test(name) ? "short" : /week/.test(name) ? "weekly" : "other";
}

/** A window's name as a summary cell shows it: "5h" and "weekly" for plain windows, the model for scoped ones. */
function windowShortName(window: QuotaWindow): string {
  const name = window.name || "usage";
  const plain = Boolean(window.group) || /^(5-hour|weekly|monthly|daily)$/i.test(name);
  if (!plain) return name.replace(/\s*\(weekly\)$/i, " wk");
  const seconds = window.windowSeconds;
  if (seconds && nearSeconds(seconds, 18_000)) return "5h";
  if (seconds && nearSeconds(seconds, 86_400)) return "daily";
  if (seconds && nearSeconds(seconds, 604_800)) return "weekly";
  if (seconds && seconds >= 28 * 86_400 && seconds <= 31 * 86_400) return "monthly";
  return window.group ? name.slice(window.group.length).replace(/^\s*·\s*/, "").replace(/\s+limit$/i, "").toLowerCase() || name : name.toLowerCase();
}

/** A reset still ahead; a cached reading whose window has rolled over shows no countdown. */
function upcomingReset(window: QuotaWindow | undefined, now: number): string | null {
  return window?.resetAt && Date.parse(window.resetAt) > now ? window.resetAt : null;
}

/** An id part for each window that stays with the window when a refresh reorders them: its escaped name, its column
 * (short, weekly or other), and a count among windows alike in both. The column tells apart same-named windows such as
 * a 5-hour and a weekly Antigravity bucket, and unlike the raw length it does not change when a billing month runs 30
 * or 31 days. Only windows alike in name and column fall back to their order, since nothing else in the data separates
 * them. Escaping leaves no ":" or "~" in the name, so parts never run together. */
function windowIdParts(windows: QuotaWindow[]): string[] {
  const seen = new Map<string, number>();
  return windows.map((window) => {
    const identity = `${quotaIdPart(window.name || "")}~${quotaColumn(window)}`;
    const count = seen.get(identity) ?? 0;
    seen.set(identity, count + 1);
    return `${identity}~${count}`;
  });
}

/** Text made safe as one part of a meter id, or as an HTML id: each UTF-16 unit outside letters, digits and "-" becomes
 * "_", its hex code and "_". No ":" or "~" is left, different texts stay different, and unlike encodeURIComponent this
 * never throws, even on a lone surrogate in a provider's label. */
function quotaIdPart(text: string): string {
  return text.replace(/[^a-zA-Z0-9-]/g, (char) => `_${char.charCodeAt(0).toString(16)}_`);
}

/** The id of a ring's or tick's tooltip, made from the meter's id within the grid, so different meter ids never share a
 * tooltip id. */
function quotaTipId(kind: "ring" | "tick" | "pace" | "bar-pace", id: string): string {
  return `quota-${kind}-tip-${quotaIdPart(id)}`;
}

/** A share of a window elapsed as it is shown, rounded down to a tenth. The small allowance keeps a share that is a whole
 * tenth from showing a tenth short when floating point gives it as just under (59 of 1,000 seconds is 5.8999…%). */
function elapsedTenths(position: number): number {
  return Math.floor(position * 10 + 1e-6) / 10;
}

/** A bar's elapsed-time tick. `id` names it within the grid, like a ring's: it is the focus key that keeps focus and an
 * open tooltip across the minute redraw, and it links the tick to the tooltip lines that describe it. The tick's name
 * says which window it belongs to, so a row with several bars does not repeat one label. */
function quotaMarker(window: QuotaWindow, nowPosition: number | null, refreshedAt: string | undefined, id: string, now: number): string {
  if (nowPosition === null) return "";
  const elapsed = elapsedTenths(nowPosition);
  const tipId = quotaTipId("tick", id);
  return `<button class="quota-now-marker" style="left:${nowPosition}%" type="button" data-focus-key="${escapeHtml(`tick:${id}`)}" aria-label="${escapeHtml(`Time elapsed in ${window.name || "this window"}`)}" aria-describedby="${escapeHtml(`${tipId}-more`)}"><span class="quota-now-tooltip" id="${escapeHtml(tipId)}" role="tooltip" hidden><strong>Time elapsed</strong><span class="quota-tip-more" id="${escapeHtml(`${tipId}-more`)}"><span>${elapsed}% of window elapsed</span><span>Resets: ${escapeHtml(formatTimeLeft(window.resetAt, now))}</span><span>Snapshot: ${escapeHtml(formatDateTime(refreshedAt, now))}</span></span></span></button>`;
}

/** A display-only copy of a window's bar for a ring's tooltip: the same fill and elapsed tick, with no button or tooltip
 * of its own, since a button may not sit inside the ring's. It uses <b> and <i>, not <span>, because the tooltip resets
 * every span's size and background. The tooltip's text already gives the reading, so screen readers skip it. */
function quotaTipBar(percent: number, position: number | null): string {
  const tick = position === null ? "" : `<i class="quota-tip-bar-tick" style="left:${position}%"></i>`;
  return `<b class="quota-tip-bar" aria-hidden="true"><i class="quota-tip-bar-fill" style="width:${Math.min(Math.max(percent, 0), 100)}%"></i>${tick}</b>`;
}

function quotaBar(percent: number, window: QuotaWindow, now: number, refreshedAt: string | undefined, id: string): string {
  return `<div class="bar"><span style="width:${Math.min(Math.max(percent, 0), 100)}%"></span>${quotaMarker(window, quotaNowPosition(window, now), refreshedAt, id, now)}</div>`;
}

/** A ring for a row's summary: the arc is the share used, the outer tick how far the window has run, and the whole
 * percent sits in the middle, rounded down so a limit with anything left never reads as full. Hovering, focusing or
 * tapping it shows the exact reading. `id` names the ring within the grid: it is the focus key that keeps focus and an
 * open tooltip across the minute redraw, and it links the ring to its tooltip, which moves to <body> while shown. */
function quotaRing(percent: number, window: QuotaWindow, now: number, refreshedAt: string | undefined, text: { id: string; title: string; used: string }): string {
  const RING_SIZE = 44;
  const RING_RADIUS = 16;
  const shown = Math.min(Math.max(percent, 0), 100);
  const position = quotaNowPosition(window, now);
  const middle = RING_SIZE / 2;
  const circumference = 2 * Math.PI * RING_RADIUS;
  const arc = shown > 0 ? `<circle class="quota-ring-arc" cx="${middle}" cy="${middle}" r="${RING_RADIUS}" stroke-dasharray="${(circumference * shown / 100).toFixed(2)} ${circumference.toFixed(2)}" transform="rotate(-90 ${middle} ${middle})"/>` : "";
  let tick = "";
  if (position !== null) {
    const angle = (position / 100) * 2 * Math.PI - Math.PI / 2;
    // The tick runs from the inner edge of the arc to just past it, so it never crosses the share in the middle.
    const at = (radius: number, n: 1 | 2) => `x${n}="${(middle + Math.cos(angle) * radius).toFixed(2)}" y${n}="${(middle + Math.sin(angle) * radius).toFixed(2)}"`;
    tick = `<line class="quota-ring-tick" ${at(RING_RADIUS - 2.5, 1)} ${at(RING_RADIUS + 5, 2)}/>`;
  }
  const elapsed = position === null ? "" : `<span>${elapsedTenths(position)}% of window elapsed</span>`;
  // A reading whose window has since rolled over shows no reset, as its countdown and tick do not.
  const upcoming = upcomingReset(window, now);
  const reset = upcoming ? `<span>Window ends: ${escapeHtml(formatTimeLeft(upcoming, now))}</span>` : "";
  // The ring's name is the tooltip's first two lines and its description the rest, so a screen reader hears each once.
  const tipId = quotaTipId("ring", text.id);
  const tooltip = `<span class="quota-now-tooltip quota-ring-tip" id="${escapeHtml(tipId)}" role="tooltip" hidden><strong>${escapeHtml(text.title)}</strong><span>${escapeHtml(text.used)}</span>${quotaTipBar(shown, position)}<span class="quota-tip-more" id="${escapeHtml(`${tipId}-more`)}">${elapsed}${reset}<span>Snapshot: ${escapeHtml(formatDateTime(refreshedAt, now))}</span></span></span>`;
  return `<button class="quota-ring" type="button" data-focus-key="${escapeHtml(`ring:${text.id}`)}" aria-label="${escapeHtml(`${text.title}: ${text.used}`)}" aria-describedby="${escapeHtml(`${tipId}-more`)}"><svg width="${RING_SIZE}" height="${RING_SIZE}" viewBox="0 0 ${RING_SIZE} ${RING_SIZE}" aria-hidden="true"><circle class="quota-ring-track" cx="${middle}" cy="${middle}" r="${RING_RADIUS}"/>${arc}${tick}</svg><span class="quota-ring-value" aria-hidden="true">${Math.floor(shown)}</span>${tooltip}</button>`;
}

/** Whether a window is being used faster or slower than it runs: the share used against the share of the window
 * elapsed, as the ring's arc and tick show them. Null when the window's start or reset is unknown or has passed. */
function quotaPace(percent: number, position: number | null): QuotaPace | null {
  if (position === null || !Number.isFinite(percent)) return null;
  // In tenths of a point, as the tooltip prints the readings, so a float error like 45.1 - 40.1 = 5.000000000000004
  // cannot tip a gap of exactly five points off pace.
  const gap = Math.round((percent - position) * 10) / 10;
  return gap > PACE_TOLERANCE ? "ahead" : gap < -PACE_TOLERANCE ? "under" : "on";
}

/** OpenRouter's month, whose limit is the account balance: what is left, what was spent against it, the cell's own
 * run-out projection (null when it projects none), and whether the month is old enough to project from at all. */
type BalanceProjection = { balance: number; pooled: number; runsOut: number | null; projects: boolean };

/** Where a window is heading at its pace, on a straight line from the window's start through the reading: how long
 * before the reset an ahead window reaches its limit, or how many points an under-paced one leaves unused. An on-pace
 * window gets no line. A projected time that has passed by `now`, as one from an old snapshot can, is told in the past.
 * OpenRouter's month gives its cell's run-out instead, so the two always agree, and no projection at all while the
 * month is too young for the cell to project. `limit` names what the share is of: a budget or an included credit stops
 * nothing, so neither is called a limit. */
function quotaPaceProjection(pace: QuotaPace, used: number, elapsed: number, position: number, start: number, end: number, now: number, balance: BalanceProjection | undefined, limit: "limit" | "budget" | "credit"): string {
  // A used-up balance is a reading, not a projection, so it is said however young the month.
  if (balance && balance.balance <= 0) return "Balance used up at the snapshot";
  if (pace === "on" || (balance && !balance.projects)) return "";
  if (pace === "under") return elapsed > 0 ? `~${Math.round(100 - (used / elapsed) * 100)} points unused at the reset` : "";
  if (!balance && used >= 100) return limit === "credit" ? "Credit used up at the snapshot" : `${limit === "budget" ? "Budget" : "Limit"} reached at the snapshot`;
  const time = balance ? balance.runsOut : start + (end - start) * (position / 100) * (100 / used);
  if (time === null) return "";
  // A run-out in the reset's last half-minute still reads as before it, not "~0m before".
  const when = `~${compactDuration(Math.max(end - time, 60_000))} before the reset (~${formatDateTime(time, now)})`;
  if (time <= now) return `${balance ? "Balance ran out" : limit === "credit" ? "Used up the credit" : `Reached the ${limit}`} ${when}, at the snapshot's pace`;
  return `${balance ? "Balance runs out" : limit === "credit" ? "Uses up the credit" : `Reaches the ${limit}`} ${when}`;
}

/** A small pill showing a window's pace, orange when ahead and green otherwise: at the start of a ring's second line,
 * before a bar cell's value, before the API credit under Claude's name, or leading a detail line's pacing row.
 * Hovering, focusing or tapping it shows what the pace means, the readings it comes from, where the window is heading
 * and when it ends. `title` names the window, so the pills in one row have different names. A bar's pill has ids of its
 * own, as an expanded row shows a window's ring and bar at once. `balance` marks OpenRouter's month (see
 * quotaPaceProjection): a run-out before the reset makes it ahead of pace. */
function quotaPacePill(percent: number, window: QuotaWindow, now: number, refreshedAt: string | undefined, id: string, title: string, balance?: BalanceProjection, meter: "ring" | "bar" = "ring"): string {
  // A window that has reset since the reading shows no pace, as its ring shows no tick.
  const reset = upcomingReset(window, now);
  if (!reset) return "";
  // The share used was read at the snapshot, so it is set against the share elapsed then: an old reading must not drift
  // towards under pace while it waits for a refresh.
  const read = Date.parse(refreshedAt ?? "");
  const position = quotaNowPosition(window, Number.isFinite(read) ? Math.min(read, now) : now);
  if (position === null) return "";
  // The pace is worked out from the readings the tooltip prints, so the two never disagree at the boundary. A run-out
  // projection is the exception: it sets the pace itself, and the tooltip then gives that as the reason.
  const used = Number(formatUsedPercent(percent));
  const elapsed = elapsedTenths(position);
  // A month with no spend and no balance has nothing to pace.
  if (balance && balance.balance <= 0 && balance.pooled <= 0) return "";
  // A balance used up, or projected to run out before the reset, is ahead of pace however small the gap, as its run-out
  // warning says.
  const usedUp = balance !== undefined && balance.balance <= 0;
  const runsOut = usedUp || balance?.runsOut != null;
  const pace = runsOut ? "ahead" : quotaPace(used, elapsed);
  if (pace === null) return "";
  const text = PACE_TEXT[pace];
  // When the projection sets the pace, the readings alone may not show why, so the tooltip says so.
  // An old snapshot's run-out may have passed by now, as its projection line then says.
  const detail = usedUp ? "The balance is used up" : !runsOut ? text.detail
    : balance!.runsOut! <= now ? "At the snapshot's rate the balance ran out before the reset" : "At this rate the balance runs out before the reset";
  // quotaNowPosition found the window's start and reset, so its span is known.
  const span = quotaWindowSpan(window)!;
  const projection = quotaPaceProjection(pace, used, elapsed, position, span.start, span.end, now, balance, window.limitName ?? "limit");
  const tipId = quotaTipId(meter === "bar" ? "bar-pace" : "pace", id);
  const icon = `<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PACE_ICON_PATHS[pace]}</svg>`;
  // The Claude API credit words these lines itself, as its data is older than the read that brought it.
  const snapshot = (window.snapshotLines ?? (refreshedAt ? [`Snapshot: ${formatDateTime(refreshedAt, now)}`] : [])).map((line) => `<span>${escapeHtml(line)}</span>`).join("");
  // The tooltip repeats the pill's icon and colour beside its title, so it reads as the key to the pill. It carries the
  // pace class itself because it moves to <body> while shown. The pill's name is the window and the title, and its
  // description the tooltip's other lines, so a screen reader hears each once.
  const tooltip = `<span class="quota-now-tooltip quota-pace-tip is-${pace}" id="${escapeHtml(tipId)}" role="tooltip" hidden><strong><i class="quota-pace-tip-icon">${icon}</i>${text.title}</strong><span class="quota-tip-more" id="${escapeHtml(`${tipId}-more`)}"><span>${detail}</span><span>${formatPercent(used)}% used · ${formatPercent(elapsed)}% of window elapsed${refreshedAt ? " at the snapshot" : ""}</span>${projection ? `<span>${escapeHtml(projection)}</span>` : ""}<span>Window ends: ${escapeHtml(formatTimeLeft(reset, now))}</span>${snapshot}</span></span>`;
  return `<button class="quota-pace is-${pace}" type="button" data-focus-key="${escapeHtml(`${meter === "bar" ? "bar-pace" : "pace"}:${id}`)}" aria-label="${escapeHtml(`${title}: ${text.title}`)}" aria-describedby="${escapeHtml(`${tipId}-more`)}">${icon}${tooltip}</button>`;
}

/** The control to focus after a redraw when the focused one is gone: a ring's pace pill that went with its window's reset
 * hands focus to its ring, which stays. A bar's pill and tick go together at the reset and the bar has no other control,
 * so either hands focus to its row's details toggle (`rowKey` is the row the control was in). So does a ring that became
 * text, as a month's spend does when the month ends. */
function quotaFocusFallbackKey(focusKey: string, rowKey?: string): string | null {
  if (focusKey.startsWith("pace:")) return `ring:${focusKey.slice("pace:".length)}`;
  return (focusKey.startsWith("bar-pace:") || focusKey.startsWith("tick:") || focusKey.startsWith("in-use:") || focusKey.startsWith("ring:")) && rowKey ? `toggle:${rowKey}` : null;
}

/** A summary cell drawn as a ring, with its name over a second line: the pace pill, when the window's timing is known,
 * then the countdown, group or run-out date. `readAt` is when the share was read, if not the row's snapshot; `balance`
 * is set for OpenRouter's month (see quotaPacePill). */
function quotaRingCell(percent: number, window: QuotaWindow, now: number, refreshedAt: string | undefined, text: { id: string; title: string; used: string; label: string; labelTitle?: string; sub?: string; tone?: string; heading?: string; readAt?: string; balance?: BalanceProjection }): string {
  const pace = quotaPacePill(percent, window, now, text.readAt ?? refreshedAt, text.id, text.title, text.balance);
  const sub = pace || text.sub ? `<span class="quota-cell-sub${pace ? " has-pace" : ""}">${pace}${text.sub ? `<span class="quota-cell-sub-text">${escapeHtml(text.sub)}</span>` : ""}</span>` : "";
  return `<div class="quota-cell has-ring${text.tone ? ` is-${text.tone}` : ""}">${quotaRing(percent, window, now, refreshedAt, text)}<div class="quota-ring-text">${quotaCellHeading(text.heading)}<span class="quota-cell-label"${text.labelTitle ? ` title="${escapeHtml(text.labelTitle)}"` : ""}>${escapeHtml(text.label)}</span>${sub}</div></div>`;
}

/** A used share as text. Like the number in a ring, a window with anything left never reads as fully used, however the
 * share rounds. */
function formatUsedPercent(percent: number): string {
  return formatPercent(percent < 100 ? Math.min(percent, 99.9) : percent);
}

/** "N% used" for a ring's label and tooltip. */
function ringUsed(percent: number): string {
  return `${formatUsedPercent(percent)}% used`;
}

/** A cell's first line naming what it reads, used where several OpenRouter keys share one row. */
function quotaCellHeading(heading: string | undefined): string {
  return heading ? `<span class="quota-cell-heading">${escapeHtml(heading)}</span>` : "";
}

/** A bar cell's value, led by its pace pill when it has one. The two stay together, so a narrow screen's reversed line
 * keeps the pill just before the value and cuts the label instead. */
function quotaCellValue(value: string, pill: string): string {
  const html = `<span class="quota-cell-value">${value}</span>`;
  return pill ? `<span class="quota-cell-paced">${pill}${html}</span>` : html;
}

function quotaTextCell(value: string, label = "", tone = "", title = "", heading = ""): string {
  return `<div class="quota-cell${tone ? ` is-${tone}` : ""}"${title ? ` title="${escapeHtml(title)}"` : ""}>${quotaCellHeading(heading)}<div class="quota-cell-reading"><span class="quota-cell-value">${escapeHtml(value)}</span>${label ? `<span class="quota-cell-label">${escapeHtml(label)}</span>` : ""}</div></div>`;
}

/** A window's cell: used percent, short name and reset countdown, drawn as a ring in a row's summary or over a bar with
 * the elapsed-time tick in its details. A grouped summary names the group instead of the countdown, which its group row
 * shows. `groupMax` adds "max" to a grouped cell's name, for a cell that shows the most-used window across groups; a
 * cell that always shows one group's window passes false. */
function quotaWindowCell(window: QuotaWindow, now: number, refreshedAt: string | undefined, group?: string, visual: QuotaVisual = "bar", meterId = "", groupMax = true): string {
  const name = group && groupMax ? `${windowShortName(window)} max` : windowShortName(window);
  const percent = window.usedPercent;
  if (percent == null) return window.valueLabel ? quotaTextCell(window.valueLabel, name) : `<div class="quota-cell is-unavailable"><div class="quota-cell-reading"><span class="quota-cell-label">${escapeHtml(name)} · Not available</span></div></div>`;
  const reset = upcomingReset(window, now);
  const left = reset ? compactDuration(Date.parse(reset) - now) : "";
  // Narrow screens show the countdown under the bar instead of beside the name. A grouped summary shows its group there
  // instead, and its title always names the group, which a narrow label cuts.
  const extra = group ? `<span class="quota-cell-group"> · ${escapeHtml(group)}</span>` : left ? `<span class="quota-cell-inline-reset"> · resets ${escapeHtml(left)}</span>` : "";
  const title = [group, reset ? timeUntil(reset, now) : ""].filter(Boolean).join(" · ");
  const sub = group || left;
  if (visual === "ring") {
    // A grouped window's name usually starts with its group already.
    const full = window.name || name;
    const ringTitle = group && !full.startsWith(group) ? `${group} · ${full}` : full;
    return quotaRingCell(percent, window, now, refreshedAt, { id: meterId || full, title: ringTitle, used: ringUsed(percent),
      label: name, labelTitle: title, sub: group || left });
  }
  const barId = meterId || window.name || name;
  const pill = quotaPacePill(percent, window, now, refreshedAt, barId, window.name || name, undefined, "bar");
  return `<div class="quota-cell"><div class="quota-cell-reading${pill ? " has-pace" : ""}">${quotaCellValue(`${formatUsedPercent(percent)}%`, pill)}<span class="quota-cell-label"${title ? ` title="${escapeHtml(title)}"` : ""}>${escapeHtml(name)}${extra}</span></div>${quotaBar(percent, window, now, refreshedAt, barId)}${sub ? `<span class="quota-cell-sub">${escapeHtml(sub)}</span>` : ""}</div>`;
}

/** Short and Weekly keep the first window reported for them, so a provider's main limits stay in place. Windows
 * pushed out compete with Other's own for Other, where the most used wins (ties go to the window reported first); any
 * left without a column are returned as overflow, listed only when the row is expanded. */
function placeQuotaCells<T extends QuotaCell>(cells: T[]): { placed: Record<QuotaColumn, string | null>; overflow: T[] } {
  const placed: Record<QuotaColumn, string | null> = { short: null, weekly: null, other: null };
  const displaced: T[] = [];
  for (const column of ["short", "weekly"] as const) {
    const [first, ...rest] = cells.filter((cell) => cell.column === column);
    if (first) placed[column] = first.html;
    displaced.push(...rest);
  }
  // A stable sort keeps the reported order among equally used candidates.
  const used = (cell: T) => cell.percent ?? -1;
  const [other, ...overflow] = cells.filter((cell) => cell.column === "other" || displaced.includes(cell)).sort((left, right) => used(right) - used(left));
  if (other) placed.other = other.html;
  // Overflow keeps the reported order for the expanded list.
  return { placed, overflow: cells.filter((cell) => overflow.includes(cell)) };
}

function quotaCellsHtml(placed: Record<QuotaColumn, string | null>): string {
  return QUOTA_COLUMNS.map((column) => placed[column] ?? `<div class="quota-cell is-empty" aria-hidden="true"></div>`).join("");
}

/** The summary for windows split into groups: the most-used window of each column, named after its group. */
function groupedSummaryCells(windows: QuotaWindow[], now: number, refreshedAt: string | undefined, visual: QuotaVisual = "bar", rowKey = ""): QuotaCell[] {
  const worst = new Map<QuotaColumn, QuotaWindow>();
  for (const window of windows) {
    const column = quotaColumn(window);
    const current = worst.get(column);
    if (!current || (window.usedPercent ?? -1) > (current.usedPercent ?? -1)) worst.set(column, window);
  }
  return [...worst].map(([column, window]) => ({ column, html: quotaWindowCell(window, now, refreshedAt, window.group, visual, `${rowKey}:${column}`) }));
}

/** Antigravity's summary in fixed places instead of the most-used group per column: Gemini's 5-hour and weekly windows,
 * then Claude and GPT's weekly window under Other. Claude and GPT's 5-hour window is listed only when the row is
 * expanded. This holds only for the groups agy reports today: one Gemini group and one Claude and GPT group, each with
 * at most one 5-hour and one weekly window, and the three shown windows all present. Any other shape returns null, so
 * the grouped summary shows the most-used windows instead of hiding a window the fixed places have no room for. */
function antigravitySummaryCells(windows: QuotaWindow[], now: number, refreshedAt: string | undefined, rowKey: string): QuotaCell[] | null {
  const gemini = windows.filter((window) => /gemini/i.test(window.group ?? ""));
  const thirdParty = windows.filter((window) => !gemini.includes(window) && /claude|gpt/i.test(window.group ?? ""));
  if (gemini.length + thirdParty.length !== windows.length) return null;
  // By the lengths the Antigravity parser sets for agy's "5h" and "weekly" buckets, not by column: a daily bucket, or one
  // the parser has no length for, also lands in the short column but is not the 5-hour window.
  const kind = (window: QuotaWindow) => window.windowSeconds === 18_000 ? "5h" : window.windowSeconds === 604_800 ? "weekly" : null;
  const fits = (group: QuotaWindow[]) => {
    const kinds = group.map(kind);
    return new Set(group.map((window) => window.group)).size === 1 && new Set(kinds).size === kinds.length && kinds.every(Boolean);
  };
  if (!fits(gemini) || !fits(thirdParty)) return null;
  const find = (group: QuotaWindow[], wanted: "5h" | "weekly") => group.find((window) => kind(window) === wanted);
  const slots: [QuotaColumn, QuotaWindow | undefined][] = [["short", find(gemini, "5h")], ["weekly", find(gemini, "weekly")], ["other", find(thirdParty, "weekly")]];
  const cells: QuotaCell[] = [];
  for (const [column, window] of slots) {
    if (!window) return null;
    cells.push({ column, html: quotaWindowCell(window, now, refreshedAt, window.group, "ring", `${rowKey}:${column}`, false) });
  }
  return cells;
}

function utcPeriod(reset: "daily" | "weekly" | "monthly", now: number): { start: number; end: number } {
  const date = new Date(now);
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  if (reset === "daily") return { start: day, end: day + 86_400_000 };
  if (reset === "weekly") {
    // OpenRouter's UTC weeks start on Monday.
    const start = day - ((date.getUTCDay() + 6) % 7) * 86_400_000;
    return { start, end: start + 7 * 86_400_000 };
  }
  return { start: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1), end: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) };
}

function shortDate(timestamp: number): string {
  return formatDay(new Date(timestamp));
}

/** The window in an OpenRouter key's usage (or BYOK usage) that a spending limit with this reset period counts against. */
function openRouterPeriodWindow(quota: Quota, reset: string | null | undefined, byok = false): QuotaWindow | undefined {
  const name = reset === "daily" ? "daily (UTC)" : reset === "weekly" ? "weekly (UTC)" : reset === "monthly" ? "monthly (UTC)" : reset === null ? "total" : "";
  return (byok ? quota?.byokWindows : quota?.windows)?.find((window) => window.name === name);
}

/** Whether a reading was fetched before a period began, so its spend belongs to the previous period. */
function readingPredates(quota: Quota, start: number): boolean {
  const fetched = Date.parse(quota?.fetchedAt ?? "");
  return Number.isFinite(fetched) && fetched < start;
}

type OpenRouterMonth = { spent: number; pooled: number; balance: number; shared: boolean; percent: number; window: QuotaWindow; runsOut: number | null; projects: boolean };

/** This UTC month's spend against spend plus the account balance. Keys that share the balance are projected from their
 * combined spend, so the run-out date holds for the account. Null when either figure is missing or the reading is from
 * an earlier month. */
function openRouterMonth(quota: Quota, now: number): OpenRouterMonth | null {
  const spent = openRouterPeriodWindow(quota, "monthly")?.usedValue;
  const balance = quota?.accountBalanceUsd;
  const period = utcPeriod("monthly", now);
  if (spent == null || balance === undefined || readingPredates(quota, period.start)) return null;
  // Every row sharing the balance uses the same total, so they agree on when it runs out.
  const pooled = quota?.sharedMonthlyUsd ?? spent;
  // The month's budget is what was spent so far plus what is left, so a fill on the tick runs out at month end.
  const available = pooled + Math.max(0, balance);
  const percent = available > 0 ? (pooled / available) * 100 : 0;
  const window: QuotaWindow = { name: "monthly", usedPercent: percent, windowStart: new Date(period.start).toISOString(), resetAt: new Date(period.end).toISOString() };
  // The spend was read at the snapshot, so the rate and the run-out date are measured from then; re-rendering later
  // without a new reading must not move them.
  // Rows sharing a balance project from one reading time, so they agree on the date too.
  const fetched = Date.parse(quota?.sharedFetchedAt ?? quota?.fetchedAt ?? "");
  const snapshot = Number.isFinite(fetched) ? Math.min(fetched, now) : now;
  const elapsed = snapshot - period.start;
  const rate = elapsed > 0 ? pooled / elapsed : 0;
  const ahead = percent > (elapsed / (period.end - period.start)) * 100;
  const projects = elapsed >= MONTH_PROJECTION_GRACE_MS;
  const projected = projects && ahead && rate > 0 ? snapshot + Math.max(0, balance) / rate : null;
  // A share that float error tips a hair over the elapsed share projects a run-out on the reset itself, which is not one
  // before it. The error moves the projection by far less than a millisecond, so any real run-out before the reset counts.
  const runsOut = projected !== null && projected < period.end - 1 ? projected : null;
  return { spent, pooled, balance, shared: (quota?.sharedKeys ?? 1) > 1, percent, window, runsOut, projects };
}

function openRouterMonthSentence(month: OpenRouterMonth): string {
  return `${remainingMoney(month.spent)} spent this UTC month${month.shared ? ` (${remainingMoney(month.pooled)} across the keys sharing the balance)` : ""} · ${remainingMoney(month.balance)} left${month.runsOut === null ? "" : ` · at this rate the balance runs out around ${shortDate(month.runsOut)}`}`;
}

/** An OpenRouter key's summary: its spending limit as a quota window, or else this month's spend, or else lifetime spend.
 * `heading` names the key on each cell and in each ring's tooltip, for a row that shows several keys. */
function openRouterSummaryCells(quota: Quota, now: number, refreshedAt: string | undefined, visual: QuotaVisual = "bar", rowKey = "", heading = ""): QuotaCell[] {
  const named = (title: string) => heading ? `${heading} · ${title}` : title;
  const limit = quota?.spendingLimit;
  if (limit) {
    const reset = limit.reset === "daily" || limit.reset === "weekly" || limit.reset === "monthly" ? limit.reset : null;
    const period = reset ? utcPeriod(reset, now) : null;
    const column: QuotaColumn = reset === "daily" ? "short" : reset === "weekly" ? "weekly" : "other";
    if (period && readingPredates(quota, period.start)) return [{ column, html: quotaTextCell("Refresh", "", "", `This reading is from the previous ${reset === "daily" ? "day" : reset === "weekly" ? "week" : "month"} (UTC); refresh to update`, heading) }];
    // Without a reported remaining amount, the spend in the limit's own period is what counts against it, including
    // BYOK spend when the limit covers it. Unknown BYOK spend leaves the use unknown rather than assumed to be zero.
    const credit = openRouterPeriodWindow(quota, limit.reset)?.usedValue;
    // When OpenRouter does not say whether the limit covers BYOK, BYOK spend makes the use unknown: spend in the period,
    // or any BYOK spend at all when the period's amount is not reported.
    const byokSpend = openRouterPeriodWindow(quota, limit.reset, true)?.usedValue;
    const anyByok = quota?.byokWindows?.some((window) => (window.usedValue ?? 0) > 0) ?? false;
    const byokUnknown = limit.includesByok === null && (byokSpend != null ? byokSpend > 0 : anyByok);
    const byok = limit.includesByok ? byokSpend : byokUnknown ? null : 0;
    const periodSpend = credit == null || byok == null ? null : credit + byok;
    const used = limit.remainingUsd !== null ? Math.max(0, limit.limitUsd - limit.remainingUsd) : periodSpend;
    // A $0 limit allows no spend, so it has no share to show.
    if (used === null || limit.limitUsd === 0) return [{ column, html: quotaTextCell(remainingMoney(limit.limitUsd), "key limit", "", "", heading) }];
    const remaining = limit.remainingUsd ?? limit.limitUsd - used;
    const percent = (used / limit.limitUsd) * 100;
    // A limit with anything left never reads as fully used.
    const shown = remaining > 0 ? Math.min(percent, 99.9) : percent;
    const window: QuotaWindow = { name: reset ?? "key limit", usedPercent: percent,
      ...(period ? { windowStart: new Date(period.start).toISOString(), resetAt: new Date(period.end).toISOString(), windowSeconds: (period.end - period.start) / 1000 } : {}) };
    const left = period ? compactDuration(period.end - now) : "";
    // Rounding must not show the whole limit as used while anything is left.
    const roundsToLimit = remaining > 0 && money(used) === money(limit.limitUsd);
    const usedText = roundsToLimit ? limit.limitUsd >= 0.01 ? `>${money(limit.limitUsd - 0.01)}` : "<$0.01" : remainingMoney(used);
    const usedOfLimit = `${usedText} of ${remainingMoney(limit.limitUsd)} used${!period && reset === null && limit.reset === null ? " · all time" : ""}`;
    const title = `${usedOfLimit}${period ? ` · ${timeUntil(new Date(period.end).toISOString(), now)}` : ""}`;
    // The ring's tooltip has its own reset line, so its reading leaves the reset out. It names what is left, since the
    // cell's label saying so is often cut on a phone.
    const limitTitle = named(`Key limit${reset ? ` · ${reset} (UTC)` : ""}`);
    if (visual === "ring") return [{ column, meter: true, html: quotaRingCell(percent, window, now, refreshedAt, { id: `${rowKey}:limit`, title: limitTitle, heading, used: `${ringUsed(percent)} · ${usedOfLimit} · ${remainingMoney(remaining)} left`,
      label: `${remainingMoney(remaining)} left of ${remainingMoney(limit.limitUsd)}`, labelTitle: title, sub: left }) }];
    const limitPill = quotaPacePill(percent, window, now, refreshedAt, `${rowKey}:limit`, limitTitle, undefined, "bar");
    const html = `<div class="quota-cell"><div class="quota-cell-reading${limitPill ? " has-pace" : ""}">${quotaCellValue(`${formatPercent(shown)}%`, limitPill)}<span class="quota-cell-label" title="${escapeHtml(title)}">${escapeHtml(`${remainingMoney(remaining)} left of ${remainingMoney(limit.limitUsd)}`)}${left ? `<span class="quota-cell-inline-reset"> · resets ${escapeHtml(left)}</span>` : ""}</span></div>${quotaBar(percent, window, now, refreshedAt, `${rowKey}:limit`)}${left ? `<span class="quota-cell-sub">${escapeHtml(left)}</span>` : ""}</div>`;
    return [{ column, meter: true, html }];
  }
  const spent = openRouterPeriodWindow(quota, "monthly")?.usedValue;
  if (spent != null) {
    if (readingPredates(quota, utcPeriod("monthly", now).start)) return [{ column: "other", html: quotaTextCell("Refresh", "", "", "This reading is from the previous month (UTC); refresh to update", heading) }];
    const month = openRouterMonth(quota, now);
    if (!month) return [{ column: "other", html: quotaTextCell(remainingMoney(spent), "this month", "", "", heading) }];
    // The run-out date leads the label on wide screens so a narrow column cuts the balance, not the date; below 900px
    // it moves to the line under the bar, where countdowns go.
    const out = month.runsOut === null ? "" : `out ~${shortDate(month.runsOut)}`;
    if (visual === "ring") return [{ column: "other", meter: true, html: quotaRingCell(month.percent, month.window, now, refreshedAt, { id: `${rowKey}:month`, title: named("Monthly spend"), heading,
      // Rows sharing a balance read their pooled spend at one time, so their paces agree as their run-out dates do.
      readAt: quota?.sharedFetchedAt, balance: month, used: `${ringUsed(month.percent)} · ${openRouterMonthSentence(month)}`,
      label: `${remainingMoney(month.spent)} this month`, labelTitle: openRouterMonthSentence(month), sub: out || `${remainingMoney(month.balance)} left`, tone: out ? "warning" : "" }) }];
    const label = out ? `<span class="quota-cell-inline-reset">${escapeHtml(out)} · </span>${escapeHtml(`${remainingMoney(month.balance)} left`)}` : escapeHtml(`this month · ${remainingMoney(month.balance)} left`);
    const monthPill = quotaPacePill(month.percent, month.window, now, quota?.sharedFetchedAt ?? refreshedAt, `${rowKey}:month`, named("Monthly spend"), month, "bar");
    return [{ column: "other", meter: true, html: `<div class="quota-cell${out ? " is-warning" : ""}"><div class="quota-cell-reading${monthPill ? " has-pace" : ""}">${quotaCellValue(escapeHtml(remainingMoney(month.spent)), monthPill)}<span class="quota-cell-label" title="${escapeHtml(openRouterMonthSentence(month))}">${label}</span></div>${quotaBar(month.percent, month.window, now, refreshedAt, `${rowKey}:month`)}${out ? `<span class="quota-cell-sub">${escapeHtml(out)}</span>` : ""}</div>` }];
  }
  const total = openRouterPeriodWindow(quota, null);
  return total?.valueLabel ? [{ column: "other", html: quotaTextCell(total.valueLabel, "all time", "", "", heading) }] : [];
}

/** The details line for one window: name, reading and reset, then pacing and any provider breakdown. */
function quotaDetailWindow(window: QuotaWindow, now: number, refreshedAt: string | undefined, noteMissingReset: boolean, meterId: string): string {
  const percent = window.usedPercent;
  const reset = upcomingReset(window, now);
  const nowPosition = quotaNowPosition(window, now);
  const reading = percent == null ? escapeHtml(window.valueLabel || "Not available") : `${formatUsedPercent(percent)}% used`;
  const resetLabel = reset ? `<span class="quota-reset-label">Resets ${escapeHtml(formatTimeLeft(reset, now))}</span>`
    : noteMissingReset && !window.resetAt ? `<span class="quota-reset-label">Reset not reported</span>` : "";
  const pill = percent == null ? "" : quotaPacePill(percent, window, now, refreshedAt, meterId, window.name || "Usage", undefined, "bar");
  const pacing = nowPosition === null || percent == null ? "" : `<div class="quota-pacing${pill ? " has-pace" : ""}">${pill}<span>${formatUsedPercent(percent)}% used</span><span>${formatPercent(elapsedTenths(nowPosition))}% of window elapsed</span></div>`;
  const formattedLimit = window.unit === "USD" && window.limitValue != null ? money(window.limitValue) : quotaValue(window.limitValue, window.unit);
  const requests = window.requestCount == null ? "" : `${window.requestCount.toLocaleString("en-US")} ${window.requestCount === 1 ? "request" : "requests"}`;
  const foot = [percent == null ? "" : window.valueLabel || "", formattedLimit === null ? "" : `limit ${formattedLimit}`, requests].filter(Boolean).join(" · ");
  return `<div class="quota-detail-window"><div class="quota-detail-reading"><span class="quota-window-name">${escapeHtml(window.name || "Usage")}</span><span class="quota-detail-value">${pacing ? "" : reading}</span>${resetLabel}</div>${percent == null ? "" : quotaBar(percent, window, now, refreshedAt, meterId)}${pacing}${foot ? `<div class="quota-foot"><span>${escapeHtml(foot)}</span></div>` : ""}</div>`;
}

/** One row per group with the same columns; a window with no free column is returned to be listed instead. */
function quotaGroupRows(windows: QuotaWindow[], now: number, refreshedAt: string | undefined, rowKey: string): { rows: string; overflow: QuotaWindow[] } {
  const groups = new Map<string, QuotaWindow[]>();
  for (const window of windows) groups.set(window.group ?? "", [...(groups.get(window.group ?? "") ?? []), window]);
  const overflow: QuotaWindow[] = [];
  const rows = [...groups].map(([group, members]) => {
    // Ids follow the group and window, not their order, so focus stays put when a refresh reorders them.
    const parts = windowIdParts(members);
    const { placed, overflow: extra } = placeQuotaCells(members.map((window, index) => ({ column: quotaColumn(window), html: quotaWindowCell(window, now, refreshedAt, undefined, "bar", `${rowKey}:group:${quotaIdPart(group)}:${parts[index]}`), percent: window.usedPercent, window })));
    overflow.push(...extra.map((cell) => cell.window));
    return `<div class="quota-subrow"><div class="quota-subrow-name">${escapeHtml(group || "Other")}</div>${quotaCellsHtml(placed)}<div class="quota-subrow-end"></div></div>`;
  }).join("");
  return { rows, overflow };
}

function activeResetCredits(quota: Quota, now: number): NonNullable<NonNullable<Quota>["resetCredits"]> {
  // Codex lists a reset until its next fetch even after it expires.
  return (quota?.resetCredits ?? []).filter((credit) => !credit.expiresAt || !(Date.parse(credit.expiresAt) <= now));
}

function expiringSoon(expiresAt: string | null | undefined, now: number): boolean {
  const time = expiresAt ? Date.parse(expiresAt) : NaN;
  return Number.isFinite(time) && time > now && time - now <= RESET_EXPIRY_WARNING_MS;
}

function resetCreditsTooltip(credits: ReturnType<typeof activeResetCredits>, now: number, tooltipId: string): string {
  const sorted = [...credits].sort((a, b) => (a.expiresAt ? Date.parse(a.expiresAt) : Infinity) - (b.expiresAt ? Date.parse(b.expiresAt) : Infinity));
  const items = sorted.map((credit) => {
    const expiry = formatRenewalDate(credit.expiresAt, now);
    const soon = expiringSoon(credit.expiresAt, now);
    return `<span class="quota-reset-tip-item${soon ? " is-expiring" : ""}"><strong>${escapeHtml(credit.title)}</strong>${credit.description ? `<span>${escapeHtml(credit.description)}</span>` : ""}<span class="quota-reset-tip-expiry">${expiry ? `Expires ${escapeHtml(expiry)}` : "Expiration not reported"}</span></span>`;
  }).join("");
  return `<span class="quota-now-tooltip quota-reset-tooltip" id="${escapeHtml(tooltipId)}" role="tooltip" hidden><span class="quota-reset-tip-title">Usage limit resets</span>${items}</span>`;
}

function resetCreditsChip(credits: ReturnType<typeof activeResetCredits>, now: number, key: string): string {
  if (!credits.length) return "";
  // The tooltip moves to <body> while shown, so it is linked by id; the focus key keeps focus across the minute redraw.
  const tooltipId = `quota-resets-tip-${key.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const attributes = `type="button" data-focus-key="${escapeHtml(`resets:${key}`)}" aria-describedby="${escapeHtml(tooltipId)}"`;
  const soonest = credits.filter((credit) => expiringSoon(credit.expiresAt, now)).map((credit) => Date.parse(credit.expiresAt!)).sort((a, b) => a - b)[0];
  const count = `${credits.length} ${credits.length === 1 ? "reset" : "resets"}`;
  const tooltip = resetCreditsTooltip(credits, now, tooltipId);
  if (soonest === undefined) return `<button class="quota-reset-chip" ${attributes} aria-label="${escapeHtml(`${count}. Show details`)}">${count}${tooltip}</button>`;
  const left = compactDuration(soonest - now);
  return `<button class="quota-reset-chip is-expiring" ${attributes} aria-label="${escapeHtml(`Reset expires in ${left}. Show resets`)}">⏳ <span class="quota-chip-long">Reset expires in </span>${escapeHtml(left)}${tooltip}</button>`;
}

/** A small mark beside the name of the Codex account OpenCode is using; its tooltip says so in words. */
function openCodeMark(key: string): string {
  const tipId = `quota-in-use-tip-${key.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  // The empty title keeps the name's own title from showing over the tooltip.
  return `<button class="quota-in-use" type="button" title="" data-focus-key="${escapeHtml(`in-use:${key}`)}" aria-label="In use by OpenCode" aria-describedby="${tipId}-more">${sourceIcon("opencode", 12)}<span class="quota-now-tooltip quota-in-use-tip" id="${tipId}" role="tooltip" hidden><strong>In use by OpenCode</strong><span id="${tipId}-more">OpenCode is signed in to this Codex account.</span></span></button>`;
}

function quotaRefreshButton(key: string, id: string, provider: Provider, status: string, cooldownUntil: number | undefined, now: number): string {
  if (status !== "connected" && status !== "error") return "";
  const refreshing = Boolean(state.quotaRefreshing?.has(id));
  // A key row that is still in error never shows the ✓, even when the provider refresh succeeded overall.
  const refreshed = !refreshing && status !== "error" && Boolean(state.quotaRefreshed?.has(id));
  const gridRefreshing = Boolean(state.quotaGridRefreshing);
  const coolingDown = !refreshing && cooldownUntil !== undefined && cooldownUntil > now;
  const action = status === "error" ? "Retry" : "Refresh";
  const title = refreshing ? "Refreshing…" : refreshed ? "Updated" : coolingDown
    ? `Paused until ${formatTimeLeft(cooldownUntil, now)}` : gridRefreshing ? "Refreshing all quotas…" : action;
  const disabled = refreshing || coolingDown || gridRefreshing;
  const classes = ["quota-refresh", refreshing ? "is-refreshing" : "", refreshed ? "is-refreshed" : "", coolingDown ? "is-paused" : "", status === "error" ? "is-error" : ""].filter(Boolean).join(" ");
  const label = `${action} ${provider.shortName} quota (${status})${refreshing ? ". Refreshing" : refreshed ? ". Updated" : coolingDown ? `. ${title}` : ""}`;
  return `<button class="${classes}" type="button" data-refresh-provider="${escapeHtml(id)}" data-focus-key="${escapeHtml(`refresh:${key}`)}" title="${escapeHtml(title)}" aria-label="${escapeHtml(label)}" aria-busy="${refreshing}" aria-disabled="${disabled}">${REFRESH_ICON}</button>`;
}

/** This UTC month's API spend as a window against the monthly budget. Null without both amounts, or when the reading is
 * from an earlier month. */
function apiSpendWindow(spend: ApiSpend, now: number): (QuotaWindow & { usedPercent: number }) | null {
  const period = utcPeriod("monthly", now);
  if (spend.monthUsd === null || spend.budgetUsd === null || Date.parse(spend.fetchedAt) < period.start) return null;
  return { name: "API spend", limitName: "budget", usedPercent: Math.max(0, spend.monthUsd / spend.budgetUsd) * 100, valueLabel: apiSpendSentence(spend.monthUsd, spend.budgetUsd),
    windowStart: new Date(period.start).toISOString(), resetAt: new Date(period.end).toISOString(), windowSeconds: (period.end - period.start) / 1000 };
}

function apiSpendSentence(spent: number, budget: number): string {
  return `${remainingMoney(spent)} of ${remainingMoney(budget)} budget spent this UTC month`;
}

/** A Codex account's API spend beside its plan's windows: a ring against the budget, or text when there is no share. */
function apiSpendCell(spend: ApiSpend, now: number, rowKey: string): string {
  const window = apiSpendWindow(spend, now);
  if (!window) {
    if (spend.monthUsd === null) return quotaTextCell("—", "API spend", "", spend.error ?? "Not available");
    if (Date.parse(spend.fetchedAt) < utcPeriod("monthly", now).start) return quotaTextCell("Refresh", "API spend", "", "This reading is from the previous month (UTC); refresh to update");
    return quotaTextCell(remainingMoney(spend.monthUsd), "API spend", "", spend.error ?? "");
  }
  const sentence = window.valueLabel!;
  return quotaRingCell(window.usedPercent, window, now, spend.fetchedAt, { id: `${rowKey}:api-spend`, title: "API spend",
    used: `${ringUsed(window.usedPercent)} · ${sentence}`, label: "API spend", labelTitle: sentence,
    // Only the amount: a phone's column has no room for the budget too, which the tooltip and details give.
    sub: remainingMoney(spend.monthUsd!), tone: window.usedPercent >= 100 ? "warning" : "" });
}

/** The API spend in an expanded row: the ring read out as a bar, and the past year's total. */
function apiSpendDetails(spend: ApiSpend, now: number, rowKey: string): string {
  const window = apiSpendWindow(spend, now);
  const stale = spend.monthUsd !== null && Date.parse(spend.fetchedAt) < utcPeriod("monthly", now).start;
  const month = window ? quotaDetailWindow(window, now, spend.fetchedAt, false, `${rowKey}:detail:api-spend`)
    : `<div class="quota-resets-title">API spend</div>${spend.monthUsd === null ? "" : `<div class="quota-foot"><span>${escapeHtml(stale ? "The last reading is from the previous month · refresh to update" : `${remainingMoney(spend.monthUsd)} spent this UTC month`)}</span></div>`}`;
  const year = spend.pastYearUsd === null ? "" : `<div class="quota-foot"><span>${escapeHtml(`${remainingMoney(spend.pastYearUsd)} spent in the past year · billed apart from the ChatGPT plan`)}</span></div>`;
  return `<div class="quota-api-spend">${month}${year}${spend.error ? `<div class="quota-error">${escapeHtml(spend.error)}</div>` : ""}</div>`;
}

/** Whether the credit has reset since it was read, so its amounts belong to the previous period. */
function apiCreditExpired(credit: ApiCredit, now: number): boolean {
  return credit.resetsAt !== null && Date.parse(credit.resetsAt) <= now;
}

/** The Claude API credit as a window from its last reset to its next. Null without both amounts, after a reset, or when
 * the last read failed: its amounts are then older ones, which must not look current. */
function apiCreditWindow(credit: ApiCredit, now: number): (QuotaWindow & { usedPercent: number }) | null {
  if (credit.error !== null || credit.spentUsd === null || credit.creditUsd === null || credit.periodStart === null || credit.resetsAt === null || apiCreditExpired(credit, now)) return null;
  return { name: "API credit", limitName: "credit", usedPercent: Math.max(0, credit.spentUsd / credit.creditUsd) * 100, valueLabel: `${remainingMoney(credit.spentUsd)} of ${remainingMoney(credit.creditUsd)} used`,
    windowStart: credit.periodStart, resetAt: credit.resetsAt, windowSeconds: (Date.parse(credit.resetsAt) - Date.parse(credit.periodStart)) / 1000,
    snapshotLines: [`About ${apiCreditLeft(credit)} of ${remainingMoney(credit.creditUsd)} left`, `Anthropic's data as of: ${formatDateTime(credit.dataAt ?? credit.fetchedAt, now)}`, ...apiCreditNextRead(credit, now)] };
}

/** When the costs are read next. The server reads them only when asked, so it is the first refresh from then on.
 * The time shown has no seconds, so it is rounded up: a refresh in the minute before would still get the old reading. */
function apiCreditNextRead(credit: ApiCredit, now: number): string[] {
  if (!credit.nextReadAt) return [];
  const next = Date.parse(credit.nextReadAt);
  return [next <= now ? "Next update: when you refresh" : `Next update: when you refresh after ${formatDateTime(Math.ceil(next / 60_000) * 60_000, now)}`];
}

/** What is left of the credit: an estimate, as Anthropic does not report the balance. Spend past the credit leaves nothing.
 * Rounded to a millionth, as the subtraction can land just under a whole cent ($200 - $199.99) and read as "<$0.01". */
function apiCreditLeft(credit: ApiCredit): string {
  return remainingMoney(Math.max(0, Math.round((credit.creditUsd! - credit.spentUsd!) * 1e6) / 1e6));
}

/** The Claude API credit in an expanded row. The collapsed row has only its pace and what is left, under the name, since its columns are taken by the plan's windows.
 * Its pace is measured at `dataAt`. The total can include some costs from after that, which can overstate the pace, mostly just after a reset. */
function apiCreditDetails(credit: ApiCredit, now: number, rowKey: string): string {
  const window = apiCreditWindow(credit, now);
  const line = (text: string) => `<div class="quota-foot"><span>${escapeHtml(text)}</span></div>`;
  const reading = window ? `${quotaDetailWindow(window, now, credit.dataAt ?? credit.fetchedAt, false, `${rowKey}:detail:api-credit`)}${line(`About ${apiCreditLeft(credit)} left · unused credit does not roll over`)}`
    : `<div class="quota-resets-title">API credit</div>${apiCreditExpired(credit, now) ? line("The credit has reset since the last reading · refresh to update")
      : `${credit.spentUsd !== null ? line(`${remainingMoney(credit.spentUsd)}${credit.creditUsd !== null ? ` of ${remainingMoney(credit.creditUsd)} used at the last successful reading · later spend is not known` : " used in the last reading"}`) : credit.error ? "" : line("Anthropic has not reported costs since the reset yet")}${credit.resetsAt ? line(`Resets ${formatTimeLeft(credit.resetsAt, now)}`) : ""}`}`;
  const data = credit.dataAt ? line(`Anthropic's data as of ${formatDateTime(credit.dataAt, now)} · costs reported as Claude Code or a Claude app are not included`) : "";
  return `<div class="quota-api-spend">${reading}${data}<div class="quota-foot"><a class="quota-link" href="https://platform.claude.com/spending/billing" target="_blank" rel="noopener noreferrer" data-focus-key="${escapeHtml(`link:${rowKey}:api-credit`)}">Exact balance in the Claude Console</a></div>${credit.error ? `<div class="quota-error">${escapeHtml(credit.error)}</div>` : ""}</div>`;
}

/** Text beside the refresh button only when something needs attention; a healthy row says nothing. */
function quotaStatusNote(id: string, status: string, quota: Quota, cooldownUntil: number | undefined, now: number): QuotaStatusNote | null {
  if (state.quotaRefreshing?.has(id)) return null;
  if (status !== "error" && state.quotaRefreshed?.has(id)) return { text: "Updated", tone: "ok" };
  // The note sits beside the refresh button with little room, so it gives the time short and its title the rest.
  if (cooldownUntil !== undefined && cooldownUntil > now) return { text: `Paused until ${formatDateTime(cooldownUntil, now, true)}`, title: `Paused until ${formatTimeRelative(cooldownUntil, now)}`, tone: "warning" };
  if (quota?.stale) return { text: `Stale · ${formatDateTime(quota.fetchedAt, now, true)}`, title: `Stale · measured ${formatTimeRelative(quota.fetchedAt, now)}`, tone: "warning" };
  if (status === "error") return { text: "Error", tone: "danger" };
  if (status === "setup needed") return { text: "Setup needed", tone: "muted" };
  if (status === "off") return { text: "Off", tone: "muted" };
  return null;
}

/** The expanded part of a row: everything the summary leaves out. */
function quotaDetails(id: string, provider: Provider, quota: Quota, windows: QuotaWindow[], grouped: boolean, now: number, refreshedAt: string | undefined, cooldownUntil = quota?.cooldownUntil, rowKey = id): string {
  const subtitle = quota?.planType ? `${quota.planType} subscription` : provider.description;
  const renewalDate = formatRenewalDate(quota?.subscriptionActiveUntil, now);
  const plan = renewalDate ? `<div class="quota-plan"><span class="quota-renewal">Renews ${escapeHtml(renewalDate)}</span></div>` : "";
  const stale = quota?.stale ? `<div class="quota-error">Stale · last known quota measured ${escapeHtml(formatDateTime(quota.fetchedAt, now))}</div>` : "";
  const credits = quota?.creditBalance;
  const totalBalance = credits ? money(credits.includedUsd + (credits.purchasedUsd ?? 0)) : "";
  const showIncludedBalance = credits && money(credits.includedUsd) !== totalBalance;
  const creditBalance = credits ? `<div class="quota-percent quota-balance quota-credit-balance${showIncludedBalance ? "" : " quota-credit-balance-inline"}"><span class="quota-balance-primary">${escapeHtml(credits.purchasedUsd === null ? `${money(credits.includedUsd)} included balance` : `${totalBalance} balance`)}</span><span class="quota-balance-secondary">${escapeHtml(`${showIncludedBalance ? `${money(credits.includedUsd)} included · ` : ""}${credits.purchasedUsd === null ? "Purchased balance not reported" : `${money(credits.purchasedUsd)} purchased`}`)}</span></div>` : "";
  const resetCredits = activeResetCredits(quota, now);
  const resets = resetCredits.length ? `<div class="quota-resets"><div class="quota-resets-title">Usage limit resets</div>${resetCredits.map((credit) => {
    const expiry = formatRenewalDate(credit.expiresAt, now);
    const soon = expiringSoon(credit.expiresAt, now);
    return `<div class="quota-reset${soon ? " is-expiring" : ""}"><span class="quota-reset-title">${escapeHtml(credit.title)}</span><span class="quota-reset-expiry">${expiry ? `Expires ${escapeHtml(expiry)}` : "Expiration not reported"}</span></div>`;
  }).join("")}</div>` : "";
  let openrouter = "";
  if (id === "openrouter" && quota?.windows?.length) {
    // The summary's ring, read out in full as a bar.
    const meters = openRouterSummaryCells(quota, now, refreshedAt, "bar", rowKey).filter((cell) => cell.meter).map((cell) => cell.html).join("");
    if (meters) openrouter += `<div class="quota-detail-meters">${meters}</div>`;
    const limit = quota.spendingLimit;
    // A remaining amount read before the limit's current period began belongs to the previous one.
    const limitReset = limit?.reset === "daily" || limit?.reset === "weekly" || limit?.reset === "monthly" ? limit.reset : null;
    const limitReadingStale = limitReset !== null && readingPredates(quota, utcPeriod(limitReset, now).start);
    const budget = quota.effectiveBudget;
    const total = quota.windows.find((window) => window.name === "total");
    const month = openRouterMonth(quota, now);
    const monthStale = !limit && openRouterPeriodWindow(quota, "monthly")?.usedValue != null && readingPredates(quota, utcPeriod("monthly", now).start);
    const monthSpent = openRouterPeriodWindow(quota, "monthly")?.usedValue;
    // Without a balance there is no projection, but the month's spend is still worth reading in full.
    const monthOnly = !limit && !month && !monthStale && monthSpent != null ? `<div class="quota-foot"><span>${escapeHtml(`${remainingMoney(monthSpent)} spent this UTC month`)}</span></div>` : "";
    // A key with a spending limit reports the limit, not the month's spend, whether or not it has a balance.
    openrouter += `${month && !limit ? `<div class="quota-foot"><span>${escapeHtml(openRouterMonthSentence(month))}</span></div>` : monthOnly}${monthStale ? `<div class="quota-foot"><span>This month's spend is not read yet; the last reading is from the previous month · refresh to update</span></div>` : ""}${total?.valueLabel ? `<div class="quota-foot"><span>${escapeHtml(`${total.valueLabel} (key, all time)`)}</span></div>` : ""}<div class="quota-resets"><div class="quota-resets-title">Key spending limit</div><div class="quota-foot"><span>${escapeHtml(limit
      ? `${remainingMoney(limit.limitUsd)} · ${limit.reset === null ? "all time" : limit.reset === "unknown" ? "reset period not reported" : `${limit.reset} (UTC)`} · ${limit.remainingUsd === null ? `remaining not reported${limitReadingStale ? " · the last reading is from the previous period, refresh to update" : ""}` : `${remainingMoney(limit.remainingUsd)} remaining${limitReadingStale ? " in the previous period · refresh to update" : ""}`}${limit.includesByok === null ? "" : limit.includesByok ? " · includes BYOK" : " · excludes BYOK"}`
      : "No key spending limit reported")}</span></div></div>${budget ? `<div class="quota-resets"><div class="quota-resets-title">Effective budget</div><div class="quota-foot"><span>${escapeHtml(`${budget.scope.replaceAll("_", " ")} · ${money(budget.limitUsd)} · ${budget.remainingUsd === null ? "remaining not reported" : `${remainingMoney(budget.remainingUsd)} remaining`}`)}</span></div></div>` : ""}${quota.byokWindows?.some((window) => window.name === "total") ? `<div class="quota-resets"><div class="quota-resets-title">BYOK usage · separate from credits</div>${quota.byokWindows.filter((window) => window.name === "total").map((window) => `<div class="quota-foot"><span>${escapeHtml(window.name)}: ${escapeHtml(window.valueLabel)}</span></div>`).join("")}</div>` : ""}`;
  }
  const groups = grouped ? quotaGroupRows(windows, now, refreshedAt, rowKey) : null;
  const listed = id === "openrouter" ? [] : groups ? groups.overflow : windows;
  const listedParts = windowIdParts(listed);
  const windowLines = listed.map((window, index) => quotaDetailWindow(window, now, refreshedAt, id === "ollama" && window.name === "monthly", `${rowKey}:detail:${listedParts[index]}`)).join("");
  const error = quota?.error ? `<div class="quota-error">${escapeHtml(quota.error)}</div>` : "";
  // An OpenRouter key row is paused by its provider's cooldown, so that time is shown on each key's details.
  const cooldown = cooldownUntil && cooldownUntil > now ? `<div class="quota-foot">Retry after ${escapeHtml(formatTimeLeft(cooldownUntil, now))}</div>` : "";
  const body = `${subtitle ? `<div class="quota-detail-sub">${escapeHtml(subtitle)}</div>` : ""}${plan}${stale}${windowLines}${quota?.apiSpend ? apiSpendDetails(quota.apiSpend, now, rowKey) : ""}${quota?.apiCredit ? apiCreditDetails(quota.apiCredit, now, rowKey) : ""}${openrouter}${creditBalance}${resets}${error}${cooldown}`;
  return `${groups?.rows ?? ""}<div class="quota-detail-body">${body}</div>`;
}

/** One provider row (or one OpenRouter key row): summary cells, actions, and details shown when expanded. */
function quotaRow(key: string, id: string, provider: Provider, quota: Quota, providerQuota: Quota = quota, inUseByOpenCode = false): string {
  const now = estimatedServerNow();
  const refreshedAt = quota?.fetchedAt || state.dashboard?.cache?.fetchedAt;
  const windows = id === "openrouter" ? [] : quota?.windows ?? [];
  const grouped = windows.some((window) => window.group);
  const status = provider.status === "disabled" ? "off" : provider.status === "error" ? "error" : provider.configured ? "connected" : "setup needed";
  const cells: QuotaCell[] = id === "openrouter" ? openRouterSummaryCells(quota, now, refreshedAt, "ring", key)
    : grouped ? (id === "antigravity" ? antigravitySummaryCells(windows, now, refreshedAt, key) : null) ?? groupedSummaryCells(windows, now, refreshedAt, "ring", key)
      : windowIdParts(windows).map((part, index) => ({ column: quotaColumn(windows[index]), html: quotaWindowCell(windows[index], now, refreshedAt, undefined, "ring", `${key}:${part}`), percent: windows[index].usedPercent }));
  const message = quota?.error || (provider.configured ? "Not available" : "Configure credentials on server");
  const { placed } = placeQuotaCells(cells);
  // API spend shares the Other column with a plan window there, so neither hides the other. Without plan windows the row
  // says why in their columns, and the spend keeps its own.
  const spend = quota?.apiSpend ? apiSpendCell(quota.apiSpend, now, key) : "";
  if (spend) placed.other = placed.other ? `<div class="quota-cell quota-cell-stack">${placed.other}${spend}</div>` : spend;
  const summaryCells = cells.length ? quotaCellsHtml(placed) : `<div class="quota-row-message${quota?.error ? " is-danger" : ""}${spend ? " has-spend" : ""}">${escapeHtml(message)}</div>${spend}`;
  const resetCredits = activeResetCredits(quota, now);
  const expiring = resetCredits.some((credit) => expiringSoon(credit.expiresAt, now));
  const note = quotaStatusNote(id, status, quota, providerQuota?.cooldownUntil, now);
  const expanded = sameQuotaRow(state.quotaExpanded, key);
  const detailsId = `quota-details-${key.replace(/[^a-z0-9_-]/gi, "-")}`;
  const toggle = `<button class="quota-toggle" type="button" data-toggle-row="${escapeHtml(key)}" data-focus-key="${escapeHtml(`toggle:${key}`)}" aria-expanded="${expanded}" aria-controls="${escapeHtml(detailsId)}" aria-label="${escapeHtml(`${expanded ? "Hide" : "Show"} ${provider.shortName} details`)}">${CHEVRON_ICON}</button>`;
  const actions = `<div class="quota-row-actions">${resetCreditsChip(resetCredits, now, key)}${quotaRefreshButton(key, id, provider, status, providerQuota?.cooldownUntil, now)}${toggle}</div>`;
  // Status text sits under the name rather than among the buttons, so a long note cannot squeeze the window columns.
  const statusNote = note ? `<span class="quota-row-status is-${note.tone}" title="${escapeHtml(note.title ?? note.text)}">${escapeHtml(note.text)}</span>` : "";
  // An OpenRouter key's account balance sits under its name, so the window columns mean the same on every row. So does
  // what is left of the Claude API credit, only while its amounts are current; the details say why when they are not.
  const creditWindow = quota?.apiCredit ? apiCreditWindow(quota.apiCredit, now) : null;
  const creditLeft = creditWindow ? apiCreditLeft(quota!.apiCredit!) : "";
  // The note's empty title keeps the name's own title from showing over the pill's tooltip.
  const creditPill = creditWindow ? quotaPacePill(creditWindow.usedPercent, creditWindow, now, quota!.apiCredit!.dataAt ?? quota!.apiCredit!.fetchedAt, `${key}:api-credit`, "API credit", undefined, "bar") : "";
  const balanceNote = id === "openrouter" && quota?.accountBalanceUsd !== undefined ? `${remainingMoney(quota.accountBalanceUsd)} balance` : creditLeft ? `${creditLeft} API credit` : "";
  // Hovering the amount opens the pill's tooltip, so it has a title only without a pill.
  const balanceTitle = creditLeft && !creditPill ? `About ${creditLeft} of the ${remainingMoney(quota!.apiCredit!.creditUsd!)} monthly API credit left` : "";
  // The title gives the full name, which a narrow column can cut (OpenRouter key labels in particular).
  const nameTitle = [provider.shortName, provider.description].filter(Boolean).join(" · ");
  const name = `<div class="quota-row-name" title="${escapeHtml(nameTitle)}">${sourceIcon(id, 20)}<span class="quota-row-titles"><span class="quota-row-heading"><span class="quota-row-title">${escapeHtml(provider.shortName)}</span>${inUseByOpenCode ? openCodeMark(key) : ""}</span>${creditLeft ? `<span class="quota-row-note is-wrapping${creditPill ? " has-pace" : ""}" title="">${creditPill}<span title="${escapeHtml(balanceTitle)}">${escapeHtml(balanceNote)}</span></span>` : balanceNote ? `<span class="quota-row-note">${escapeHtml(balanceNote)}</span>` : ""}${statusNote}</span></div>`;
  const classes = ["quota-row", expanded ? "is-expanded" : "", expiring ? "has-expiring-reset" : ""].filter(Boolean).join(" ");
  return `<article class="${classes}" data-row-key="${escapeHtml(key)}" data-tool="${escapeHtml(toolId(id))}" style="--tool-color:${toolColorValue(id)}"><div class="quota-row-summary">${name}${summaryCells}${actions}</div><div class="quota-row-details" id="${escapeHtml(detailsId)}"${expanded ? "" : " hidden"}>${quotaDetails(id, provider, quota, windows, grouped, now, refreshedAt, quota?.cooldownUntil ?? providerQuota?.cooldownUntil, key)}</div></article>`;
}

/** OpenRouter has one row however many keys it shows, keyed "openrouter" for several and "openrouter:<key>" for one, so
 * its open details stay open when keys are added or removed. */
function sameQuotaRow(expanded: string | null | undefined, key: string): boolean {
  return expanded === key || (!!expanded && expanded.split(":")[0] === "openrouter" && key.split(":")[0] === "openrouter");
}

/** Two or more OpenRouter keys share one row. Each key is a ring (or its reading) headed by the key's label, so the
 * keys take one line instead of a row each, laid out on a grid of their own rather than the window columns. The row has
 * one refresh button, as the provider refreshes all its keys at once, and its details list each key in turn. */
function openRouterKeysRow(provider: Provider, quota: Quota, keys: Array<{ entry: OpenRouterKeyResult; quota: Quota }>): string {
  const key = "openrouter";
  const now = estimatedServerNow();
  const fallbackAt = state.dashboard?.cache?.fetchedAt;
  const items = keys.map(({ entry, quota: keyQuota }) => {
    const [cell] = openRouterSummaryCells(keyQuota, now, keyQuota?.fetchedAt || fallbackAt, "ring", `${key}:${entry.id}`, entry.label);
    if (cell && entry.status !== "error") return cell.html;
    // A key without a reading says why in a word; the full message is in its title and in the details.
    const failed = entry.status === "error";
    const word = failed ? "Error" : entry.configured ? "Not available" : "Setup needed";
    const title = entry.error || (entry.configured ? "Not available" : "Configure credentials on server");
    return `<div class="quota-cell is-key-message${failed ? " is-danger" : ""}" title="${escapeHtml(`${entry.label} · ${title}`)}">${quotaCellHeading(entry.label)}<div class="quota-cell-reading"><span class="quota-cell-label">${escapeHtml(word)}</span></div></div>`;
  });
  const failed = keys.filter(({ entry }) => entry.status === "error");
  const status = provider.status === "disabled" ? "off" : failed.length || provider.status === "error" ? "error" : provider.configured ? "connected" : "setup needed";
  const base = quotaStatusNote(key, status, quota, quota?.cooldownUntil, now);
  // An error names the failing key, or how many failed, since the row's name no longer says which key it is.
  const note = failed.length && base?.tone === "danger" ? { text: failed.length === 1 ? `Error · ${failed[0].entry.label}` : `Error · ${failed.length} keys`, tone: "danger" as const } : base;
  // The balance is the one account's. When only some keys are on that account, the note names them. The server marks
  // them (creditAccount), failed keys included; a reading cached before it did falls back to the keys carrying the
  // balance, where a failed key, which carries none either way, is not taken as off the account.
  const amount = keys.find(({ entry }) => entry.accountBalanceUsd !== undefined)?.entry.accountBalanceUsd;
  const marked = keys.some(({ entry }) => entry.creditAccount);
  const onAccount = keys.filter(({ entry }) => marked ? entry.creditAccount : entry.accountBalanceUsd !== undefined);
  const partial = marked ? onAccount.length < keys.length : keys.some(({ entry }) => entry.accountBalanceUsd === undefined && entry.status !== "error");
  const balanceNote = amount !== undefined ? `${remainingMoney(amount)} balance${partial ? ` · ${onAccount.map(({ entry }) => entry.label).join(", ")}` : ""}` : "";
  const statusNote = note ? `<span class="quota-row-status is-${note.tone}" title="${escapeHtml(note.title ?? note.text)}">${escapeHtml(note.text)}</span>` : "";
  const nameTitle = `${provider.shortName} · ${keys.map(({ entry }) => entry.label).join(", ")} · credit usage in USD`;
  const name = `<div class="quota-row-name" title="${escapeHtml(nameTitle)}">${sourceIcon(key, 20)}<span class="quota-row-titles"><span class="quota-row-title">${escapeHtml(provider.shortName)}</span>${balanceNote ? `<span class="quota-row-note" title="${escapeHtml(balanceNote)}">${escapeHtml(balanceNote)}</span>` : ""}${statusNote}</span></div>`;
  const expanded = sameQuotaRow(state.quotaExpanded, key);
  const detailsId = `quota-details-${key}`;
  const toggle = `<button class="quota-toggle" type="button" data-toggle-row="${key}" data-focus-key="toggle:${key}" aria-expanded="${expanded}" aria-controls="${detailsId}" aria-label="${escapeHtml(`${expanded ? "Hide" : "Show"} ${provider.shortName} details`)}">${CHEVRON_ICON}</button>`;
  const actions = `<div class="quota-row-actions">${quotaRefreshButton(key, key, provider, status, quota?.cooldownUntil, now)}${toggle}</div>`;
  const sections = keys.map(({ entry, quota: keyQuota }) => `<section class="quota-key-section" aria-label="${escapeHtml(`Key ${entry.label}`)}"><div class="quota-key-section-title">${escapeHtml(entry.label)}</div>${quotaDetails(key, { ...provider, description: "" }, keyQuota, [], false, now, keyQuota?.fetchedAt || fallbackAt, keyQuota?.cooldownUntil ?? quota?.cooldownUntil, `${key}:${entry.id}`)}</section>`).join("");
  return `<article class="quota-row has-key-strip${expanded ? " is-expanded" : ""}" data-row-key="${key}" data-tool="${escapeHtml(toolId(key))}" style="--tool-color:${toolColorValue(key)}"><div class="quota-row-summary">${name}<div class="quota-key-strip">${items.join("")}</div>${actions}</div><div class="quota-row-details" id="${detailsId}"${expanded ? "" : " hidden"}>${sections}</div></article>`;
}

/** A provider's row; two or more OpenRouter keys share one row, and each Codex account has its own. */
function quotaRows(id: string, provider: Provider, quota: Quota): string {
  if (id === "openrouter" && quota?.openrouterKeys?.length) {
    // Keys with an account balance share it, so the month's run-out projection uses their combined spend. A key repeated
    // under several entries is counted once, from whichever of its entries has the balance (the first one may not), and
    // a reading from an earlier month has no spend for this one.
    const monthStart = utcPeriod("monthly", estimatedServerNow()).start;
    const secrets = new Set<string>();
    const sharing = quota.openrouterKeys.filter((entry) => {
      if (entry.accountBalanceUsd === undefined || readingPredates(entry, monthStart) || openRouterPeriodWindow(entry, "monthly")?.usedValue == null) return false;
      const secret = entry.duplicateOf ?? entry.id;
      if (secrets.has(secret)) return false;
      secrets.add(secret);
      return true;
    });
    const pooled = sharing.reduce((sum, entry) => sum + (openRouterPeriodWindow(entry, "monthly")?.usedValue ?? 0), 0);
    // The latest of their reading times: the combined spend is known up to then.
    const latest = Math.max(...sharing.map((entry) => Date.parse(entry.fetchedAt ?? "")).filter(Number.isFinite));
    const sharedFetchedAt = Number.isFinite(latest) ? new Date(latest).toISOString() : undefined;
    const keys = quota.openrouterKeys.map((entry) => ({ entry, quota: entry.accountBalanceUsd === undefined ? entry as Quota
      : { ...entry, sharedMonthlyUsd: pooled, sharedKeys: sharing.length, ...(sharedFetchedAt ? { sharedFetchedAt } : {}) } }));
    if (keys.length > 1) return openRouterKeysRow(provider, quota, keys);
    const [{ entry, quota: keyQuota }] = keys;
    return quotaRow(`openrouter:${entry.id}`, id, { ...provider, shortName: `OpenRouter · ${entry.label}`,
      description: `Key ${entry.label} · credit usage in USD`, configured: entry.configured, status: entry.status }, keyQuota, quota);
  }
  if (id === "codex" && quota?.codexAccounts?.length) {
    // The default account keeps the provider's row key, so its row stays open or focused when others come and go.
    const unlisted = quota.openCodeAccountUnlisted ? `<p class="quota-provider-note">${sourceIcon("opencode", 14)}<span>OpenCode is using a Codex account not listed here.</span></p>` : "";
    return quota.codexAccounts.map((entry) => quotaRow(entry.id === "default" ? id : `${id}:${entry.id}`, id,
      { ...provider, shortName: `${provider.shortName} · ${entry.label}`, configured: entry.configured, status: entry.status }, entry, quota, entry.inUseByOpenCode)).join("") + unlisted;
  }
  return quotaRow(id, id, provider, quota);
}

function quotaColumnsHeader(): string {
  return `<div class="quota-columns" aria-hidden="true"><span>Provider</span>${QUOTA_COLUMNS.map((column) => `<span>${QUOTA_COLUMN_TITLES[column]}</span>`).join("")}<span></span></div>`;
}

/** Whether a focused control in the quota list needs scrolling into view after a redraw: the list shows in the window,
 * below the sticky top bar (the page's scroll padding), but the control is not wholly in the list's view, below its sticky
 * column titles and above the fade over its last rows (the list's scroll paddings). A list off screen is left alone, so a
 * page scrolled away from it does not jump back at each redraw. */
function quotaFocusHidden(control: HTMLElement, grid: HTMLElement): boolean {
  const box = control.getBoundingClientRect();
  const list = grid.getBoundingClientRect();
  const padding = getComputedStyle(grid);
  const pageTop = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
  if (list.bottom <= pageTop || list.top >= window.innerHeight) return false;
  const top = Math.max(list.top + (parseFloat(padding.scrollPaddingTop) || 0), pageTop);
  const bottom = Math.min(list.bottom - (parseFloat(padding.scrollPaddingBottom) || 0), window.innerHeight);
  return box.top < top || box.bottom > bottom;
}

function renderQuotas(data: Dashboard): void {
  // Reopen the focused chip's tooltip after the redraw only if it was open before.
  const tooltipWasOpen = Boolean(activeQuotaTooltip && activeQuotaTooltip.anchor === document.activeElement);
  // A tooltip opened by hover or a click (its chip not focused) comes back too while the pointer is on it or its chip.
  const open = activeQuotaTooltip;
  const pointedKey = open && !tooltipWasOpen && (quotaHoverArea(open.anchor).matches?.(":hover") || open.tooltip.matches?.(":hover")) ? open.anchor.dataset.focusKey : undefined;
  if (activeQuotaTooltip?.anchor.closest("#quota-grid")) closeActiveQuotaTooltip();
  const grid = $("#quota-grid") as HTMLElement;
  // Re-rendering replaces the row buttons; keep keyboard focus on the same row's button and the list where it was.
  const focused = document.activeElement instanceof HTMLElement && grid.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = focused?.closest<HTMLElement>("[data-focus-key]")?.dataset.focusKey;
  const focusRowKey = focused?.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey;
  const scrollTop = grid.scrollTop;
  const rows = providerOrder.filter((id) => data.providers[id]?.enabled).map((id) => quotaRows(id, data.providers[id], data.quotas[id])).join("");
  grid.innerHTML = rows ? `${quotaColumnsHeader()}${rows}` : `<div class="quota-empty-row">No providers enabled. Open Settings to begin.</div>`;
  // Size the list for its new rows before restoring its scroll and following focus, so both measure the list as shown, and
  // mark whether rows are below for the restored scroll (sizing marked it for the top), as the fade's scroll padding the
  // focus check reads depends on it.
  sizeQuotaPanel();
  grid.scrollTop = scrollTop;
  updateQuotaMore();
  // Bind first so restoring focus to a reset chip can reopen its tooltip.
  bindQuotaTooltips();
  if (focusKey) {
    suppressQuotaTooltipFocus = !tooltipWasOpen;
    // OpenRouter's buttons are keyed "openrouter" or "openrouter:<key>" as its key count changes; either finds the one row.
    const [control, row] = focusKey.split(":");
    const same = grid.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focusKey)}"]`)
      ?? ((control === "refresh" || control === "toggle") && row === "openrouter" ? grid.querySelector<HTMLElement>(`[data-focus-key="${control}:openrouter"], [data-focus-key^="${control}:openrouter:"]`) : null);
    // A pill's ring may have gone in the same redraw, so its own fallback is tried after it.
    let fallback: HTMLElement | null = null;
    for (let key = same ? null : quotaFocusFallbackKey(focusKey, focusRowKey); key && !fallback; key = quotaFocusFallbackKey(key, focusRowKey)) {
      fallback = grid.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`);
    }
    const target = same ?? fallback;
    try { target?.focus({ preventScroll: true }); } finally { suppressQuotaTooltipFocus = false; }
    // Focus is kept where it can be seen: a fallback, such as a row's toggle once its bar's pill has gone with a reset, or
    // the same control moved by the redraw, as when a line above it goes, is scrolled wholly into the list's view.
    if (target && document.activeElement === target && quotaFocusHidden(target, grid)) target.scrollIntoView({ block: "nearest" });
  }
  const pointedAnchor = pointedKey ? grid.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(pointedKey)}"]`) : null;
  if (pointedAnchor) quotaTooltipOpeners.get(pointedAnchor)?.();
  scheduleCooldownRender(data);
  // Following focus may have scrolled the list, which changes how many rows are below it.
  updateQuotaMore();
}

function toggleQuotaRow(key: string): void {
  state.quotaExpanded = sameQuotaRow(state.quotaExpanded, key) ? null : key;
  try {
    if (state.quotaExpanded) localStorage.setItem(quotaExpandedStorageKey, state.quotaExpanded);
    else localStorage.removeItem(quotaExpandedStorageKey);
  } catch { /* The open row is a convenience; it is not remembered without storage. */ }
  rerenderQuotas();
  if (state.quotaExpanded) $("#quota-grid").querySelector(`[data-row-key="${CSS.escape(state.quotaExpanded)}"]`)?.scrollIntoView({ block: "nearest" });
}

/** Keep what the page scrolls into view, such as a control focus falls back to after a redraw, clear of the sticky top
 * bar: the page's scroll padding is the bar's height while it sticks, and none once it scrolls away (560px and below).
 * While it sticks, `has-sticky-bar` lets the brand link's target drop its own margin for the bar (styles.css), which the
 * padding now keeps, so the two do not add up. */
function sizePageScrollPadding(): void {
  const bar = $(".topbar") as HTMLElement | null;
  const sticky = bar !== null && getComputedStyle(bar).position === "sticky";
  document.documentElement.style.scrollPaddingTop = sticky ? `${bar.offsetHeight}px` : "";
  document.documentElement.classList.toggle("has-sticky-bar", sticky);
}

/** Caps the provider list so the Usage section starts on screen; the list scrolls inside when it has more rows. */
function sizeQuotaPanel(): void {
  const grid = $("#quota-grid") as HTMLElement | null;
  if (!grid) return;
  // What the list scrolls into view stops below its sticky column titles, as tall as they are drawn (larger text makes
  // them taller than the stylesheet's fallback), with room for a focus ring drawn outside the control (a 2px outline 1px
  // off); with the titles hidden on phones, the stylesheet's own value applies.
  const titles = grid.querySelector<HTMLElement>(".quota-columns");
  grid.style.scrollPaddingTop = titles && titles.offsetParent !== null ? `${Math.ceil(titles.getBoundingClientRect().height) + 4}px` : "";
  // The same width at which rows switch to their stacked layout (styles.css).
  const phone = window.matchMedia("(max-width: 720px)").matches;
  const top = grid.getBoundingClientRect().top + window.scrollY;
  // Room kept below the list for the Usage heading, totals and the top of the chart.
  const reserve = phone ? 185 : 340;
  let height = window.innerHeight - top - reserve;
  if (phone) height = Math.min(height, window.innerHeight * 0.45);
  grid.style.maxHeight = `${quotaWholeRowsHeight(grid, Math.max(150, Math.floor(height)))}px`;
  updateQuotaMore();
}

/** The list's height when its rows do not all fit in `cap`: as many whole rows as fit, then a short look at the next one
 * under the fade, so no row is cut through its rings. The fade (styles.css) covers the look, the gap and part of the last
 * row's bottom padding. A list that fits, or whose first row alone is taller than `cap`, keeps `cap`, and so does one
 * with an open row: opening a row scrolls it into view, wherever it is, and rounding would leave its details less room
 * than the list has with every row closed. */
function quotaWholeRowsHeight(grid: HTMLElement, cap: number): number {
  const PEEK = 24;
  const rows = Array.from(grid.querySelectorAll<HTMLElement>(".quota-row"));
  const last = rows[rows.length - 1];
  if (!last || last.offsetTop + last.offsetHeight <= cap) return cap;
  if (rows.some((row) => row.classList.contains("is-expanded"))) return cap;
  let height = 0;
  for (const next of rows.slice(1)) {
    if (next.offsetTop + PEEK > cap) break;
    height = next.offsetTop + PEEK;
  }
  return height || cap;
}

/** Rows whose summary line is mostly below the visible part of the list; an open row's details do not count. */
function quotaRowsBelow(grid: HTMLElement): HTMLElement[] {
  const bottom = grid.scrollTop + grid.clientHeight;
  return Array.from(grid.querySelectorAll<HTMLElement>(".quota-row")).filter((row) => {
    const summary = row.querySelector<HTMLElement>(".quota-row-summary") ?? row;
    return summary.offsetTop + summary.offsetHeight / 2 > bottom;
  });
}

/** The line under a scrolled list: how many rows are below, and whether one of them has a reset about to expire. */
function updateQuotaMore(): void {
  const grid = $("#quota-grid") as HTMLElement | null;
  const more = $("#quota-more") as HTMLButtonElement | null;
  if (!grid || !more) return;
  const hidden = quotaRowsBelow(grid);
  grid.classList.toggle("has-more", hidden.length > 0);
  more.hidden = hidden.length === 0;
  if (!hidden.length) return;
  const expiring = hidden.filter((row) => row.classList.contains("has-expiring-reset")).length;
  more.innerHTML = `${hidden.length} more <span aria-hidden="true">⌄</span>${expiring ? ` · <span class="quota-more-warning">⏳ ${expiring} ${expiring === 1 ? "reset" : "resets"} expiring soon</span>` : ""}`;
}

const refreshedQuotaTimers = new Map<string, number>();
let quotaGridLoads = 0;
let cooldownRenderTimer: number | null = null;

// Re-enable paused badges when the earliest cooldown ends instead of waiting for the 60s re-render.
function scheduleCooldownRender(data: Dashboard): void {
  if (cooldownRenderTimer !== null) window.clearTimeout(cooldownRenderTimer);
  cooldownRenderTimer = null;
  const now = estimatedServerNow();
  const ends = Object.values(data.quotas).map((quota) => quota?.cooldownUntil).filter((until): until is number => until !== undefined && until > now);
  if (!ends.length) return;
  const delay = Math.min(Math.min(...ends) - now + 250, 2_147_483_647);
  cooldownRenderTimer = window.setTimeout(() => { cooldownRenderTimer = null; rerenderQuotas(); }, delay);
}

function rerenderQuotas(): void {
  if (state.dashboard) renderQuotas(state.dashboard);
}

async function refreshProviderQuota(id: string): Promise<void> {
  const current = state.dashboard?.quotas[id];
  if (state.quotaRefreshing.has(id) || state.quotaGridRefreshing || (current?.cooldownUntil !== undefined && current.cooldownUntil > estimatedServerNow())) return;
  const timer = refreshedQuotaTimers.get(id);
  if (timer !== undefined) window.clearTimeout(timer);
  refreshedQuotaTimers.delete(id);
  state.quotaRefreshed.delete(id);
  state.quotaRefreshing.add(id);
  rerenderQuotas();
  const name = state.dashboard?.providers[id]?.shortName || id;
  let updated = false;
  const noteVersion = askServerVersion();
  try {
    const response = await fetch(`/api/v1/quotas/${encodeURIComponent(id)}/refresh`, { method: "POST" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as { version: string; serverNow: string; provider: Provider; quota: Dashboard["quotas"][string] };
    sampleServerClock(data.serverNow);
    noteVersion(data.version);
    // A full dashboard load may have replaced state meanwhile; this result is still the newest for this provider.
    // Drop it if the provider was disabled while the request ran, so its card does not come back.
    if (!state.dashboard?.providers[id]?.enabled) return;
    state.dashboard = { ...state.dashboard, providers: { ...state.dashboard.providers, [id]: data.provider }, quotas: { ...state.dashboard.quotas, [id]: data.quota } };
    renderStatus(state.dashboard);
    // HTTP 200 also carries upstream failures, stale measurements, cooldown copies and replayed results during a
    // cooldown; only a fresh result earns the ✓.
    const cooldownUntil = data.quota?.cooldownUntil;
    updated = data.quota?.status !== "error" && !data.quota?.cached && !data.quota?.stale && !(cooldownUntil !== undefined && cooldownUntil > estimatedServerNow());
  } catch {
    // Network and parse errors carry browser-specific text; name the provider instead.
    showToast(`${name} quota refresh failed`);
  } finally {
    state.quotaRefreshing.delete(id);
    if (updated) {
      state.quotaRefreshed.add(id);
      refreshedQuotaTimers.set(id, window.setTimeout(() => { refreshedQuotaTimers.delete(id); state.quotaRefreshed.delete(id); rerenderQuotas(); }, 2_000));
    }
    rerenderQuotas();
  }
}

$("#quota-grid").addEventListener("click", (event: MouseEvent) => {
  const target = element(event.target);
  const refresh = target.closest<HTMLButtonElement>("[data-refresh-provider]");
  if (refresh?.dataset.refreshProvider) { void refreshProviderQuota(refresh.dataset.refreshProvider); return; }
  const toggle = target.closest<HTMLButtonElement>("[data-toggle-row]");
  if (toggle?.dataset.toggleRow) { toggleQuotaRow(toggle.dataset.toggleRow); return; }
  // Clicking anywhere else on a row's summary opens it, except on its tick markers and other controls.
  if (target.closest("button, a, .quota-now-tooltip")) return;
  // The text and gap beside a ring belong to it: a tap there opens the ring's tooltip, as a tap on the ring does.
  const ring = target.closest(".quota-cell.has-ring")?.querySelector<HTMLButtonElement>(".quota-ring");
  if (ring) { ring.focus({ preventScroll: true }); quotaTooltipOpeners.get(ring)?.(); return; }
  const key = target.closest<HTMLElement>(".quota-row-summary")?.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey;
  if (key) toggleQuotaRow(key);
});
$("#quota-more").addEventListener("click", () => {
  const grid = $("#quota-grid") as HTMLElement;
  const hidden = quotaRowsBelow(grid);
  const target = hidden.find((row) => row.classList.contains("has-expiring-reset")) ?? hidden[0];
  if (!target) return;
  // Bring the row to the top of the list, just under the sticky column titles when they show.
  const header = grid.querySelector<HTMLElement>(".quota-columns");
  const offset = header && header.offsetParent !== null ? header.offsetHeight : 0;
  grid.scrollTo({ top: target.offsetTop - offset, behavior: "smooth" });
  // The button can disappear once the last rows are in view, so keyboard focus moves to the revealed row.
  target.querySelector<HTMLElement>("[data-toggle-row]")?.focus({ preventScroll: true });
});
/** A ring's or tick's tooltip is fixed to the viewport, so it would stay behind when the list or the page scrolls or the
 * window changes size. While its ring or tick has focus (tabbing onto one out of view scrolls the list; a click or tap
 * focuses it too) it follows the ring, but only as long as the ring is in the list's visible area and in the window.
 * Otherwise it closes. A resize, unlike a scroll, keeps a hovered ring's tooltip too while the ring is in view. A tooltip
 * outside the list, such as the Build number's, follows its control until that leaves the window or goes under the top
 * bar; one opened by keyboard focus stays while the page scrolls to its control. */
function followQuotaTooltip(resized: boolean): void {
  const active = activeQuotaTooltip;
  if (!active) return;
  if (!active.anchor.closest("#quota-grid")) {
    if (active.seen && !quotaAnchorInWindow(active.anchor)) closeActiveQuotaTooltip();
    return;
  }
  // The visible area starts below the sticky column titles when they show, since a ring under them is hidden.
  const grid = $("#quota-grid") as HTMLElement;
  const rect = grid.getBoundingClientRect();
  const header = grid.querySelector<HTMLElement>(".quota-columns");
  const list = { top: rect.top + (header && header.offsetParent !== null ? header.offsetHeight : 0), bottom: rect.bottom };
  const anchor = active.anchor.getBoundingClientRect();
  if ((resized || active.anchor === document.activeElement) && quotaAnchorInList(anchor, list) && quotaAnchorInList(anchor, { top: 0, bottom: window.innerHeight })) positionQuotaTooltip(active.anchor, active.tooltip);
  else closeActiveQuotaTooltip();
}
$("#quota-grid").addEventListener("scroll", () => {
  followQuotaTooltip(false);
  updateQuotaMore();
}, { passive: true });
window.addEventListener("scroll", () => followQuotaTooltip(false), { passive: true });
window.addEventListener("resize", () => { sizePageScrollPadding(); sizeQuotaPanel(); followQuotaTooltip(true); });
// The top bar above the list can change height (it wraps on narrow screens), which moves the list and the page's
// scroll padding.
if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => { sizePageScrollPadding(); sizeQuotaPanel(); }).observe($(".topbar"));
sizePageScrollPadding();

function recordTokens(record: UsageRecord): number {
  return record.inputTokens + record.cachedInputTokens + record.cacheCreationTokens + record.outputTokens + record.reasoningTokens;
}

function hostHealthy(host: UsageHost): boolean {
  return ["ok", "online"].includes(host.status) && !host.error && !host.stale && host.included !== false && host.complete !== false;
}

function enabledUsageProviders(usage: Usage): Set<string> | null {
  if (!usage.providers) return null;
  const providers = new Set(usage.providers);
  if (providers.size > 0) providers.add("shared");
  return providers;
}

function recordsForHosts(usage: Usage, selectedHostIds: Set<string>): UsageRecord[] {
  const providers = enabledUsageProviders(usage);
  return (usage.records || []).filter((record) => record.hostId !== undefined && selectedHostIds.has(record.hostId) && (!providers || providers.has(record.provider)));
}

function filterUsageBySources(usage: Usage, sources: Set<string>): Usage {
  if (chartByFamily()) {
    const records = usage.records?.filter((record) => sources.has(record.provider));
    const selected = records?.filter((record) => state.familySelections.get(modelFamily(record.model)) !== false);
    // With every family hidden, usage is a known zero, like with every tool hidden. No providers says so.
    return { ...usage, providers: records?.length && !selected?.length ? [] : [...sources], records: selected };
  }
  const providers = [...sources].filter((provider) => state.sourceSelections.get(provider) !== false);
  const selected = new Set(providers);
  return { ...usage, providers, records: usage.records?.filter((record) => selected.has(record.provider)) };
}

function summarizeSelectedRecords(records: UsageRecord[]): Pick<Usage, "daily" | "byModel" | "byProvider" | "totalCostUsd" | "totalTokens" | "missingPricing"> {
  const daily = new Map<string, UsageDay>();
  const byModel = new Map<string, UsageModel>();
  const byProvider = new Map<string, PricingStatus & { provider: string; costUsd: number; totalTokens: number }>();
  for (const record of records) {
    const totalTokens = recordTokens(record);
    const day = daily.get(record.date) || { date: record.date, costUsd: 0, totalTokens: 0, missingPricing: false, byProvider: {}, byModel: [] };
    day.costUsd += record.costUsd;
    day.totalTokens += totalTokens;
    const dayProvider = day.byProvider?.[record.provider] || { costUsd: 0, totalTokens: 0, missingPricing: false };
    dayProvider.costUsd += record.costUsd;
    dayProvider.totalTokens += totalTokens;
    day.byProvider = { ...day.byProvider, [record.provider]: dayProvider };
    let dayGroup = day.byModel?.find((group) => group.provider === record.provider);
    if (!dayGroup) {
      dayGroup = { provider: record.provider, models: [] };
      day.byModel = [...(day.byModel || []), dayGroup];
    }
    let dayModel = dayGroup.models.find((model) => model.model === record.model);
    if (!dayModel) {
      dayModel = { model: record.model, costUsd: 0, totalTokens: 0 };
      dayGroup.models.push(dayModel);
    }
    dayModel.costUsd += record.costUsd;
    dayModel.totalTokens = (dayModel.totalTokens || 0) + totalTokens;
    daily.set(record.date, day);

    const modelKey = `${record.provider}\u0000${record.model}`;
    const model = byModel.get(modelKey) || { provider: record.provider, model: record.model, costUsd: 0, totalTokens: 0, missingPricing: false };
    model.costUsd += record.costUsd;
    model.totalTokens = (model.totalTokens || 0) + totalTokens;
    byModel.set(modelKey, model);
    const provider = byProvider.get(record.provider) || { provider: record.provider, costUsd: 0, totalTokens: 0, missingPricing: false };
    provider.costUsd += record.costUsd;
    provider.totalTokens += totalTokens;
    byProvider.set(record.provider, provider);
    for (const aggregate of [day, dayProvider, dayModel, model, provider]) {
      aggregate.missingPricing = Boolean(aggregate.missingPricing || record.missingPricing);
    }
  }
  return {
    missingPricing: records.some((record) => record.missingPricing),
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    byModel: [...byModel.values()].sort((a, b) => b.costUsd - a.costUsd),
    byProvider: [...byProvider.values()].sort((a, b) => b.costUsd - a.costUsd),
    totalCostUsd: records.reduce((total, record) => total + record.costUsd, 0),
    totalTokens: records.reduce((total, record) => total + recordTokens(record), 0),
  };
}

function hostUsable(usage: Usage, host: UsageHost): boolean {
  if (host.usable !== undefined) return host.usable;
  return Boolean(usage.records?.some((record) => record.hostId === host.hostId));
}

function hostHasRecords(usage: Usage, host: UsageHost): boolean {
  return Boolean(usage.records?.some((record) => record.hostId === host.hostId));
}

function reconcileHostSelections(usage: Usage): { hosts: UsageHost[]; usableHosts: UsageHost[]; selectedHostIds: Set<string> } {
  const hosts = usage.hosts || [];
  const usableHosts = hosts.filter((host) => hostUsable(usage, host));
  for (const host of usableHosts) {
    if (!state.hostSelections.has(host.hostId)) state.hostSelections.set(host.hostId, true);
  }
  return { hosts, usableHosts, selectedHostIds: new Set(usableHosts.filter((host) => state.hostSelections.get(host.hostId) !== false).map((host) => host.hostId)) };
}

function filterUsageByHosts(usage: Usage, selectedHostIds: Set<string>): Usage {
  if (!usage.records) return { ...usage, daily: [], byModel: [], byProvider: [], totalCostUsd: selectedHostIds.size && usage.providers?.length !== 0 ? Number.NaN : 0, totalTokens: 0, missingPricing: false };
  const records = recordsForHosts(usage, selectedHostIds);
  return { ...usage, records, ...summarizeSelectedRecords(records) };
}

function emptyUsageDay(date: string): UsageDay {
  return { date, costUsd: 0, totalTokens: 0, byProvider: {}, byModel: [] };
}

function usageDaysForRange(usage: Usage): UsageDay[] {
  const sourceDays = usage.daily || [];
  const daily = new Map(sourceDays.map((day) => [day.date, day]));
  const from = usage.from || sourceDays[0]?.date;
  const to = usage.to || sourceDays[sourceDays.length - 1]?.date;
  if (!from || !to || from > to || !calendarDate(from) || !calendarDate(to)) return sourceDays;
  const days: UsageDay[] = [];
  for (let date = from; date <= to; date = shiftDate(date, 1)) days.push(daily.get(date) || emptyUsageDay(date));
  return days;
}

function usagePeriodStart(date: string, representation: ConcreteRepresentation): string {
  const parsed = calendarDate(date);
  if (!parsed || representation === "day") return date;
  if (representation === "month") return `${parsed.getUTCFullYear()}-${String(parsed.getUTCMonth() + 1).padStart(2, "0")}-01`;
  const weekday = parsed.getUTCDay();
  parsed.setUTCDate(parsed.getUTCDate() - (weekday === 0 ? 6 : weekday - 1));
  return parsed.toISOString().slice(0, 10);
}

function addUsageDay(bucket: UsageBucket, day: UsageDay): void {
  bucket.missingPricing = Boolean(bucket.missingPricing || day.missingPricing);
  bucket.costUsd += day.costUsd;
  bucket.totalTokens += day.totalTokens;
  bucket.from = day.date < bucket.from ? day.date : bucket.from;
  bucket.to = day.date > bucket.to ? day.date : bucket.to;
  bucket.days.push(day);
  for (const [provider, value] of Object.entries(day.byProvider || {})) {
    const current = bucket.byProvider?.[provider] || { costUsd: 0, totalTokens: 0, missingPricing: false };
    current.costUsd += value.costUsd;
    current.totalTokens += value.totalTokens;
    current.missingPricing = Boolean(current.missingPricing || value.missingPricing);
    bucket.byProvider = { ...(bucket.byProvider || {}), [provider]: current };
  }
  for (const group of day.byModel || []) {
    let target = bucket.byModel?.find((item) => item.provider === group.provider);
    if (!target) {
      target = { provider: group.provider, models: [] };
      bucket.byModel = [...(bucket.byModel || []), target];
    }
    for (const model of group.models) {
      const current = target.models.find((item) => item.model === model.model);
      if (current) {
        current.costUsd += model.costUsd;
        current.missingPricing = Boolean(current.missingPricing || model.missingPricing);
        current.totalTokens = (current.totalTokens || 0) + (model.totalTokens || 0);
      } else {
        target.models.push({ ...model, totalTokens: model.totalTokens || 0 });
      }
    }
  }
}

function usageBuckets(usage: Usage, representation: ConcreteRepresentation): UsageBucket[] {
  const buckets = new Map<string, UsageBucket>();
  for (const day of usageDaysForRange(usage)) {
    const key = usagePeriodStart(day.date, representation);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { ...emptyUsageDay(day.date), from: day.date, to: day.date, days: [] };
      buckets.set(key, bucket);
    }
    addUsageDay(bucket, day);
  }
  return [...buckets.values()].sort((a, b) => a.from.localeCompare(b.from));
}

function usageBucketLabel(bucket: UsageBucket, representation: ConcreteRepresentation): string {
  return representation === "day" ? formatCalendarDay(bucket.date) : compactUsageDateRange(bucket.from, bucket.to);
}

function todaySpend(
  usage: Usage,
  hosts: UsageHost[],
  usableHosts: UsageHost[],
  selectedHostIds: Set<string>,
): PricingStatus & { amount: number; known: boolean; partial: boolean } {
  if (usage.providers?.length === 0) return { amount: 0, known: true, partial: false };
  const noHostsSelected = usableHosts.length > 0 && selectedHostIds.size === 0;
  const coverage = usageRangeCoverage(usage, hosts, selectedHostIds, noHostsSelected, true);
  const nonSnapshotComplete = !coverage.usesSnapshotCoverage && coverage.complete;
  // An explicit empty selection is a valid zero. No usable hosts means there
  // is no trustworthy source from which to infer a zero, unless the selected
  // non-snapshot sources are complete on their own.
  if (!usableHosts.length && !nonSnapshotComplete) return { amount: 0, known: false, partial: false };
  if (noHostsSelected) return { amount: 0, known: true, partial: false };
  if (!usage.records || !usage.to) return { amount: 0, known: false, partial: false };
  const selectedHosts = hosts.filter((host) => selectedHostIds.has(host.hostId));
  const records = recordsForHosts(usage, selectedHostIds);
  const currentRecords = records.filter((record) => record.date === usage.to);
  const hasTrustworthyAmount = emptyUsageKnown(usage, hosts, selectedHostIds, { lastDateOnly: true }) || currentRecords.length > 0;
  return {
    amount: currentRecords.reduce((total, record) => total + record.costUsd, 0),
    missingPricing: currentRecords.some((record) => record.missingPricing),
    known: hasTrustworthyAmount,
    partial: hasTrustworthyAmount && !nonSnapshotComplete && (!coverage.sourcesComplete || selectedHosts.some((host) => !hostHealthy(host))),
  };
}

function renderSpendMetrics(usage: Usage, hosts: UsageHost[], usableHosts: UsageHost[], selectedUsage: Usage, selectedHostIds: Set<string>): void {
  const dateRange = compactUsageDateRange(usage.from, usage.to);
  const noHostsSelected = usableHosts.length > 0 && selectedHostIds.size === 0;
  const selectedHosts = hosts.filter((host) => selectedHostIds.has(host.hostId));
  const coverage = usageRangeCoverage(usage, hosts, selectedHostIds, noHostsSelected);
  const nonSnapshotZeroKnown = Boolean(usage.records) && !coverage.usesSnapshotCoverage && coverage.complete;
  const periodKnown = usage.providers?.length === 0 || noHostsSelected || nonSnapshotZeroKnown || Boolean(selectedUsage.records?.length) || (coverage.sourcesComplete && selectedHosts.some(hostHealthy));
  const periodAmount = selectedUsage.totalCostUsd;
  const representation = activeRepresentation();
  const average = periodKnown ? usageAverage(usage, hosts, selectedUsage, selectedHostIds, noHostsSelected, representation) : null;
  $("#usage-total").textContent = spend(periodKnown ? periodAmount : Number.NaN, selectedUsage.missingPricing);
  ($("#usage-average") as HTMLElement).hidden = average === null;
  if (average !== null) {
    $("#usage-average-label").textContent = `${usageAverageLabel(representation)} `;
    $("#usage-average-value").textContent = spend(average, selectedUsage.missingPricing);
    $("#usage-average-unit").textContent = `/${representation}`;
  }
  $("#usage-total-caption").textContent = usagePresetLabel(state.range);
  $("#usage-total-date").textContent = dateRange;

  const todayMetric = $("#today-metric") as HTMLElement;
  todayMetric.hidden = state.range === "today";
  if (todayMetric.hidden) return;
  const today = todaySpend(usage, hosts, usableHosts, selectedHostIds);
  $("#today-total").textContent = spend(today.known ? today.amount : Number.NaN, today.missingPricing);
  $("#today-caption").textContent = `Today so far${today.partial ? " · partial" : ""}`;
}

function renderTopModels(usage: Usage, hosts: UsageHost[], usableHosts: UsageHost[], selectedUsage: Usage, selectedHostIds: Set<string>): void {
  const todayOnly = state.range === "today" || state.modelsRange === "today";
  $("#models-range-picker").hidden = state.range === "today";
  document.querySelectorAll<HTMLButtonElement>("[data-models-range]").forEach((button) => {
    const active = button.dataset.modelsRange === state.modelsRange;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
    button.onclick = () => {
      state.modelsRange = button.dataset.modelsRange === "selected" ? "selected" : "today";
      renderTopModels(usage, hosts, usableHosts, selectedUsage, selectedHostIds);
    };
  });
  const today = todayOnly ? todaySpend(usage, hosts, usableHosts, selectedHostIds) : null;
  const models = todayOnly ? summarizeSelectedRecords((selectedUsage.records || []).filter((record) => record.date === usage.to)).byModel : selectedUsage.byModel;
  const status = $("#models-status");
  status.hidden = !today?.partial;
  status.textContent = today?.partial ? "Today's usage is incomplete. Showing available models." : "";
  const sourceNames = usageSourceName;
  const noHostsSelected = usableHosts.length > 0 && selectedHostIds.size === 0;
  let emptyMessage = "No model breakdown available.";
  if (usage.providers?.length === 0) emptyMessage = chartByFamily() ? "No model families selected." : "No agents selected.";
  else if (noHostsSelected) emptyMessage = "No hosts selected.";
  else if (today) emptyMessage = !today.known ? "Today's usage is unavailable." : today.partial ? "No model breakdown available for today's incomplete usage." : "No model usage today.";
  // Missing model records establish zero only when the selected data is trustworthy.
  const emptyDetailsKnown = (provider: string): boolean => usage.providers?.length === 0 || noHostsSelected
    || emptyUsageKnown({ ...usage, providers: [provider] }, hosts, selectedHostIds, { lastDateOnly: todayOnly, everyHost: true });
  $("#models-list").innerHTML = models?.length ? models.map((model, index) => `<button class="model-row" type="button" aria-haspopup="dialog" aria-controls="model-details-dialog" data-model="${escapeHtml(model.model)}" data-provider="${escapeHtml(model.provider)}" data-model-index="${index}"><span class="model-rank">${String(index + 1).padStart(2, "0")}</span><span class="model-name"><span class="model-name-text" title="${escapeHtml(model.model)}">${escapeHtml(model.model)}</span>${model.provider ? `<small class="model-provider">${sourceIcon(model.provider)}<span class="model-provider-name" title="${escapeHtml(sourceNames(model.provider))}">${escapeHtml(sourceNames(model.provider))}</span></small>` : ""}</span><span class="model-value">${modelSpend(model)}</span></button>`).join("") : `<div class="quota-empty">${escapeHtml(emptyMessage)}</div>`;
  document.querySelectorAll<HTMLButtonElement>("#models-list .model-row").forEach((button) => button.addEventListener("click", () => {
    const model = models?.[Number(button.dataset.modelIndex)];
    if (model) openModelDetails(model, selectedUsage, emptyDetailsKnown(model.provider));
  }));
  if (activeModelDetails && $("#model-details-dialog").open) renderModelDetails(selectedUsage, emptyDetailsKnown(activeModelDetails.provider));
}

function modelUsageDetails(usage: Usage, identity: { model: string; provider: string }, todayOnly: boolean, emptyKnown = true): ReturnType<typeof summarizeSelectedRecords> | null {
  if (!usage.records || (todayOnly && !usage.to)) return null;
  const records = usage.records.filter((record) => record.model === identity.model && record.provider === identity.provider
    && (!usage.from || record.date >= usage.from) && (!usage.to || record.date <= usage.to)
    && (!todayOnly || record.date === usage.to));
  if (!records.length && !emptyKnown) return null;
  return summarizeSelectedRecords(records);
}

function renderModelDetails(usage: Usage, emptyKnown = true): void {
  if (!activeModelDetails) return;
  const todayOnly = state.range === "today" || state.modelsRange === "today";
  const details = modelUsageDetails(usage, activeModelDetails, todayOnly, emptyKnown);
  $("#model-details-title").textContent = activeModelDetails.model;
  $("#model-details-provider").innerHTML = `${sourceIcon(activeModelDetails.provider)}${escapeHtml(usageSourceName(activeModelDetails.provider))}`;
  $("#model-details-scope").textContent = todayOnly ? `Today · ${usage.to ? formatCalendarDay(usage.to) : "Date unavailable"}` : `Selected range · ${compactUsageDateRange(usage.from, usage.to)}`;
  $("#model-details-stats").innerHTML = details
    ? `<span><strong>${spend(details.totalCostUsd, details.missingPricing)}</strong> total${details.missingPricing ? " · Pricing unavailable for some usage" : ""}</span><span><strong>${formatTokens(details.totalTokens)}</strong> tokens</span>`
    : `<span>Cost unavailable</span><span>Token count unavailable</span>`;
  $("#model-details-content").innerHTML = !details ? `<p class="quota-empty">Daily breakdown unavailable.</p>`
    : details.daily?.length ? `<section class="detail-group detail-days"><h3>By day</h3>${[...details.daily].reverse().map((day) => `<div class="detail-model"><span>${escapeHtml(day.date)}</span><span>${spend(day.costUsd, day.missingPricing)} · ${formatTokens(day.totalTokens)} tokens${day.missingPricing ? " · Pricing unavailable" : ""}</span></div>`).join("")}</section>`
    : `<p class="quota-empty">No usage in the current scope.</p>`;
}

function openModelDetails(model: UsageModel, usage: Usage, emptyKnown = true): void {
  activeModelDetails = { model: model.model, provider: model.provider };
  renderModelDetails(usage, emptyKnown);
  $("#model-details-dialog").showModal();
}

// Close a modal when a press both starts and ends on its backdrop, so a text
// selection dragged out of the dialog does not dismiss it.
function closeOnBackdropClick(dialog: HTMLDialogElement): void {
  const outsideDialog = (event: MouseEvent): boolean => {
    const bounds = dialog.getBoundingClientRect();
    return event.target === dialog && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom);
  };
  let backdropPointerDown = false;
  dialog.addEventListener("pointerdown", (event) => { backdropPointerDown = outsideDialog(event); });
  dialog.addEventListener("click", (event) => {
    if (backdropPointerDown && outsideDialog(event)) dialog.close();
    backdropPointerDown = false;
  });
}

function bindModelDetailsDialog(): void {
  const dialog = $("#model-details-dialog") as HTMLDialogElement;
  $("#close-model-details").addEventListener("click", () => dialog.close());
  closeOnBackdropClick(dialog);
  dialog.addEventListener("close", () => {
    const identity = activeModelDetails;
    activeModelDetails = null;
    const trigger = Array.from(document.querySelectorAll<HTMLButtonElement>("#models-list .model-row")).find((button) => button.dataset.model === identity?.model && button.dataset.provider === identity?.provider);
    const fallback = document.querySelector<HTMLButtonElement>(state.range === "today" ? '[data-range="today"]' : `[data-models-range="${state.modelsRange}"]`);
    (trigger || fallback)?.focus();
  });
}

// Deselecting every usable host is a valid zero. Having no usable host is not.
function allHostsDeselected(usage: Usage, selectedHostIds: Set<string>): boolean {
  return selectedHostIds.size === 0 && (usage.hosts || []).some((host) => hostUsable(usage, host));
}

function sourceUsageTooltip(usage: Usage, provider: string, selectedHostIds: Set<string>): string {
  const hosts = (usage.hosts || []).filter((host) => selectedHostIds.has(host.hostId));
  const records = recordsForHosts(usage, selectedHostIds).filter((record) => chartGroupOf(record) === provider);
  const currentRecords = records.filter((record) => record.date === usage.to);
  const emptySelection = allHostsDeselected(usage, selectedHostIds);
  // Any tool can have used a family, so a family is known to be unused only when every tool's usage is known.
  const sourceUsage = chartByFamily() ? usage : { ...usage, providers: [provider] };
  const row = (label: string, items: UsageRecord[], known: boolean): string => {
    const total = summarizeSelectedRecords(items);
    const value = known ? `${spend(total.totalCostUsd, total.missingPricing)} · ${total.totalTokens?.toLocaleString("en-US")} tokens` : "Usage unavailable";
    return `<span class="agent-tooltip-row"><span class="agent-tooltip-label">${escapeHtml(label)}</span><span class="agent-tooltip-value">${value}</span></span>`;
  };
  const periodKnown = emptySelection || Boolean(usage.records && (records.length || emptyUsageKnown(sourceUsage, usage.hosts || [], selectedHostIds)));
  const todayKnown = emptySelection || Boolean(usage.records && usage.to && (currentRecords.length || emptyUsageKnown(sourceUsage, usage.hosts || [], selectedHostIds, { lastDateOnly: true })));
  const partial = hosts.some((host) => !hostHealthy(host));
  return `<span class="agent-tooltip-heading">${chartByFamily() || hasSourceIcon(provider) ? sourceIcon(provider, 14, true) : ""}<strong>${escapeHtml(usageSourceName(provider))}</strong></span>${state.range === "today" ? "" : row(usagePresetLabel(state.range), records, periodKnown)}${row("Today so far", currentRecords, todayKnown)}${partial ? '<span class="agent-tooltip-note">Selected machines have incomplete usage.</span>' : ""}${records.some((record) => record.missingPricing) ? '<span class="agent-tooltip-note">+ Pricing unavailable for some usage.</span>' : ""}`;
}

function sourceUsageIsZero(usage: Usage, provider: string, selectedHostIds: Set<string>): boolean {
  if (allHostsDeselected(usage, selectedHostIds)) return true;
  if (!usage.records) return false;
  const records = recordsForHosts(usage, selectedHostIds).filter((record) => chartGroupOf(record) === provider);
  if (records.some((record) => record.costUsd !== 0 || recordTokens(record) !== 0 || record.missingPricing)) return false;
  // Incomplete data cannot establish that an agent has no usage.
  return emptyUsageKnown(chartByFamily() ? usage : { ...usage, providers: [provider] }, usage.hosts || [], selectedHostIds, { everyHost: true });
}

function bindSourceTooltips(usage: Usage, selectedHostIds: Set<string>): void {
  if (activeQuotaTooltip?.anchor.matches("[data-usage-source]")) closeActiveQuotaTooltip();
  document.querySelectorAll<HTMLButtonElement>("[data-usage-source]").forEach((button, index) => {
    button.setAttribute("data-zero-usage", String(sourceUsageIsZero(usage, button.dataset.usageSource!, selectedHostIds)));
    const tooltip = document.createElement("span");
    tooltip.className = "quota-now-tooltip agent-usage-tooltip";
    tooltip.id = `agent-usage-tooltip-${index}`;
    tooltip.hidden = true;
    tooltip.setAttribute("role", "tooltip");
    tooltip.innerHTML = sourceUsageTooltip(usage, button.dataset.usageSource!, selectedHostIds);
    button.setAttribute("aria-describedby", tooltip.id);
    button.appendChild(tooltip);
    // Clicking already rerenders and focuses the replacement button. Do not
    // reopen a tooltip on the detached button from the preceding render.
    bindQuotaTooltipTrigger(button, tooltip, false);
  });
}

function renderUsage(usage: Usage, scrollMode: "newest" | "preserve" = "preserve"): void {
  closeHostStatusPopover();
  if (scrollMode === "preserve") {
    const scroll = document.querySelector<HTMLElement>(".chart-scroll");
    if (scroll) state.chartScrollLeft = scroll.scrollLeft;
  }
  const { hosts, usableHosts, selectedHostIds } = reconcileHostSelections(usage);
  const enabledSources = new Set(usage.providers || []);
  if (enabledSources.size && usage.records?.some((record) => record.provider === "shared")) enabledSources.add("shared");
  const sourceUsage = filterUsageBySources(usage, enabledSources);
  const selectedUsage = filterUsageByHosts(sourceUsage, selectedHostIds);
  $("#pricing-status").hidden = !selectedUsage.missingPricing && !usage.error;
  $("#pricing-status").textContent = [usage.error ? `Usage may be incomplete: ${usage.error}` : "", selectedUsage.missingPricing ? "Pricing unavailable for some models. Totals reflect reported costs only; + marks incomplete spend." : ""].filter(Boolean).join(" ");
  const noHostsSelected = usableHosts.length > 0 && selectedHostIds.size === 0;
  renderSpendMetrics(sourceUsage, hosts, usableHosts, selectedUsage, selectedHostIds);
  updateRepresentationControls();
  updateChartGroupControls();
  const sourceNames = usageSourceName;
  // Families come from the usage of every machine, so hiding a machine does not take away their buttons.
  const chartGroups = chartByFamily() ? sortFamilies((usage.records || []).filter((record) => enabledSources.has(record.provider)).map((record) => modelFamily(record.model))) : [...enabledSources];
  $(".chart-legend").innerHTML = chartGroups.map((provider) => `<button class="chart-legend-item" type="button" data-usage-source="${escapeHtml(provider)}" data-tool="${escapeHtml(toolId(provider))}" style="--tool-color:${toolColorValue(provider)}" aria-pressed="${chartGroupSelections().get(provider) !== false}">${chartByFamily() || hasSourceIcon(provider) ? sourceIcon(provider) : ""}${escapeHtml(sourceNames(provider))}</button>`).join("") || (enabledSources.size ? "No model usage in this period" : "No local usage sources enabled");
  document.querySelectorAll<HTMLButtonElement>("[data-usage-source]").forEach((button) => button.addEventListener("click", () => {
    const provider = button.dataset.usageSource!;
    const selections = chartGroupSelections();
    selections.set(provider, selections.get(provider) === false);
    renderUsage(usage, "preserve");
    Array.from(document.querySelectorAll<HTMLButtonElement>("[data-usage-source]")).find((item) => item.dataset.usageSource === provider)?.focus({ preventScroll: true });
  }));
  bindSourceTooltips(usage, selectedHostIds);
  $("#usage-hosts").innerHTML = (hosts.length ? `<span class="usage-hosts-label" aria-hidden="true">Machines</span>` : "") + hosts.map((host, index) => {
    const usable = hostUsable(usage, host);
    const hasRecords = hostHasRecords(usage, host);
    const selected = usable && selectedHostIds.has(host.hostId);
    const healthy = hostHealthy(host);
    const warning = host.severity === "warning";
    const pricingWarning = host.warning || null;
    const detail = warning && host.status === "offline" ? `Publisher offline${host.complete === false ? "; usage missing through today" : ""}${!hasRecords ? "; no usable usage data in this period" : ""}` : healthy && pricingWarning ? pricingWarning : healthy && usable && !hasRecords ? "No usage in this period" : host.disabledReason || host.error || (host.included === false ? "Timezone mismatch" : host.complete === false ? "Range incomplete" : host.stale ? "Stale usage data" : host.status) || "Status unavailable";
    const stateLabel = !usable ? "unavailable" : selected ? healthy ? "selected, healthy" : "selected, unhealthy" : "unselected";
    const hostClass = `usage-host ${!usable ? "disabled" : selected ? healthy ? "selected healthy" : "selected unhealthy" : "unselected"}`;
    const hostLabel = `<span class="host-check" aria-hidden="true">✓</span><span class="host-name">${escapeHtml(host.hostId)}</span>`;
    const needsStatusAlert = !healthy || !usable || !hasRecords || Boolean(pricingWarning);
    if (!needsStatusAlert) return `<button class="${hostClass}" type="button" data-host-id="${escapeHtml(host.hostId)}" aria-label="${escapeHtml(host.hostId)}: ${stateLabel}" aria-pressed="${selected}">${hostLabel}</button>`;
    const statusId = `usage-host-status-${index}`;
    const informational = healthy && usable && !hasRecords && !pricingWarning;
    const mark = informational
      ? `<path d="M12 11v5"/><circle cx="12" cy="8" r=".75" fill="currentColor" stroke="none"/>`
      : `<path d="M12 8v5"/><circle cx="12" cy="16" r=".75" fill="currentColor" stroke="none"/>`;
    const icon = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/>${mark}</svg>`;
    const pillClass = `${!usable ? "disabled" : selected ? `selected ${healthy ? "healthy" : "unhealthy"}` : "unselected"}${warning || (pricingWarning && healthy) ? " warning" : ""}`;
    return `<span class="usage-host-pill ${pillClass} ${informational ? "informational" : ""}"><button class="${hostClass}" type="button" data-host-id="${escapeHtml(host.hostId)}" aria-label="${escapeHtml(host.hostId)}: ${stateLabel}, ${escapeHtml(detail)}" aria-pressed="${selected}" ${!usable ? "disabled" : ""}>${hostLabel}</button><button class="usage-host-alert" type="button" data-status-target="${statusId}" aria-label="Show status for ${escapeHtml(host.hostId)}: ${escapeHtml(detail)}" aria-controls="${statusId}" aria-expanded="false">${icon}</button><span class="usage-host-status-popover" id="${statusId}" role="status" aria-live="polite" hidden><strong>${escapeHtml(host.hostId)}</strong><span>${escapeHtml(detail)}</span>${pricingWarning && detail !== pricingWarning ? `<span>${escapeHtml(pricingWarning)}</span>` : ""}${missingUsageDetails(host)}</span></span>`;
  }).join("") || `<span class="usage-hosts-empty">No usage hosts</span>`;
  document.querySelectorAll<HTMLButtonElement>("#usage-hosts .usage-host-alert").forEach((button) => button.addEventListener("click", () => toggleHostStatusPopover(button)));
  document.querySelectorAll<HTMLButtonElement>("#usage-hosts .usage-host:not(:disabled)").forEach((button) => button.addEventListener("click", () => {
    const hostId = button.dataset.hostId;
    if (!hostId) return;
    state.hostSelections.set(hostId, !selectedHostIds.has(hostId));
    renderUsage(usage, "preserve");
  }));
  const chart = $("#usage-chart");
  const representation = activeRepresentation();
  const hasUsage = Boolean(selectedUsage.records?.length || selectedUsage.daily?.length);
  const buckets = hasUsage ? usageBuckets(selectedUsage, representation) : [];
  const providers = chartByFamily() ? chartGroups : [...new Set([...enabledSources, ...(enabledSources.size > 0 ? ["shared"] : [])])];
  const average = usageAverage(sourceUsage, hosts, selectedUsage, selectedHostIds, noHostsSelected, representation);
  const runningAverages = average === null ? [] : usageRunningAverages(selectedUsage.from, buckets, representation, average);
  const todayOnly = selectedUsage.from === selectedUsage.to;
  // A single day draws one bar for each source; longer ranges stack the sources into one bar for each bucket.
  const barCosts = buckets.flatMap((bucket) => {
    const totals = chartGroupTotals(bucket);
    const sourceCosts = todayOnly ? providers.map((provider) => totals[provider]?.costUsd || 0).filter((cost) => cost > 0) : [];
    return sourceCosts.length ? sourceCosts : [bucket.costUsd];
  });
  // The average can top every bar when most of the spend is in partial weeks or months.
  const axis = usageAxis(Math.max(...barCosts, ...runningAverages.map((point) => point.amount), 0));
  const max = axis.max;
  $("#chart-scale").innerHTML = axis.labels.map((label) => `<span>${label}</span>`).join("");
  const dateTicks = [...new Set([0, Math.floor((buckets.length - 1) / 2), buckets.length - 1])].filter((index) => index >= 0 && index < buckets.length);
  $("#chart-dates").innerHTML = dateTicks.map((index) => `<span>${escapeHtml(formatCalendarDay(buckets[index].from, false))}</span>`).join("");
  const usageTooltip = (bucket: UsageBucket, hoveredProvider: string, segments: Array<PricingStatus & { provider: string; costUsd: number; totalTokens: number }>): string => {
    const sortedSegments = [...segments].sort((a, b) => b.costUsd - a.costUsd);
    const shown = sortedSegments.filter((segment, index) => index < chartTooltipRows || segment.provider === hoveredProvider);
    const hidden = sortedSegments.filter((segment) => !shown.includes(segment));
    const more = hidden.length ? `<span>+${hidden.length} more · ${spend(hidden.reduce((sum, segment) => sum + segment.costUsd, 0), hidden.some((segment) => segment.missingPricing))} · ${formatTokens(hidden.reduce((sum, segment) => sum + segment.totalTokens, 0))} tokens</span>` : "";
    const harnesses = shown.map((segment) => `<span class="harness-row ${segment.provider === hoveredProvider ? "hovered" : ""}">${sourceIcon(segment.provider, 14, true)}<span class="harness-name">${escapeHtml(sourceNames(segment.provider))}</span><span class="harness-detail"> · ${spend(segment.costUsd, segment.missingPricing)} · ${formatTokens(segment.totalTokens)} tokens${segment.missingPricing ? " · Pricing unavailable" : ""}</span></span>`).join("");
    return `<span class="chart-tooltip"><strong>${spend(bucket.costUsd, bucket.missingPricing)} total · ${formatTokens(bucket.totalTokens)} tokens</strong><span>${escapeHtml(usageBucketLabel(bucket, representation))}</span><div class="tooltip-separator"></div>${harnesses}${more}</span>`;
  };
  const renderSegment = (bucket: UsageBucket, segment: PricingStatus & { provider: string; costUsd: number; totalTokens: number }, segments: Array<PricingStatus & { provider: string; costUsd: number; totalTokens: number }>, height: number) => { const below = segments[segments.indexOf(segment) - 1]; return `<div class="chart-segment${below && toolColorValue(below.provider) === toolColorValue(segment.provider) ? " same-color" : ""}" data-tool="${escapeHtml(toolId(segment.provider))}" style="--tool-color:${toolColorValue(segment.provider)};flex:${height} 1 0%">${usageTooltip(bucket, segment.provider, segments)}</div>`; };
  const averagePoints = max > 0 ? runningAverages.map(({ amount, soFar }, index) => ({ amount, soFar, x: ((index + .5) / buckets.length) * 100, y: Math.min(100, Math.max(0, (amount / max) * 100)) })) : [];
  const averagePath = averagePoints.map((point) => `${point.x},${100 - point.y}`).join(" ");
  const averageLine = averagePoints.length > 1
    ? `<div class="chart-average" aria-hidden="true"><svg class="chart-average-line" viewBox="0 0 100 100" preserveAspectRatio="none"><polyline class="chart-average-outline" points="${averagePath}"/><polyline points="${averagePath}"/></svg>${averagePoints.map((point, index) => `<span class="chart-average-point" style="left:${point.x}%;bottom:${point.y}%"><span class="chart-tooltip"><strong>${spend(point.amount, buckets.slice(0, index + 1).some((bucket) => bucket.missingPricing))}${point.soFar ? "" : `/${representation}`}</strong><span>${point.soFar ? "Spend so far" : usageAverageLabel(representation)}</span><span>${escapeHtml(compactUsageDateRange(selectedUsage.from, buckets[index].to))}</span></span></span>`).join("")}</div>`
    : "";
  const chartScroll = document.querySelector<HTMLElement>(".chart-scroll");
  chart.innerHTML = buckets.length ? buckets.map((bucket, bucketIndex) => {
    const totals = chartGroupTotals(bucket);
    const segments = providers.map((provider) => ({ provider, costUsd: totals[provider]?.costUsd || 0, totalTokens: totals[provider]?.totalTokens || 0, missingPricing: totals[provider]?.missingPricing })).filter((segment) => segment.costUsd > 0 || segment.totalTokens > 0 || segment.missingPricing);
    const fallback = segments.length ? segments : bucket.costUsd > 0 || bucket.totalTokens > 0 || bucket.missingPricing ? [{ provider: "other", costUsd: bucket.costUsd, totalTokens: bucket.totalTokens, missingPricing: bucket.missingPricing }] : [];
    const displayedTotal = fallback.reduce((total, segment) => total + segment.costUsd, 0);
    const label = usageBucketLabel(bucket, representation);
    if (todayOnly) {
      return (fallback.length ? fallback : [{ provider: "other", costUsd: 0, totalTokens: 0, missingPricing: false }]).map((segment) => `<button class="chart-column today-harness" type="button" data-bucket-index="${bucketIndex}" aria-label="${escapeHtml(label)} ${escapeHtml(sourceNames(segment.provider))}: ${spend(segment.costUsd, segment.missingPricing)}${segment.missingPricing ? ", Pricing unavailable" : ""}"><div class="chart-stack">${segment.costUsd > 0 || segment.totalTokens > 0 || segment.missingPricing ? `<div class="chart-segment" data-tool="${escapeHtml(toolId(segment.provider))}" style="--tool-color:${toolColorValue(segment.provider)};height:${max ? Math.max(2, (segment.costUsd / max) * 100) : 2}%;bottom:0">${usageTooltip(bucket, segment.provider, fallback)}</div>` : ""}</div></button>`).join("");
    }
    // Size every stack by total spend. Keep small or token-only sources visible
    // inside that height so minimum segment sizes cannot inflate older bars.
    // Flex weights share pixel rounding instead of positioning each boundary independently.
    const segmentHeights = fallback.map((segment) => Math.max(2, displayedTotal > 0 ? (segment.costUsd / displayedTotal) * 100 : 0));
    const segmentHeightTotal = segmentHeights.reduce((total, height) => total + height, 0);
    const markup = fallback.map((segment, index) => {
      const height = (segmentHeights[index] / segmentHeightTotal) * 100;
      return renderSegment(bucket, segment, fallback, height);
    }).join("");
    const stackHeight = displayedTotal > 0 && max > 0 ? Math.max(2, (displayedTotal / max) * 100) : fallback.length ? 2 : 0;
    return `<button class="chart-column" type="button" data-bucket-index="${bucketIndex}" aria-label="${escapeHtml(label)}: ${spend(displayedTotal, bucket.missingPricing)}${bucket.missingPricing ? ", Pricing unavailable" : ""}"><div class="chart-stack" style="height:${stackHeight}%">${markup}</div></button>`;
  }).join("") + averageLine : `<div class="chart-empty">${escapeHtml(noHostsSelected ? "No usage hosts selected" : usage.error || "No usage data in this range")}</div>`;
  const chartColumnCount = chart.querySelectorAll(":scope > .chart-column").length;
  chartScroll?.style.setProperty("--chart-intervals", String(axis.intervals));
  chartScroll?.style.setProperty("--chart-min-width", `${Math.max(1, chartColumnCount) * 15}px`);
  activeChartTooltip = null;
  bindChartTooltips(chart);
  (chart.querySelectorAll("[data-bucket-index]") as NodeListOf<HTMLButtonElement>).forEach((bar) => bar.addEventListener("click", () => { activeDetailsTrigger = bar; openUsageDetails(buckets[Number(bar.dataset.bucketIndex)], representation); }));
  renderTopModels(sourceUsage, hosts, usableHosts, selectedUsage, selectedHostIds);
  const scroll = chartScroll;
  if (scroll) {
    const restoreScroll = () => { scroll.scrollLeft = scrollMode === "newest" ? scroll.scrollWidth : Math.min(state.chartScrollLeft, Math.max(0, scroll.scrollWidth - scroll.clientWidth)); state.chartScrollLeft = scroll.scrollLeft; };
    restoreScroll();
    requestAnimationFrame(restoreScroll);
    // A classic horizontal scrollbar shortens the chart; tell the y-axis scale so its ticks stay on the bars.
    const syncScrollbar = () => scroll.parentElement?.style.setProperty("--chart-scrollbar", `${Math.max(0, scroll.offsetHeight - scroll.clientHeight)}px`);
    syncScrollbar();
    if (typeof ResizeObserver !== "undefined" && scroll.dataset?.scrollbarObserved !== "1") {
      scroll.dataset.scrollbarObserved = "1";
      const observer = new ResizeObserver(syncScrollbar);
      observer.observe(scroll);
      const chartElement = scroll.querySelector(".chart");
      if (chartElement) observer.observe(chartElement);
    }
  }
}

function openUsageDetails(bucket: UsageBucket | undefined, representation: ConcreteRepresentation): void {
  if (!bucket) return;
  $("#usage-chart").classList.add("suppress-tooltips");
  const label = usageBucketLabel(bucket, representation);
  $("#day-details-title").textContent = representation === "day" ? label : `${representation === "week" ? "Week" : "Month"} · ${label}`;
  $("#day-details-summary").innerHTML = `<span><strong>${spend(bucket.costUsd, bucket.missingPricing)}</strong> total${bucket.missingPricing ? " · Pricing unavailable for some models" : ""}</span><span><strong>${formatTokens(bucket.totalTokens)}</strong> tokens</span>`;
  // Sort providers by spend, highest first, like the models inside each one; token count breaks ties.
  // Compare the cents money() shows, rounded the same way, so float noise in a summed cost
  // or a half-cent total cannot order two providers against what their headings say.
  const centsFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2, useGrouping: false });
  const cents = (value: number): number => Math.round(Number(centsFormat.format(value)) * 100);
  const withTotals = (entries: UsageModelGroup[]) => entries.map((group) => ({ group, costUsd: group.models.reduce((total, model) => total + model.costUsd, 0), totalTokens: group.models.reduce((total, model) => total + (model.totalTokens || 0), 0), missingPricing: group.models.some((model) => model.missingPricing) }))
    .sort((a, b) => cents(b.costUsd) - cents(a.costUsd) || b.totalTokens - a.totalTokens);
  const modelRows = (models: ModelUsageItem[]): string => [...models].sort((a, b) => b.costUsd - a.costUsd).map((model) => `<div class="detail-model"><span>${escapeHtml(model.model)}</span><span>${modelSpend(model)} · ${formatTokens(model.totalTokens)} tokens</span></div>`).join("");
  const total = (entry: { costUsd: number; totalTokens: number; missingPricing: boolean }): string => `${spend(entry.costUsd, entry.missingPricing)} · ${formatTokens(entry.totalTokens)} tokens`;
  const byFamily = (models: ModelUsageItem[]): Map<string, ModelUsageItem[]> => {
    const families = new Map<string, ModelUsageItem[]>();
    for (const model of models) families.set(modelFamily(model.model), [...(families.get(modelFamily(model.model)) || []), model]);
    return families;
  };
  const subgroups = (entries: UsageModelGroup[]): string => withTotals(entries).map((entry) => `<div class="detail-subgroup"><h4><span class="detail-group-name"><span class="detail-group-label">${escapeHtml(usageSourceName(entry.group.provider))}</span></span><span class="detail-subgroup-total">${total(entry)}</span></h4>${modelRows(entry.group.models)}</div>`).join("");
  // Family headings help only when a tool used several families, and at least one of them has several models to group.
  const toolContent = (group: UsageModelGroup): string => {
    const families = byFamily(group.models);
    if (families.size < 2 || families.size === group.models.length) return modelRows(group.models);
    return subgroups([...families].map(([provider, models]) => ({ provider, models })));
  };
  // By family, a model has one entry for all tools, whatever route such as "openai/" each of them recorded.
  // One tool is named beside the model, since a row of its own would only repeat the numbers. Several get a row each.
  const toolName = (id: string): string => `${sourceIcon(id)}<span class="detail-group-label" title="${escapeHtml(usageSourceName(id))}">${escapeHtml(usageSourceName(id))}</span>`;
  const familyContent = (tools: UsageModelGroup[]): string => {
    const models = new Map<string, Map<string, ModelUsageItem[]>>();
    // Tools also differ in the case of a name. The spelling with capitals, such as "MiniMax-M3", sorts first and is shown.
    const spellings = new Map<string, string>();
    for (const tool of tools) for (const model of tool.models) {
      const spelling = model.model.split("/").pop() || model.model;
      const name = spelling.toLowerCase();
      if (!spellings.has(name) || spelling < spellings.get(name)!) spellings.set(name, spelling);
      const byTool = models.get(name) || new Map<string, ModelUsageItem[]>();
      byTool.set(tool.provider, [...(byTool.get(tool.provider) || []), model]);
      models.set(name, byTool);
    }
    const amount = (entry: { costUsd: number; totalTokens: number; missingPricing: boolean }): string => `${modelSpend({ model: "", ...entry })} · ${formatTokens(entry.totalTokens)} tokens`;
    return withTotals([...models].map(([provider, byTool]) => ({ provider, models: [...byTool.values()].flat() }))).map((entry) => {
      const name = spellings.get(entry.group.provider)!;
      const users = withTotals([...models.get(entry.group.provider)!].map(([provider, items]) => ({ provider, models: items })));
      const only = users.length === 1 ? `<span class="detail-only-tool">${toolName(users[0].group.provider)}</span>` : "";
      const rows = only ? "" : users.map((user) => `<div class="detail-tool-row"><span class="detail-group-name">${toolName(user.group.provider)}</span><span class="detail-subgroup-total">${amount(user)}</span></div>`).join("");
      return `<div class="detail-subgroup detail-family-model"><h4><span class="detail-model-name"><span class="detail-group-label" title="${escapeHtml(name)}">${escapeHtml(name)}</span>${only}</span><span class="detail-subgroup-total">${amount(entry)}</span></h4>${rows}</div>`;
    }).join("");
  };
  const toolsByFamily = new Map<string, UsageModelGroup[]>();
  if (chartByFamily()) {
    for (const group of bucket.byModel || []) {
      for (const [family, models] of byFamily(group.models)) toolsByFamily.set(family, [...(toolsByFamily.get(family) || []), { provider: group.provider, models }]);
    }
  }
  const groups = withTotals(chartByFamily() ? [...toolsByFamily].map(([provider, tools]) => ({ provider, models: tools.flatMap((tool) => tool.models) })) : bucket.byModel || []);
  const modelDetails = groups.map((entry) => { const id = entry.group.provider; const name = usageSourceName(id); return `<section class="detail-group"><h3><span class="detail-group-name">${sourceIcon(id)}<span class="detail-group-label" title="${escapeHtml(name)}">${escapeHtml(name)}</span></span><span class="detail-group-total">${total(entry)}</span></h3>${chartByFamily() ? familyContent(toolsByFamily.get(id) || []) : toolContent(entry.group)}</section>`; }).join("");
  const dailyDetails = representation === "day" ? "" : `<section class="detail-group detail-days"><h3>By day</h3>${bucket.days.map((day) => `<div class="detail-model"><span>${escapeHtml(day.date)}</span><span>${spend(day.costUsd, day.missingPricing)} · ${formatTokens(day.totalTokens)} tokens</span></div>`).join("")}</section>`;
  $("#day-details-content").innerHTML = modelDetails + dailyDetails || `<p class="quota-empty">No usage details available.</p>`;
  $("#day-details-dialog").showModal();
}

function renderStatus(data: Dashboard): void {
  const statuses = Object.values(data.providers);
  const enabled = statuses.filter((provider) => provider.enabled);
  const errors = enabled.filter((provider) => ["error", "partial"].includes(provider.status));
  const hosts = data.usage.hosts || [];
  const hostProblems = hosts.filter((host) => !hostHealthy(host) && host.severity !== "warning");
  const warnings = hosts.filter((host) => host.severity === "warning").length;
  const problems = errors.length + hostProblems.length + (data.usage.error && !hostProblems.some((host) => host.error === data.usage.error) ? 1 : 0);
  $("#status-copy").textContent = problems
    ? `${problems} source${problems === 1 ? "" : "s"} need attention · ${hosts.length} usage host${hosts.length === 1 ? "" : "s"}`
    : `${enabled.length} quota source${enabled.length === 1 ? "" : "s"} active · ${hosts.length} usage host${hosts.length === 1 ? "" : "s"} combined`;
  if (warnings) $("#status-copy").textContent += ` · ${warnings} usage warning${warnings === 1 ? "" : "s"}`;
  // Each Codex account counts by itself. OpenRouter's keys count as one, since they can share an account.
  const accounts: Quota[] = enabled.flatMap((provider): Quota[] => data.quotas[provider.id]?.codexAccounts ?? [data.quotas[provider.id]]);
  const measured = accounts.filter((quota) => quota?.windows?.some((window) => window.usedPercent != null || window.balanceLabel)
    || quota?.openrouterKeys?.some((entry) => entry.windows.some((window) => window.usedValue != null)));
  const stale = enabled.filter((provider) => data.quotas[provider.id]?.stale).length;
  const accountSummary = `${measured.length} of ${accounts.length} accounts reporting quota${stale ? `, ${stale} with older measurements` : ""}. Usage across ${hosts.length} machine${hosts.length === 1 ? "" : "s"}.`;
  $("#account-summary").textContent = accountSummary;
  // The top bar cuts the summary off with an ellipsis on narrow desktops; the full text stays on hover.
  $("#account-summary").title = accountSummary;
  renderRefreshFreshness();
}

function renderClock(): void {
  resyncServerClock();
  renderRefreshFreshness();
}

function usageQuery(): string {
  return `days=${state.days}&range=${encodeURIComponent(state.range === "today" ? "relative" : state.range.startsWith("relative-") ? "relative" : state.range)}`;
}

function setUsageLoading(loading: boolean): void {
  document.querySelector(".range-picker")?.classList.toggle("loading", loading);
  $("#usage-range").setAttribute("aria-busy", String(loading));
  document.querySelectorAll<HTMLButtonElement>(".range-picker [data-range]").forEach((button) => { button.disabled = loading; });
}

/**
 * Start a usage refresh. Returns a warning when the refresh started but some remote hosts could not be given it (a full
 * or unwritable queue): the local refresh and the other hosts still run, so the page carries on.
 */
async function startUsageRefresh(): Promise<string | null> {
  let response: Response;
  try {
    response = await fetch("/api/v1/usage/refresh", { method: "POST", signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS) });
  } catch {
    throw new Error("Usage refresh could not be started");
  }
  if (!response.ok) {
    const result = await response.json().catch(() => ({})) as { failedHosts?: string[]; fullHosts?: string[] };
    const skipped = [...(result.failedHosts ?? []), ...(result.fullHosts ?? [])];
    if (!skipped.length) throw new Error("Usage refresh could not be started");
    void wakeLocalAgent();
    return `Refresh started, but not for ${skipped.join(", ")}`;
  }
  void wakeLocalAgent();
  return null;
}

function usageHotBaseline(usage: Usage | undefined): HotUsageBaseline {
  return new Map((usage?.hosts || []).map((host) => [host.hostId, {
    generatedAt: host.generatedAt ? Date.parse(host.generatedAt) : NaN,
    error: host.error || null,
  }]));
}

function usageHotTargetIds(usage: Usage | undefined): Set<string> {
  return new Set((usage?.hosts || []).filter((host) => host.active !== false).map((host) => host.hostId));
}

function setRefreshStatus(message: string): void {
  const status = $("#usage-refresh-status") as HTMLElement;
  status.textContent = message;
  status.hidden = false;
  if (message === "Usage refresh complete") {
    clearRefreshCompletion();
    completedRefreshButton = activeRefreshButton;
    refreshCompletionTimer = window.setTimeout(clearRefreshCompletion, 3_000);
  }
  document.querySelectorAll<HTMLButtonElement>("#refresh-button, #usage-refresh-button").forEach((button) => {
    if (button.id === activeRefreshButton) setRefreshButtonTitle(button, message);
  });
  updateRefreshButtons();
}

/** A refresh button's status. Neither button has a native tooltip, since it would show beside the button's popup: the
 * status becomes a line of that popup instead. */
function setRefreshButtonTitle(button: HTMLButtonElement, text: string): void {
  button.removeAttribute("title");
  if (text) button.dataset.status = text;
  else delete button.dataset.status;
  if (button.id === "refresh-button") renderHeaderRefresh();
  else renderUsageRefresh();
}

function clearRefreshCompletion(): void {
  if (refreshCompletionTimer !== null) window.clearTimeout(refreshCompletionTimer);
  refreshCompletionTimer = null;
  document.querySelectorAll<HTMLButtonElement>("#refresh-button, #usage-refresh-button").forEach((button) => {
    if (button.id === completedRefreshButton) setRefreshButtonTitle(button, "");
  });
  completedRefreshButton = null;
  updateRefreshButtons();
}

function stopHotUsagePolling(): void {
  if (!hotUsagePoller) return;
  window.clearTimeout(hotUsagePoller.timer);
  // A poll answered after a newer refresh began would put older usage back on screen.
  hotUsagePoller.request?.abort();
  hotUsagePoller = null;
  updateRefreshButtons();
}

function evaluateHotUsagePoll(poller: NonNullable<typeof hotUsagePoller>, usage: Usage | null, initial = false): boolean {
  if (hotUsagePoller !== poller) return true;
  const hosts = usage?.hosts || [];
  const targetHosts = [...poller.targetHostIds].map((hostId) => hosts.find((host) => host.hostId === hostId));
  const presentTargetHosts = targetHosts.filter((host): host is NonNullable<typeof host> => Boolean(host));
  const graceExpired = Date.now() - poller.startedAt >= HOT_USAGE_RETRY_GRACE_PERIOD_MS;
  const availableHosts = presentTargetHosts.filter((host) => host.active !== false && host.status !== "offline");
  const freshHost = (host: UsageHost): boolean => {
    if (host.category !== "hot" || !host.generatedAt) return false;
    const generatedAt = Date.parse(host.generatedAt);
    const previous = poller.baseline.get(host.hostId);
    // The server changes a host's hot-run timestamp only when a whole run is stored, so any change is a new run.
    // A run from a corrected clock can be stamped earlier than the one before it.
    return Number.isFinite(generatedAt) && (!previous || !Number.isFinite(previous.generatedAt) || generatedAt !== previous.generatedAt);
  };
  // A host the dashboard could not wake is waited on through the grace period: the flag can predate this refresh, and
  // the wake sent for it may still be on its way. After that the refresh finishes without it, unless its new run has
  // arrived anyway (a later wake can fail after this refresh's command was fetched). The usage a refresh
  // starts from can have been read before that wake ended (Refresh all also waits on quotas), so it never decides this.
  const unreachableHostIds = graceExpired && !initial ? availableHosts.filter((host) => host.unreachable && !host.error && !freshHost(host)).map((host) => host.hostId) : [];
  const reachableHosts = availableHosts.filter((host) => !unreachableHostIds.includes(host.hostId));
  const completionHosts = reachableHosts.filter((host) => !host.error);
  const completionHostIds = new Set(completionHosts.map((host) => host.hostId));
  const unresolvedRetryHosts = [...poller.retryGraceHostIds].filter((hostId) => !completionHostIds.has(hostId) && !unreachableHostIds.includes(hostId));
  const retryGracePending = !graceExpired && unresolvedRetryHosts.length > 0;
  const unreachableNote = unreachableHostIds.length ? `${unreachableHostIds.join(", ")} not reachable` : "";
  if (presentTargetHosts.length > 0) {
    const errorHost = presentTargetHosts.find((host) => host.error && host.error !== poller.baseline.get(host.hostId)?.error);
    if (errorHost?.error) {
      stopHotUsagePolling();
      const message = `Hot usage refresh failed: ${errorHost.error}`;
      setRefreshStatus(message);
      showToast(message);
      $("#status-copy").textContent = message;
      return true;
    }
    const freshHotUsage = !retryGracePending && completionHosts.length > 0 && completionHosts.every(freshHost);
    if (freshHotUsage && !usage?.analyticsRefreshing) {
      stopHotUsagePolling();
      const partial = [
        ...(unresolvedRetryHosts.length > 0 ? [`${unresolvedRetryHosts.join(", ")} did not recover`] : []),
        ...(unreachableNote ? [unreachableNote] : []),
      ];
      const message = usage?.error ? `Usage refresh incomplete: ${[usage.error, ...(unreachableNote ? [unreachableNote] : [])].join("; ")}` : partial.length > 0
        ? `Hot usage refresh partially complete: ${partial.join("; ")}`
        : "Usage refresh complete";
      setRefreshStatus(message);
      showToast(message);
      if (partial.length > 0) $("#status-copy").textContent = message;
      return true;
    }
  }
  if (usage && graceExpired) {
    const errorHosts = reachableHosts.filter((host) => Boolean(host.error));
    if (reachableHosts.length > 0 && errorHosts.length === reachableHosts.length) {
      stopHotUsagePolling();
      const message = `Hot usage refresh failed: ${[...errorHosts.map((host) => `${host.hostId}: ${host.error}`), ...(unreachableNote ? [unreachableNote] : [])].join("; ")}`;
      setRefreshStatus(message);
      showToast(message);
      $("#status-copy").textContent = message;
      return true;
    }
    if (reachableHosts.length === 0) {
      stopHotUsagePolling();
      const message = `Hot usage refresh failed: ${unreachableNote || "no eligible hosts are available"}`;
      setRefreshStatus(message);
      showToast(message);
      $("#status-copy").textContent = message;
      return true;
    }
  }
  if (Date.now() - poller.startedAt >= HOT_USAGE_POLL_TIMEOUT_MS) {
    stopHotUsagePolling();
    setRefreshStatus("Usage refresh is still running. Refresh again to check for new usage.");
    showToast("Hot usage refresh is still running");
    return true;
  }
  if (usage) {
    const pendingHostIds = [...new Set([...completionHosts.filter((host) => !freshHost(host)).map((host) => host.hostId), ...(retryGracePending ? unresolvedRetryHosts : [])])];
    const message = pendingHostIds.length ? `Waiting for fresh usage from ${pendingHostIds.join(", ")}…` : "Waiting for fresh usage from hosts…";
    if (($("#usage-refresh-status") as HTMLElement).textContent !== message) setRefreshStatus(message);
  }
  return false;
}

async function pollHotUsage(): Promise<void> {
  const poller = hotUsagePoller;
  if (!poller || poller.requestInFlight) return;
  poller.requestInFlight = true;
  const request = new AbortController();
  poller.request = request;
  const timeout = window.setTimeout(() => request.abort(), USAGE_REQUEST_TIMEOUT_MS);
  try {
    const usage = await loadUsage(true, request.signal);
    evaluateHotUsagePoll(poller, usage);
  } finally {
    window.clearTimeout(timeout);
    if (hotUsagePoller === poller) {
      poller.request = null;
      poller.requestInFlight = false;
      if (Date.now() - poller.startedAt < HOT_USAGE_POLL_TIMEOUT_MS) {
        poller.timer = window.setTimeout(() => void pollHotUsage(), HOT_USAGE_POLL_INTERVAL_MS);
      }
    }
  }
}

function startHotUsagePolling(baseline: HotUsageBaseline, initialUsage: Usage | null | undefined, startedAt: number, targetHostIds: Set<string>): void {
  stopHotUsagePolling();
  if (targetHostIds.size === 0) {
    setRefreshStatus("Saved usage loaded. No active hosts to refresh.");
    return;
  }
  setRefreshStatus("Waiting for fresh usage from hosts…");
  const retryGraceHostIds = new Set([...targetHostIds].filter((hostId) => Boolean(baseline.get(hostId)?.error)));
  const poller = { timer: 0, startedAt, baseline, targetHostIds, retryGraceHostIds, requestInFlight: false, request: null };
  hotUsagePoller = poller;
  updateRefreshButtons();
  if (evaluateHotUsagePoll(poller, initialUsage || null, true)) return;
  poller.timer = window.setTimeout(() => void pollHotUsage(), HOT_USAGE_POLL_INTERVAL_MS);
}

function updateRefreshButtons(): void {
  const busy = activeRefreshes > 0 || hotUsagePoller !== null;
  // Only starting a refresh locks the buttons. While hosts are awaited, a click starts over, so a host that never
  // answers cannot keep the user from refreshing.
  const waiting = activeRefreshes === 0 && hotUsagePoller !== null;
  document.querySelectorAll<HTMLButtonElement>("#refresh-button, #usage-refresh-button").forEach((button) => {
    const refreshing = busy && button.id === activeRefreshButton;
    const completed = !refreshing && button.id === completedRefreshButton;
    button.disabled = activeRefreshes > 0;
    if (waiting && refreshing) setRefreshButtonTitle(button, `${($("#usage-refresh-status") as HTMLElement).textContent} Click to refresh again.`);
    button.classList.toggle("is-refreshing", refreshing);
    button.classList.toggle("is-refreshed", completed);
    button.setAttribute("aria-busy", String(refreshing));
    button.setAttribute("aria-label", `${button.id === "refresh-button" ? "Refresh quotas and usage" : "Refresh usage"}${completed ? ". Refresh complete" : refreshing ? ". Refreshing" : ""}`);
    const label = button.querySelector(".refresh-idle");
    if (label) label.textContent = completed ? "Refreshed" : button.id === "refresh-button" ? "Refresh all" : "Refresh usage";
    button.querySelector(".refresh-idle")?.setAttribute("aria-hidden", String(refreshing));
    button.querySelector(".refresh-pending")?.setAttribute("aria-hidden", String(!refreshing));
  });
}

function beginRefresh(buttonId: string): boolean {
  if (activeRefreshes > 0) return false;
  // A refresh still waiting on its hosts is dropped; the new one takes its baseline from the usage shown now.
  stopHotUsagePolling();
  activeRefreshes += 1;
  clearRefreshCompletion();
  // The other button may still show the last refresh's status.
  document.querySelectorAll<HTMLButtonElement>("#refresh-button, #usage-refresh-button").forEach((button) => { setRefreshButtonTitle(button, ""); });
  activeRefreshButton = buttonId;
  setRefreshStatus("Loading saved usage…");
  updateRefreshButtons();
  return true;
}

function endRefresh(): void {
  activeRefreshes = Math.max(0, activeRefreshes - 1);
  updateRefreshButtons();
}

/** Shows a usage answer for the dashboard already loaded, keeping the chart where it was scrolled. */
function showUsageResponse(data: UsageResponse): Usage {
  const scroll = document.querySelector<HTMLElement>(".chart-scroll");
  if (scroll) state.chartScrollLeft = scroll.scrollLeft;
  sampleServerClock(data.serverNow);
  const usage = mergeUsageSources(data.usage);
  state.dashboard = { ...state.dashboard!, usage, serverNow: data.serverNow };
  renderUsage(usage, "preserve");
  renderStatus(state.dashboard);
  return usage;
}

async function loadUsage(silent = false, signal?: AbortSignal): Promise<Usage | null> {
  if (!state.dashboard) {
    // A refresh after a failed first load loads the dashboard again, within the refresh's deadline.
    try {
      await loadDashboard(false, signal);
    } catch (error) {
      throw signal?.aborted ? new Error("Usage request timed out") : error;
    }
    const refreshedDashboard = state.dashboard as Dashboard | null;
    return refreshedDashboard ? refreshedDashboard.usage : null;
  }
  if (!silent) setUsageLoading(true);
  const noteVersion = askServerVersion();
  try {
    const response = await fetch(`/api/v1/usage?${usageQuery()}`, signal ? { signal } : undefined);
    if (!response.ok) throw new Error("Usage request failed");
    const data = await response.json() as UsageResponse;
    // Answered after the deadline or after a newer refresh began: report it like any abort, and write nothing.
    if (signal?.aborted) throw new Error("Usage request timed out");
    noteVersion(data.version);
    return showUsageResponse(data);
  } catch (error) {
    // An aborted request's own message is the browser's wording; a timeout is the only abort a caller can see.
    const message = signal?.aborted ? "Usage request timed out" : error instanceof Error ? error.message : "Usage request failed";
    if (!silent) {
      showToast(message);
      $("#status-copy").textContent = message;
    }
    return null;
  } finally {
    if (!silent) setUsageLoading(false);
  }
}

async function loadDashboard(refresh = false, signal?: AbortSignal): Promise<void> {
  if (refresh) {
    const scroll = document.querySelector<HTMLElement>(".chart-scroll");
    if (scroll) state.chartScrollLeft = scroll.scrollLeft;
  }
  setUsageLoading(true);
  $("#usage-total").textContent = "—";
  ($("#usage-average") as HTMLElement).hidden = true;
  $("#usage-total-caption").textContent = usagePresetLabel(state.range);
  $("#usage-total-date").textContent = "—";
  $("#today-total").textContent = "—";
  $("#today-caption").textContent = "Today so far";
  $("#today-metric").hidden = state.range === "today";
  $("#usage-chart").innerHTML = `<div class="chart-empty">Loading usage data…</div>`;
  $("#models-list").innerHTML = `<div class="chart-empty">Loading model data…</div>`;
  // Forced reloads can overlap (Refresh all, Settings); badges stay disabled until the last one ends.
  let gridLoadPending = refresh;
  const endGridLoad = () => { if (!gridLoadPending) return; gridLoadPending = false; quotaGridLoads = Math.max(0, quotaGridLoads - 1); state.quotaGridRefreshing = quotaGridLoads > 0; };
  if (refresh) { quotaGridLoads += 1; state.quotaGridRefreshing = true; rerenderQuotas(); }
  const noteVersion = askServerVersion();
  try {
    const requests = Promise.all([fetch(`/api/v1/dashboard?${usageQuery()}${refresh ? "&refresh=1" : ""}`, signal ? { signal } : undefined), fetchToolColors(signal), fetchLabelIcons(signal)]);
    // The appearance requests drop a late answer themselves, but may first wait on a pending save: the deadline ends the
    // wait for all three, and this load then writes nothing.
    const aborted = signal ? new Promise<never>((_resolve, reject) => {
      const stop = () => reject(new Error("Dashboard request aborted"));
      if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
    }) : null;
    aborted?.catch(() => undefined);
    const [response] = await (aborted ? Promise.race([requests, aborted]) : requests);
    if (!response.ok) throw new Error("Dashboard request failed");
    const loaded = await response.json() as Dashboard;
    // An aborted load writes nothing, so it cannot replace usage a later load has shown.
    if (signal?.aborted) throw new Error("Dashboard request aborted");
    state.dashboard = { ...loaded, usage: mergeUsageSources(loaded.usage) };
    sampleServerClock(state.dashboard?.serverNow);
    noteVersion(loaded.version);
    endGridLoad();
    const dashboard = state.dashboard;
    if (dashboard) { providerOrder = dashboard.providerOrder; renderQuotas(dashboard); renderUsage(dashboard.usage, refresh ? "preserve" : "newest"); renderStatus(dashboard); }
  } finally {
    setUsageLoading(false);
    if (gridLoadPending) { endGridLoad(); rerenderQuotas(); }
  }
}

function shiftDate(value: string, days: number): string {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function validDateInput(value: string): boolean {
  return Boolean(localApiDate(value));
}

type CursorImportResult = { hostId: string; rows: number; cursorRows: number; added: number; updated: number; moved: number; skipped: number; skippedByProduct: Record<string, number>; invalid: number; from: string | null; to: string | null; unpricedModels: Array<{ model: string; rows: number }>; pricingError?: string | null };

function formatFileSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function cursorImportSummary(result: CursorImportResult): string {
  const range = result.from && result.to ? (result.from === result.to ? ` for ${formatCalendarDay(result.from)}` : ` for ${compactUsageDateRange(result.from, result.to)}`) : "";
  const stats = [["new", result.added], ["updated", result.updated], ["moved host", result.moved], ["skipped", result.skipped]] as const;
  const notes = [
    ...Object.entries(result.skippedByProduct).map(([product, rows]) => `${rows} skipped: ${product}${product === "grok-build" ? " (counted by ccusage)" : ""}`),
    ...(result.invalid ? [`${result.invalid} Cursor row${result.invalid === 1 ? "" : "s"} could not be read`] : []),
  ].map((note) => `<li>${escapeHtml(note)}</li>`);
  const unpriced = result.pricingError
    ? [`<li class="import-warning">Costs could not be calculated: ${escapeHtml(result.pricingError)}</li>`]
    : result.unpricedModels.map(({ model, rows }) => `<li class="import-warning">${rows} row${rows === 1 ? "" : "s"} unpriced: ${escapeHtml(model)}. Add it to ccusage pricingOverrides.</li>`);
  return `<div class="import-result-title">✓ Imported ${result.cursorRows} Cursor row${result.cursorRows === 1 ? "" : "s"}${escapeHtml(range)} on ${escapeHtml(result.hostId)}</div><div class="import-stats">${stats.map(([label, value]) => `<div class="import-stat${label === "moved host" && value ? " import-warning" : ""}"><span class="import-stat-value">${value}</span><span class="import-stat-label">${label}</span></div>`).join("")}</div>${notes.length || unpriced.length ? `<ul class="import-notes">${[...notes, ...unpriced].join("")}</ul>` : ""}`;
}

/**
 * Grok's own CSV export, from the UTC day of the last imported Cursor row through today: at most the latest 31 days,
 * or the last 30 days before the first import. UTC days, because a local date can be a day after the row's UTC date
 * and would then skip rows.
 */
function cursorExport(lastEventTime: string | null | undefined, now = Date.now()): { href: string; from: string; to: string } {
  const day = 86_400_000;
  const today = Math.floor(now / day) * day;
  const end = today + day;
  const lastDay = Math.floor(Date.parse(lastEventTime || "") / day) * day;
  const start = Number.isFinite(lastDay) ? Math.min(today, Math.max(lastDay, end - 31 * day)) : end - 30 * day;
  const iso = (time: number) => new Date(time).toISOString();
  const query = new URLSearchParams({ scope: "user", startTime: iso(start), endTime: iso(end) });
  return { href: `https://grok.com/dashboard/api/dashboard/v2/export-billing-items-csv?${query}`, from: iso(start).slice(0, 10), to: iso(today).slice(0, 10) };
}

/** The last imported row, for the export link. It outlives the form, which is redrawn after each import. */
const cursorExportDate = { last: undefined as string | null | undefined, sent: 0, applied: 0, askedAt: -Infinity };
/** Brings the link on screen up to date. Set while the import form is rendered. */
let showCursorExport: (() => void) | undefined;

/** Call before requesting the date, then pass the answer to the result. Replies can arrive out of order, so an answer is dropped once one to a later request is in. */
function askCursorExportDate(): (last: string | null | undefined) => void {
  const request = ++cursorExportDate.sent;
  const askedAt = Date.now();
  return (last) => {
    if (request >= cursorExportDate.applied) Object.assign(cursorExportDate, { last, askedAt, applied: request });
  };
}

async function refreshCursorExport(): Promise<void> {
  const answer = askCursorExportDate();
  try {
    const response = await fetch("/api/v1/providers", { cache: "no-store" });
    if (!response.ok) return;
    answer((await response.json() as ProvidersResponse).cursorLastEventTime);
    showCursorExport?.();
  } catch { /* Offline: keep the dates already shown. */ }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && ($("#settings-dialog") as HTMLDialogElement).open) void refreshCursorExport();
});

let cursorImportRunning = false;
let cursorImportsStarted = 0;

/**
 * Call before Settings data is requested. The returned function redraws the import form, unless an import was running
 * at the call or has started since: a redraw would drop its progress, its result, and the chosen file and machine.
 */
function askCursorImportRedraw(): (usage: Usage | undefined) => void {
  const started = cursorImportRunning ? null : cursorImportsStarted;
  return (usage) => {
    if (started === cursorImportsStarted) renderCursorImportSettings(usage);
    else showCursorExport?.();
  };
}

/** Lock the import form and say what the import is doing. A null label unlocks it. */
function showCursorImport(label: string | null, html: string): void {
  const submit = $("#import-submit") as HTMLButtonElement;
  submit.textContent = label ?? "Import usage";
  for (const control of [submit, $("#import-file") as HTMLInputElement, $("#import-host-button") as HTMLButtonElement]) control.disabled = label !== null;
  const output = $("#import-result") as HTMLElement;
  output.innerHTML = html;
  output.hidden = !html;
}

function renderCursorImportSettings(usage: Usage | undefined): void {
  const hosts = usage?.hosts || [];
  const localHost = hosts.find((host) => host.local)?.hostId || "";
  const options = (localHost ? hosts : [{ hostId: "", local: true } as UsageHost, ...hosts]).map((host) => ({ id: host.hostId, label: host.hostId ? `${host.hostId}${host.local ? " (local)" : ""}` : "Local machine" }));
  const selected = options.find((option) => option.id === localHost) ?? options[0];
  const hostOptions = options.map((host) => `<button type="button" role="menuitemradio" tabindex="-1" aria-checked="${host.id === selected.id}" class="${host.id === selected.id ? "active" : ""}" data-import-host="${escapeHtml(host.id)}">${escapeHtml(host.label)}</button>`).join("");
  $("#usage-import-settings").innerHTML = `<p class="dialog-copy cold-copy">Upload the usage CSV exported from the xAI dashboard. Only Cursor rows are imported. Grok Build rows are skipped because ccusage already counts them. ccusage prices the rows with its own pricing and your pricingOverrides, and importing the same rows again is safe.</p><form id="cursor-import-form" class="cold-usage-form"><label class="cold-field"><span>File</span><span class="import-drop"><span class="import-drop-icon" aria-hidden="true">⇪</span><span class="import-drop-copy"><span class="import-file-name" id="import-file-name">Choose a CSV file</span><span class="import-file-meta" id="import-file-meta">xAI unified usage export, up to 10 MB</span></span><input id="import-file" type="file" accept=".csv,text/csv" required /></span></label><div class="cold-field"><span id="import-host-label">Machine</span><div class="range-menu cold-host-menu"><button class="range-menu-button" id="import-host-button" type="button" aria-labelledby="import-host-label import-host-button" aria-haspopup="menu" aria-expanded="false" aria-controls="import-host-options">${escapeHtml(selected.label)}</button><div class="range-menu-items" id="import-host-options" role="menu" aria-labelledby="import-host-label">${hostOptions}</div></div><span class="import-hint">Optional. Defaults to this machine. Rows imported before move to the machine you pick.</span></div><div class="import-actions"><span class="import-export"><a class="text-button" id="cursor-export-link" target="_blank" rel="noopener noreferrer" aria-describedby="cursor-export-range">Export CSV from Grok ↗</a><span class="import-hint" id="cursor-export-range"></span></span><button class="import-submit cold-submit" id="import-submit" type="submit">Import usage</button></div></form><div id="import-result" class="import-result" role="status" aria-live="polite" hidden></div>`;
  const settings = $("#usage-import-settings") as HTMLElement;
  let importHost = selected.id;
  const exportLink = $("#cursor-export-link") as HTMLAnchorElement;
  const exportRange = $("#cursor-export-range");
  const updateExport = () => {
    const { href, from, to } = cursorExport(cursorExportDate.last);
    exportLink.href = href;
    exportRange.textContent = `${from === to ? formatCalendarDay(from) : compactUsageDateRange(from, to)} (UTC)`;
  };
  showCursorExport = updateExport;
  updateExport();
  // Settings can stay open past midnight, so bring the dates up to date before the link is followed or copied.
  // The keyboard can open the context menu of an already focused link, so that counts too.
  for (const name of ["pointerdown", "focus", "contextmenu"]) exportLink.addEventListener(name, updateExport);
  // Another tab or the API can import rows while Settings is open, so ask again as the link is approached and when the
  // page is shown again.
  for (const name of ["pointerenter", "pointerdown", "focus"]) exportLink.addEventListener(name, () => void refreshCursorExport());
  // Enter on an already focused link, or a quick tap, gets here without a recent answer: wait briefly for one, then
  // follow the link. The wait is short because browsers only allow a new tab soon after the click.
  let following = false;
  const follow = async (event: MouseEvent) => {
    // auxclick also covers the right, Back and Forward buttons, which must not open the link.
    if (event.button > 1) return;
    // WebKitGTK reports Back and Forward as auxclick with button 0, and follows the link unless that is cancelled.
    if (event.type === "auxclick" && event.button === 0) { event.preventDefault(); return; }
    updateExport();
    if (following || Date.now() - cursorExportDate.askedAt < 5_000) return;
    event.preventDefault();
    await Promise.race([refreshCursorExport(), new Promise((resolve) => setTimeout(resolve, 1_000))]);
    // The form may have been redrawn meanwhile, so this link needs the current date too.
    updateExport();
    following = true;
    // Keep what the keys asked for, such as Shift for a new window. A middle click opens like Ctrl or Cmd and a click.
    // Chrome never opens a replayed click in the background, so after a wait those two show the new tab.
    const middle = event.button === 1;
    const replay = new MouseEvent("click", { bubbles: true, cancelable: true, view: window, shiftKey: event.shiftKey, altKey: event.altKey, ctrlKey: event.ctrlKey || middle, metaKey: event.metaKey || middle });
    try { exportLink.dispatchEvent(replay); } finally { following = false; }
  };
  exportLink.addEventListener("click", follow);
  exportLink.addEventListener("auxclick", follow);
  bindRangeMenus(settings);
  settings.querySelectorAll<HTMLButtonElement>("[data-import-host]").forEach((item) => item.addEventListener("click", () => {
    importHost = item.dataset.importHost || "";
    $("#import-host-button").textContent = item.textContent;
    settings.querySelectorAll<HTMLButtonElement>("[data-import-host]").forEach((option) => {
      option.classList.toggle("active", option === item);
      option.setAttribute("aria-checked", String(option === item));
    });
    closeRangeMenus(true);
  }));
  const fileInput = $("#import-file") as HTMLInputElement;
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    $("#import-file-name").textContent = file ? file.name : "Choose a CSV file";
    $("#import-file-meta").textContent = file ? formatFileSize(file.size) : "xAI unified usage export, up to 10 MB";
  });
  const form = $("#cursor-import-form") as HTMLFormElement;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const file = fileInput.files?.[0];
    if (!file) { showToast("Choose a CSV file"); return; }
    if (file.size > 10 * 1024 * 1024) { showToast("CSV must be 10 MB or smaller"); return; }
    const hostId = importHost;
    let summary = "";
    cursorImportRunning = true;
    cursorImportsStarted++;
    showCursorImport("Importing…", `<div class="import-progress">Importing ${escapeHtml(file.name)}. This can take a few seconds.</div>`);
    try {
      const response = await fetch(`/api/v1/usage/import${hostId ? `?hostId=${encodeURIComponent(hostId)}` : ""}`, { method: "POST", headers: { "Content-Type": "text/csv" }, body: file });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Cursor usage could not be imported");
      summary = cursorImportSummary(result as CursorImportResult);
      showToast("Cursor usage imported");
      showCursorImport("Updating…", summary);
      // The rows are saved by now, so a failed reload must not keep the summary or the new export dates away.
      await loadDashboard(true).catch((error: unknown) => showToast(error instanceof Error ? error.message : "Dashboard request failed"));
      // The first import adds the Cursor source toggle.
      await loadSettings();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Cursor usage could not be imported");
    } finally {
      cursorImportRunning = false;
      // A finished import starts the form afresh. A failed one keeps the file and machine for another try.
      if (summary) renderCursorImportSettings(state.dashboard?.usage);
      showCursorImport(null, summary);
    }
  });
}

function renderDeviceSettings(): void {
  const container = document.querySelector<HTMLElement>("#usage-device-settings");
  if (!container) return;
  const port = remoteTriggerPort ?? 4174;
  container.innerHTML = `<label class="setting-row"><div class="setting-copy"><div class="provider-name">This device runs a remote agent</div><div class="provider-sub">Refreshing here wakes the agent on 127.0.0.1:${port} at once instead of at its next check-in. Your browser may ask once for local network access. Saved on this device.</div></div><input class="switch" type="checkbox" data-kind="local-agent" ${localAgentEnabled() ? "checked" : ""} aria-label="This device runs a remote agent" /></label>`;
  container.querySelector<HTMLInputElement>("[data-kind='local-agent']")?.addEventListener("change", (event) => {
    const enabled = (event.target as HTMLInputElement).checked;
    try {
      if (enabled) localStorage.setItem(localAgentStorageKey, "1");
      else localStorage.removeItem(localAgentStorageKey);
    } catch { /* Storage unavailable: the toggle lasts only for this page. */ }
    showToast(enabled ? "Refreshes on this device will wake its remote agent" : "Refreshes on this device no longer wake a local agent");
  });
}

function renderColdUsageSettings(usage: Usage | undefined): void {
  const end = usage?.to && validDateInput(usage.to) ? usage.to : new Date().toISOString().slice(0, 10);
  const start = shiftDate(end, -6);
  const hosts = usage?.hosts || [];
  const hostOptions = [{ id: "", label: "All machines" }, ...hosts.map((host) => ({ id: host.hostId, label: `${host.hostId}${host.local ? " (local)" : ""}` }))].map((host) => `<button type="button" role="menuitemradio" tabindex="-1" aria-checked="${host.id === ""}" class="${host.id === "" ? "active" : ""}" data-cold-host="${escapeHtml(host.id)}">${escapeHtml(host.label)}</button>`).join("");
  $("#usage-cold-settings").innerHTML = `<p class="dialog-copy cold-copy">Collect historical usage from one machine or all machines. This can take up to 30 minutes. Offline mode uses cached pricing; online mode can fetch pricing updates.</p><form id="cold-usage-form" class="cold-usage-form"><div class="cold-field"><span id="cold-host-label">Machine</span><input type="hidden" id="cold-host" name="hostId" value="" /><div class="range-menu cold-host-menu"><button class="range-menu-button" id="cold-host-button" type="button" aria-labelledby="cold-host-label cold-host-button" aria-haspopup="menu" aria-expanded="false" aria-controls="cold-host-options">All machines</button><div class="range-menu-items" id="cold-host-options" role="menu" aria-labelledby="cold-host-label">${hostOptions}</div></div></div><div class="cold-date-row"><label class="cold-field"><span>From</span><input id="cold-from" type="date" value="${escapeHtml(start)}" required /></label><label class="cold-field"><span>To</span><input id="cold-to" type="date" value="${escapeHtml(end)}" required /></label></div><fieldset class="cold-mode"><legend>Pricing</legend><label><input type="radio" name="cold-mode" value="offline" checked /> Offline</label><label><input type="radio" name="cold-mode" value="online" /> Online</label></fieldset><button class="text-button cold-submit" type="submit">Load older usage</button></form>`;
  const settings = $("#usage-cold-settings") as HTMLElement;
  bindRangeMenus(settings);
  settings.querySelectorAll<HTMLButtonElement>("[data-cold-host]").forEach((item) => item.addEventListener("click", () => {
    const hostId = item.dataset.coldHost || "";
    ($("#cold-host") as HTMLInputElement).value = hostId;
    $("#cold-host-button").textContent = item.textContent;
    settings.querySelectorAll<HTMLButtonElement>("[data-cold-host]").forEach((option) => {
      const selected = option === item;
      option.classList.toggle("active", selected);
      option.setAttribute("aria-checked", String(selected));
    });
    closeRangeMenus(true);
  }));
  const form = $("#cold-usage-form") as HTMLFormElement;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const from = ($("#cold-from") as HTMLInputElement).value;
    const to = ($("#cold-to") as HTMLInputElement).value;
    if (!validDateInput(from) || !validDateInput(to) || from > to) {
      showToast("Choose an ordered date range");
      return;
    }
    const hostId = ($("#cold-host") as HTMLInputElement).value;
    const mode = (form.querySelector<HTMLInputElement>("input[name='cold-mode']:checked")?.value || "offline");
    const submit = form.querySelector<HTMLButtonElement>(".cold-submit");
    if (submit) submit.disabled = true;
    try {
      const response = await fetch("/api/v1/usage/cold", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...(hostId ? { hostId } : {}), from, to, mode }) });
      const result = await response.json().catch(() => ({})) as { error?: string; failedHosts?: string[]; fullHosts?: string[] };
      // For all machines, a 429 or 500 that names the hosts it skipped still queued the backfill everywhere else, this
      // device included. For one machine it means nothing was queued.
      const skipped = hostId ? [] : [...(result.failedHosts ?? []), ...(result.fullHosts ?? [])];
      if (!response.ok && !skipped.length) throw new Error(result.error || "Cold backfill could not be started");
      void wakeLocalAgent();
      showToast(skipped.length ? `Loading older usage, but not for ${skipped.join(", ")}` : "Loading older usage. This can take up to 30 minutes.");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Cold backfill could not be started");
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}

/** With a signal, the load ends with an error once that is aborted, and draws nothing. */
async function loadSettings(signal?: AbortSignal): Promise<void> {
  const answerExportDate = askCursorExportDate();
  const noteVersion = askServerVersion();
  const redrawCursorImport = askCursorImportRedraw();
  const response = await fetch("/api/v1/providers", signal ? { signal } : undefined);
  if (!response.ok) throw new Error("Settings could not be loaded");
  const data = await response.json() as ProvidersResponse & { version?: unknown };
  answerExportDate(data.cursorLastEventTime);
  noteVersion(data.version);
  await fetchLabelIcons(signal);
  signal?.throwIfAborted();
  settingsUsageSourceLabels = data.usageSourceLabels || {};
  remoteTriggerPort = data.remoteTriggerPort ?? null;
  providerOrder = data.providerOrder;
  const quotaSettings = providerOrder.map((id, index) => { const provider = data.providers[id]; return `<div class="setting-row" data-provider-row="${id}"><div class="setting-copy"><div class="provider-name">${sourceIcon(id)}${provider.name}</div><div class="provider-sub">${provider.description}${provider.configured ? " · configured" : " · credentials not detected"}</div></div><div class="order-actions"><button class="order-button" type="button" data-order-direction="up" data-provider="${id}" aria-label="Move ${provider.name} up" ${index === 0 ? "disabled" : ""}>↑</button><button class="order-button" type="button" data-order-direction="down" data-provider="${id}" aria-label="Move ${provider.name} down" ${index === providerOrder.length - 1 ? "disabled" : ""}>↓</button><input class="switch" type="checkbox" data-kind="provider" data-provider="${id}" ${provider.enabled ? "checked" : ""} aria-label="Enable ${provider.name}" /></div></div>`; }).join("");
  const usageNames = usageSourceName;
  const usageIds = Object.keys(data.usageSources || {}).sort((left, right) => {
    const knownOrder = ["codex", "opencode", "hermes", "antigravity", "claude", "grok", "cursor"];
    const leftIndex = knownOrder.indexOf(left);
    const rightIndex = knownOrder.indexOf(right);
    if (leftIndex >= 0 || rightIndex >= 0) return (leftIndex < 0 ? Number.MAX_SAFE_INTEGER : leftIndex) - (rightIndex < 0 ? Number.MAX_SAFE_INTEGER : rightIndex);
    return left.localeCompare(right);
  });
  const usageSettings = usageIds.map((id) => `<label class="setting-row"><div class="setting-copy"><div class="provider-name">${sourceIcon(id)}${escapeHtml(usageNames(id))} usage</div><div class="provider-sub">${id === "cursor" ? "Imported from the xAI usage CSV" : "Provider group from shared ccusage output"}${usageDisplaySource(id) !== id ? ` · shown as ${escapeHtml(usageNames(usageDisplaySource(id)))}` : ""}</div></div><input class="switch" type="checkbox" data-kind="usage" data-provider="${escapeHtml(id)}" ${data.usageSources?.[id]?.enabled ? "checked" : ""} aria-label="Enable ${escapeHtml(usageNames(id))} usage" /></label>`).join("");
  $("#provider-settings").innerHTML = `<p class="settings-group">Quota providers</p>${quotaSettings}<p class="settings-group">Usage sources</p>${usageSettings}`;
  renderAppearanceSettings(data, usageIds);
  redrawCursorImport(state.dashboard?.usage);
  renderColdUsageSettings(state.dashboard?.usage);
  renderDeviceSettings();
  document.querySelectorAll<HTMLButtonElement>(".order-button").forEach((button) => button.addEventListener("click", async () => { const id = button.dataset.provider || ""; const index = providerOrder.indexOf(id); const nextIndex = index + (button.dataset.orderDirection === "up" ? -1 : 1); if (index < 0 || nextIndex < 0 || nextIndex >= providerOrder.length) return; const nextOrder = [...providerOrder]; [nextOrder[index], nextOrder[nextIndex]] = [nextOrder[nextIndex], nextOrder[index]]; document.querySelectorAll<HTMLButtonElement>(".order-button").forEach((item) => { item.disabled = true; }); try { const save = await fetch("/api/v1/providers/order", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ order: nextOrder }) }); if (!save.ok) throw new Error("Provider order could not be saved"); providerOrder = nextOrder; if (state.dashboard) renderQuotas(state.dashboard); await loadSettings(); showToast("Provider order saved"); } catch (error) { showToast(error instanceof Error ? error.message : "Provider order could not be saved"); await loadSettings(); } }));
  document.querySelectorAll<HTMLInputElement>("#provider-settings .switch").forEach((input) => input.addEventListener("change", async (event) => { const target = event.target as HTMLInputElement; const id = target.dataset.provider || ""; const kind = target.dataset.kind || ""; const path = kind === "usage" ? `/api/v1/usage-sources/${encodeURIComponent(id)}/enabled` : `/api/v1/providers/${encodeURIComponent(id)}/enabled`; await fetch(path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: target.checked }) }); showToast(`${kind === "usage" ? usageNames(id) + " usage" : data.providers[id].name} ${target.checked ? "enabled" : "disabled"}`); await loadDashboard(true); }));
}

function showToast(message: string): void { const toast = $("#toast"); toast.textContent = message; toast.classList.add("show"); setTimeout(() => toast.classList.remove("show"), 2200); }

type SettingsSection = "appearance" | "sources" | "usage";
const settingsSections: SettingsSection[] = ["appearance", "sources", "usage"];
const settingsSectionStorageKey = "quota-dashboard.settings-section";
const toolColorsPath = "/api/v1/appearance/colors";
let savedToolColors: Record<string, string> = {};
// One undo step per tool: the override (null = default) held before its latest change. Memory only.
const colorUndo = new Map<string, string | null>();
const colorEditStart = new Map<string, string | null>();
let colorSaveQueue: Promise<void> = Promise.resolve();
// A page-close save still in flight; refetches wait for it so they never read colors older than it.
let keepaliveColorSave: Promise<void> | null = null;
let activeSettingsSection: SettingsSection | null = null;
let settingsHistoryPushed = false;

function cleanToolColors(raw: unknown): Record<string, string> {
  const colors: Record<string, string> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) for (const [key, value] of Object.entries(raw)) if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)) colors[key] = value.toLowerCase();
  return colors;
}

// Unsaved local edits win over a refetch; everything else follows the server.
function adoptServerColors(next: Record<string, string>): void {
  const merged = { ...next };
  for (const id of new Set([...Object.keys(savedToolColors), ...Object.keys(toolColors)])) {
    if ((toolColors[id] ?? null) === (savedToolColors[id] ?? null)) continue;
    if (Object.hasOwn(toolColors, id)) merged[id] = toolColors[id]; else delete merged[id];
  }
  toolColors = merged;
  savedToolColors = next;
}

/** With a signal, an answer that arrives after it was aborted is dropped, so it cannot replace newer colors. */
async function fetchToolColors(signal?: AbortSignal): Promise<void> {
  try {
    while (keepaliveColorSave) await keepaliveColorSave;
    if (signal?.aborted) return;
    const response = await fetch(toolColorsPath, signal ? { signal } : undefined);
    if (!response.ok) return;
    const colors = (await response.json()).colors;
    if (signal?.aborted) return;
    adoptServerColors(cleanToolColors(colors));
  } catch { /* Colors fall back to the last known values. */ }
}

function pendingColorChanges(): Record<string, string | null> {
  const changes: Record<string, string | null> = {};
  for (const id of new Set([...Object.keys(savedToolColors), ...Object.keys(toolColors)])) {
    const current = toolColors[id] ?? null;
    if (current !== (savedToolColors[id] ?? null)) changes[id] = current;
  }
  return changes;
}

function saveToolColors(keepalive = false): Promise<void> {
  const request = (changes: Record<string, string | null>) => fetch(toolColorsPath, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ colors: changes }), ...(keepalive ? { keepalive: true } : {}) });
  if (keepalive) {
    const changes = pendingColorChanges();
    if (!Object.keys(changes).length) return Promise.resolve();
    // Treat the keepalive write as saved; a back/forward cache restore reconciles with the server on pageshow.
    for (const [id, color] of Object.entries(changes)) { if (color) savedToolColors[id] = color; else delete savedToolColors[id]; }
    const pending: Promise<void> = request(changes).then(() => {}, () => {}).finally(() => { if (keepaliveColorSave === pending) keepaliveColorSave = null; });
    keepaliveColorSave = pending;
    return Promise.resolve();
  }
  colorSaveQueue = colorSaveQueue.then(async () => {
    const changes = pendingColorChanges();
    const ids = Object.keys(changes);
    if (!ids.length) return;
    try {
      const response = await request(changes);
      if (!response.ok) throw new Error("Colors could not be saved");
      for (const id of ids) { const color = changes[id]; if (color) savedToolColors[id] = color; else delete savedToolColors[id]; }
    } catch (error) {
      // Only roll back tools the user hasn't edited again since this request was sent.
      const stale = ids.filter((id) => (toolColors[id] ?? null) === changes[id]);
      for (const id of stale) { if (Object.hasOwn(savedToolColors, id)) toolColors[id] = savedToolColors[id]; else delete toolColors[id]; }
      applyToolColors(stale);
      stale.forEach(updateColorRow);
      showToast(error instanceof Error ? error.message : "Colors could not be saved");
    }
  });
  return colorSaveQueue;
}

function toolColorHex(id: string): string {
  return toolColors[id] ?? defaultToolHex(id);
}

function setToolColor(id: string, color: string | null): void {
  restoreToolColor(id, color === defaultToolHex(id) ? null : color);
}

/** Sets a color even if it equals the default, which for a family is its tool's color and can change later. */
function restoreToolColor(id: string, color: string | null): void {
  if (color === null) delete toolColors[id]; else toolColors[id] = color;
  applyToolColors([id]);
  updateColorRow(id);
}

function updateColorRow(id: string): void {
  updateOneColorRow(id);
  // Families without a color of their own follow this tool.
  document.querySelectorAll<HTMLElement>("[data-tool-row]").forEach((row) => { if (familyTool(row.dataset.toolRow!) === id) updateOneColorRow(row.dataset.toolRow!); });
}

function updateOneColorRow(id: string): void {
  const row = Array.from(document.querySelectorAll<HTMLElement>("[data-tool-row]")).find((item) => item.dataset.toolRow === id);
  if (!row) return;
  const hex = toolColorHex(id);
  const input = row.querySelector<HTMLInputElement>("[data-tool-color]")!;
  if (input.value !== hex) input.value = hex;
  row.querySelector<HTMLElement>("[data-color-reset]")!.hidden = hex === defaultToolHex(id) && !Object.hasOwn(toolColors, id);
  row.querySelector<HTMLElement>("[data-color-undo]")!.hidden = !colorUndo.has(id);
}

function previewToolColor(id: string, color: string): void {
  if (!colorEditStart.has(id)) colorEditStart.set(id, toolColors[id] ?? null);
  setToolColor(id, color.toLowerCase());
  const start = colorEditStart.get(id) ?? null;
  if ((toolColors[id] ?? null) === start) colorUndo.delete(id); else colorUndo.set(id, start);
  updateColorRow(id);
}

let savedLabelIcons: Record<string, string> = {};
const labelIconErrors = new Map<string, string>();
const previewedLabelIcons = new Map<string, string>();
const pendingLabelIcons = new Map<string, object>();
// The raw value last rendered or captured for each input, including unblurred edits.
const labelIconInputBaselines = new WeakMap<HTMLInputElement, string>();
const iconSaveError = "Icon assignment could not be saved. Reopen Settings to retry.";
let iconSaveQueue: Promise<void> = Promise.resolve();
let keepaliveIconSave: Promise<void> | null = null;
const labelIconsPath = "/api/v1/appearance/icons";

/** With a signal, an answer that arrives after it was aborted is dropped, so it cannot replace newer icons. */
async function fetchLabelIcons(signal?: AbortSignal): Promise<void> {
  try {
    while (keepaliveIconSave) await keepaliveIconSave;
    if (signal?.aborted) return;
    const response = await fetch(labelIconsPath, signal ? { signal } : undefined);
    if (!response.ok) return;
    const data = await response.json();
    if (signal?.aborted) return;
    const next: Record<string, string> = {};
    configuredLabelNames = {};
    for (const [id, label] of Object.entries(data.labels || {})) if (/^openrouter-[a-f0-9]{24}$/.test(id) && typeof label === "string") configuredLabelNames[id] = label;
    for (const [id, slug] of Object.entries(data.icons || {})) if (/^openrouter-[a-f0-9]{24}$/.test(id) && typeof slug === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length <= 100) next[id] = slug;
    const merged = { ...next };
    for (const id of new Set([...Object.keys(savedLabelIcons), ...Object.keys(labelIcons)])) {
      if (data.labelsConfirmed && !Object.hasOwn(configuredLabelNames, id)) { labelIconErrors.delete(id); continue; }
      if ((savedLabelIcons[id] ?? null) === (labelIcons[id] ?? null)) continue;
      if (labelIcons[id]) merged[id] = labelIcons[id]; else delete merged[id];
    }
    labelIcons = merged;
    savedLabelIcons = next;
    document.querySelectorAll<HTMLInputElement>("[data-label-icon]").forEach((input) => {
      const id = input.dataset.labelIcon!;
      const baseline = labelIconInputBaselines.get(input);
      if (baseline === undefined || input.value !== baseline) return;
      const value = labelIcons[id] || "";
      input.value = value;
      labelIconInputBaselines.set(input, value);
      previewedLabelIcons.set(id, value);
    });
    for (const [id, revision] of Object.entries(data.revisions || {})) if (/^[a-f0-9]{64}$/.test(String(revision))) iconRevisions[id] = revision as string;
  } catch { /* Keep the last assignments while offline. */ }
}

function saveLabelIcons(keepalive = false): Promise<void> {
  // A dialog close need not move focus, so capture the active field here too.
  document.querySelectorAll<HTMLInputElement>("[data-label-icon]").forEach((input) => { void previewLabelIcon(input); });
  const save = async () => {
    const changes: Record<string, string | null> = {};
    for (const id of new Set([...Object.keys(savedLabelIcons), ...Object.keys(labelIcons)])) if ((labelIcons[id] ?? null) !== (savedLabelIcons[id] ?? null)) changes[id] = labelIcons[id] ?? null;
    if (!Object.keys(changes).length) return;
    try {
      const response = await fetch(labelIconsPath, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ icons: changes }), ...(keepalive ? { keepalive: true } : {}) });
      if (!response.ok) throw new Error("Icon assignments could not be saved");
      const result = await response.json();
      for (const [id, slug] of Object.entries(changes)) {
        const saved = result.icons?.[id];
        if (saved) savedLabelIcons[id] = saved; else delete savedLabelIcons[id];
        if ((labelIcons[id] ?? null) === slug && saved !== slug && !(saved === undefined && slug === null)) delete labelIcons[id];
        if (labelIconErrors.get(id) === iconSaveError) labelIconErrors.delete(id);
        updateLabelIconRow(id);
      }
    } catch {
      for (const id of Object.keys(changes)) { labelIconErrors.set(id, iconSaveError); updateLabelIconRow(id); }
      if (!keepalive) showToast("Icon assignments could not be saved. Reopen Settings to retry.");
    }
  };
  if (keepalive) {
    const pending = save().finally(() => { if (keepaliveIconSave === pending) keepaliveIconSave = null; });
    keepaliveIconSave = pending;
    return pending;
  }
  iconSaveQueue = iconSaveQueue.then(save);
  return iconSaveQueue;
}

function updateLabelIconRow(id: string): void {
  const row = Array.from(document.querySelectorAll<HTMLElement>("[data-tool-row]")).find((item) => item.dataset.toolRow === id);
  if (!row) return;
  const error = row.querySelector<HTMLElement>("[data-icon-error]");
  if (error) { error.textContent = labelIconErrors.get(id) || (labelIcons[id] && !pendingLabelIcons.has(id) && !hasSourceIcon(id) ? "Icon unavailable. Edit the slug to retry." : ""); error.hidden = !error.textContent; }
  const name = row.querySelector<HTMLElement>(".provider-name");
  if (name) name.innerHTML = `${sourceIcon(id)}${escapeHtml(configuredLabelNames[id] || usageSourceName(id))}`;
}

async function previewLabelIcon(input: HTMLInputElement): Promise<void> {
  const id = input.dataset.labelIcon!;
  const slug = input.value.trim();
  input.value = slug;
  if (slug && (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 100)) {
    labelIconErrors.set(id, "Use lowercase letters, numbers and hyphens, not a URL."); updateLabelIconRow(id); return;
  }
  labelIconInputBaselines.set(input, slug);
  // Fetch only after an edit, never when reopening Settings or blurring an unchanged field.
  if ((labelIcons[id] || "") === slug && (!previewedLabelIcons.has(id) || previewedLabelIcons.get(id) === slug)) {
    if (labelIconErrors.get(id) === "Use lowercase letters, numbers and hyphens, not a URL.") { labelIconErrors.delete(id); updateLabelIconRow(id); }
    return;
  }
  if (slug) labelIcons[id] = slug; else delete labelIcons[id];
  const pending = {};
  if (slug) pendingLabelIcons.set(id, pending); else pendingLabelIcons.delete(id);
  previewedLabelIcons.set(id, slug);
  labelIconErrors.delete(id);
  updateLabelIconRow(id);
  if (state.dashboard) renderUsage(state.dashboard.usage, "preserve");
  if (!slug) return;
  try {
    const response = await fetch(`${labelIconsPath}/preview`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ slug }) });
    const result = await response.json();
    if (labelIcons[id] !== slug || pendingLabelIcons.get(id) !== pending) return;
    if (!response.ok || !/^[a-f0-9]{64}$/.test(result.revision || "")) {
      if (labelIconErrors.get(id) !== iconSaveError) labelIconErrors.set(id, typeof result.error === "string" ? result.error : "Icon unavailable. Edit the slug to retry.");
    } else {
      iconRevisions[`selfhst-${slug}`] = result.revision;
      if (labelIconErrors.get(id) !== iconSaveError) labelIconErrors.delete(id);
    }
  } catch {
    if (labelIcons[id] !== slug || pendingLabelIcons.get(id) !== pending) return;
    if (labelIconErrors.get(id) !== iconSaveError) labelIconErrors.set(id, "Icon unavailable. Edit the slug to retry.");
  } finally {
    if (pendingLabelIcons.get(id) === pending) pendingLabelIcons.delete(id);
  }
  updateLabelIconRow(id);
  if (state.dashboard) renderUsage(state.dashboard.usage, "preserve");
}

function appearanceIconField(id: string, name: string): string {
  if (/^openrouter-[a-f0-9]{24}$/.test(id)) return `<div class="label-icon-field"><input type="text" class="icon-slug-input" data-label-icon="${escapeHtml(id)}" value="${escapeHtml(labelIcons[id] || "")}" placeholder="Icon slug" maxlength="100" spellcheck="false" autocapitalize="none" aria-label="${escapeHtml(name)} selfh.st icon slug" /><a href="https://selfh.st/icons/" target="_blank" rel="noopener noreferrer">selfh.st catalog</a></div><div class="provider-sub icon-error" data-icon-error role="status" hidden></div>`;
  const icon = sourceIcons[id];
  return icon ? `<div class="provider-sub icon-source">${escapeHtml(builtInIconSources[icon])}</div>` : "";
}

function renderAppearanceSettings(data: ProvidersResponse, usageIds: string[]): void {
  for (const [id, error] of labelIconErrors) if (error === "Use lowercase letters, numbers and hyphens, not a URL.") labelIconErrors.delete(id);
  const tools = new Map<string, string>();
  for (const id of data.providerOrder) { const tool = toolId(id); if (!tools.has(tool)) tools.set(tool, tool === id ? data.providers[id]?.name || usageSourceName(tool) : usageSourceName(tool)); }
  // Merged sources (Gemini, Cursor) are drawn with their display tool, so they get no color row of their own.
  for (const id of usageIds) { const tool = toolId(usageDisplaySource(id)); if (!tools.has(tool)) tools.set(tool, usageSourceName(tool)); }
  for (const [id, name] of Object.entries(configuredLabelNames)) tools.set(id, name);
  const colorRow = ([id, name]: [string, string]): string => `<div class="setting-row color-row" data-tool-row="${escapeHtml(id)}"><div class="setting-copy"><div class="provider-name">${sourceIcon(id)}${escapeHtml(name)}</div>${appearanceIconField(id, name)}${familyTool(id) ? `<div class="provider-sub">Same as ${escapeHtml(usageSourceName(familyTool(id)!))} unless changed</div>` : ""}</div><div class="color-actions"><button class="text-button color-action" type="button" data-color-undo="${escapeHtml(id)}" aria-label="Undo ${escapeHtml(name)} color change" hidden>Undo</button><button class="text-button color-action" type="button" data-color-reset="${escapeHtml(id)}" aria-label="Reset ${escapeHtml(name)} color to default" hidden>Reset</button><input class="color-input" type="color" data-tool-color="${escapeHtml(id)}" value="${toolColorHex(id)}" aria-label="${escapeHtml(name)} color" /></div></div>`;
  const rows = [...tools].map(colorRow).join("");
  // Most of the families models.dev knows are never used here, so only the used and changed ones are listed openly.
  const listed = new Set([...(state.dashboard?.usage?.records || []).map((record) => modelFamily(record.model)), ...Object.keys(toolColors).filter((id) => familyInfo(id))]);
  const families = new Map((Object.keys(modelFamilies()).length ? sortFamilies : () => [])([...Object.keys(modelFamilies()).map((word) => `${familyPrefix}${word}`), otherFamily]).map((id) => [id, `${usageSourceName(id)}${id === otherFamily ? " families" : " family"}`]));
  const familyRows = (inUse: boolean): string => [...families].filter(([id]) => listed.has(id) === inUse).map(colorRow).join("");
  const familyList = !Object.keys(modelFamilies()).length ? "" : `<p class="settings-group">Families</p><div class="color-list">${familyRows(true)}</div><details class="more-families"><summary>${listed.size ? "More families" : "All families"}</summary><div class="color-list">${familyRows(false)}</div></details>`;
  const container = $("#appearance-settings") as HTMLElement;
  container.innerHTML = `<p class="settings-group">Display</p><label class="setting-row"><div class="setting-copy"><div class="provider-name">12-hour times</div><div class="provider-sub">Show times with AM and PM. Saved on this device.</div></div><input class="switch" type="checkbox" data-kind="time-format" ${state.hour12 ? "checked" : ""} aria-label="Use 12-hour clock" /></label><p class="settings-group">Colors</p><div class="color-list">${rows}</div>${familyList}`;
  document.querySelectorAll<HTMLInputElement>("[data-label-icon]").forEach((input) => labelIconInputBaselines.set(input, input.value));
  [...tools.keys(), ...families.keys()].forEach(updateOneColorRow);
  tools.forEach((_, id) => { if (/^openrouter-[a-f0-9]{24}$/.test(id)) updateLabelIconRow(id); });
  container.oninput = (event) => { const target = element(event.target) as HTMLInputElement; if (target.dataset.toolColor) previewToolColor(target.dataset.toolColor, target.value); };
  container.onchange = (event) => {
    const target = element(event.target) as HTMLInputElement;
    if (target.dataset.toolColor) { colorEditStart.delete(target.dataset.toolColor); return; }
    if (event.type !== "change" || target.dataset.kind !== "time-format") return;
    state.hour12 = target.checked;
    localStorage.setItem(timeFormatStorageKey, state.hour12 ? "12" : "24");
    renderClock();
    if (state.dashboard) { renderQuotas(state.dashboard); renderStatus(state.dashboard); }
    showToast(`${state.hour12 ? "12-hour" : "24-hour"} clock enabled`);
  };
  container.onclick = (event) => {
    const button = element(event.target).closest<HTMLElement>("[data-color-reset], [data-color-undo]");
    if (!button) return;
    const id = button.dataset.colorReset || button.dataset.colorUndo || "";
    colorEditStart.delete(id);
    if (button.dataset.colorReset !== undefined) {
      colorUndo.set(id, toolColors[id] ?? null);
      setToolColor(id, null);
    } else {
      const previous = colorUndo.get(id) ?? null;
      colorUndo.delete(id);
      restoreToolColor(id, previous);
    }
  };
}

function settingsHashSection(): SettingsSection | null {
  const match = location.hash.match(/^#settings\/(appearance|sources|usage)$/);
  return match ? match[1] as SettingsSection : null;
}

function storedSettingsSection(): SettingsSection {
  const stored = localStorage.getItem(settingsSectionStorageKey);
  return settingsSections.find((section) => section === stored) ?? "sources";
}

function showSettingsSection(section: SettingsSection, updateUrl = true): void {
  if (activeSettingsSection === "appearance" && section !== "appearance") { void saveToolColors(); void saveLabelIcons(); }
  activeSettingsSection = section;
  localStorage.setItem(settingsSectionStorageKey, section);
  document.querySelectorAll<HTMLElement>("[data-settings-section]").forEach((tab) => {
    const selected = tab.dataset.settingsSection === section;
    tab.classList.toggle("active", selected);
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  });
  document.querySelectorAll<HTMLElement>("[data-settings-panel]").forEach((panel) => { panel.hidden = panel.dataset.settingsPanel !== section; });
  if (updateUrl && settingsHashSection() !== section) history.replaceState(null, "", `#settings/${section}`);
}

/** Settings is loading so that it can open. */
let settingsOpening = false;
/** Settings should still open once it has loaded. Going back to an address without a section cancels that. */
let settingsWanted = false;
/** Whether Back or Forward led to the current address. Closing Settings then goes back instead of changing the address. */
let addressFromHistory = false;

/** Opens Settings on the section in the address, or on the last used one if the address names none. */
async function openSettings(): Promise<void> {
  settingsWanted = true;
  // One load serves every request made meanwhile: another would redraw Settings after it opened and undo edits.
  if (settingsOpening) return;
  settingsOpening = true;
  // A load that never ended would leave the Settings button dead.
  const deadline = AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS);
  try {
    // The load can also wait on a pending icon save, which the signal does not end.
    await Promise.race([loadSettings(deadline), new Promise<never>((_resolve, reject) => deadline.addEventListener("abort", () => reject(deadline.reason), { once: true }))]);
    if (!settingsWanted) return;
    const dialog = $("#settings-dialog") as HTMLDialogElement;
    const linked = settingsHashSection();
    const target = linked ?? storedSettingsSection();
    showSettingsSection(target, false);
    dialog.showModal();
    if (linked) settingsHistoryPushed = addressFromHistory; else { history.pushState(null, "", `#settings/${target}`); settingsHistoryPushed = true; }
  } catch (error) {
    if (settingsWanted) showToast(deadline.aborted ? "Settings request timed out" : error instanceof Error ? error.message : "Settings could not be loaded");
  } finally {
    settingsOpening = false;
  }
}

/** Opens Settings whenever the address names a section, but not before `ready` settles. */
function bindSettingsDialog(ready: Promise<unknown>): void {
  const dialog = $("#settings-dialog") as HTMLDialogElement;
  $("#settings-button").addEventListener("click", () => void openSettings());
  $("#close-settings").addEventListener("click", () => dialog.close());
  $("#appearance-settings").addEventListener("focusout", (event: Event) => { const input = element(event.target) as HTMLInputElement; if (input.dataset.toolColor) colorEditStart.delete(input.dataset.toolColor); if (input.dataset.labelIcon) void previewLabelIcon(input); });
  $("#appearance-settings").addEventListener("keydown", (event: KeyboardEvent) => { const input = element(event.target) as HTMLInputElement; if (event.key === "Enter" && input.dataset.labelIcon) { event.preventDefault(); void previewLabelIcon(input); } });
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-settings-section]"));
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => showSettingsSection(tab.dataset.settingsSection as SettingsSection));
    tab.addEventListener("keydown", (event) => {
      const next = event.key === "ArrowDown" || event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowUp" || event.key === "ArrowLeft" ? (index - 1 + tabs.length) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
      if (next < 0) return;
      event.preventDefault();
      showSettingsSection(tabs[next].dataset.settingsSection as SettingsSection);
      tabs[next].focus();
    });
  });
  dialog.addEventListener("close", () => {
    if (activeSettingsSection === "appearance") { void saveToolColors(); void saveLabelIcons(); }
    activeSettingsSection = null;
    if (settingsHashSection()) { if (settingsHistoryPushed) history.back(); else history.replaceState(null, "", location.pathname + location.search); }
    settingsHistoryPushed = false;
  });
  const openFromUrl = () => {
    const section = settingsHashSection();
    if (dialog.open) { if (section) showSettingsSection(section, false); else dialog.close(); return; }
    if (section) void openSettings();
  };
  window.addEventListener("popstate", () => { addressFromHistory = true; if (!settingsHashSection()) settingsWanted = false; if (dialog.open) openFromUrl(); else void ready.then(openFromUrl); });
  window.addEventListener("pagehide", () => { void saveToolColors(true); void saveLabelIcons(true); });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    void fetchToolColors().then(() => { applyToolColors(); document.querySelectorAll<HTMLElement>("[data-tool-row]").forEach((row) => updateColorRow(row.dataset.toolRow || "")); });
    void fetchLabelIcons().then(() => { if (state.dashboard) renderUsage(state.dashboard.usage, "preserve"); document.querySelectorAll<HTMLElement>("[data-tool-row]").forEach((row) => updateLabelIconRow(row.dataset.toolRow || "")); });
  });
  void ready.then(openFromUrl);
}

$("#refresh-button").addEventListener("click", async () => {
  if (!beginRefresh("refresh-button")) return;
  let baseline: HotUsageBaseline | null = null;
  let startedAt = 0;
  let refreshStarted = false;
  let refreshedUsage: Usage | null = null;
  try {
    baseline = usageHotBaseline(state.dashboard?.usage);
    startedAt = Date.now();
    const warning = await startUsageRefresh();
    refreshStarted = true;
    await loadDashboard(true);
    refreshedUsage = state.dashboard?.usage || null;
    showToast(warning ?? "Quotas and usage refresh started");
  } catch (error) {
    const message = error instanceof Error ? error.message : "Refresh failed";
    setRefreshStatus(message);
    showToast(message);
  } finally {
    if (refreshStarted && refreshedUsage && baseline) startHotUsagePolling(baseline, refreshedUsage, startedAt, usageHotTargetIds(refreshedUsage));
    endRefresh();
  }
});
$("#usage-refresh-button").addEventListener("click", async () => {
  if (!beginRefresh("usage-refresh-button")) return;
  let baseline: HotUsageBaseline | null = null;
  let startedAt = 0;
  let refreshStarted = false;
  let initialUsage: Usage | null = null;
  try {
    baseline = usageHotBaseline(state.dashboard?.usage);
    startedAt = Date.now();
    // While the page's first load runs there is no usage to refresh from, and that load is not this refresh's to cut
    // short. Once it has failed, a refresh loads the dashboard again, as before.
    if (!state.dashboard && firstDashboardLoadPending) throw new Error("Usage is still loading. Refresh usage once it appears.");
    const warning = await startUsageRefresh();
    refreshStarted = true;
    initialUsage = await loadUsage(false, AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS));
    // loadUsage has already shown why; one toast is enough.
    if (!initialUsage) setRefreshStatus("Usage could not be loaded. Refresh usage to try again.");
    else showToast(warning ?? "Usage refresh started");
  } catch (error) {
    const message = error instanceof Error ? error.message : "Usage refresh failed";
    setRefreshStatus(message);
    showToast(message);
  } finally {
    if (refreshStarted && initialUsage && baseline) startHotUsagePolling(baseline, initialUsage, startedAt, usageHotTargetIds(initialUsage));
    endRefresh();
  }
});
$("#close-day-details").addEventListener("click", () => $("#day-details-dialog").close());
closeOnBackdropClick($("#day-details-dialog") as HTMLDialogElement);
// A tooltip that opened before this event had no size yet while tooltips were suppressed, so it is placed again.
$("#day-details-dialog").addEventListener("close", () => { $("#usage-chart").classList.remove("suppress-tooltips"); repositionActiveChartTooltip(); const trigger = activeDetailsTrigger; activeDetailsTrigger = null; if (trigger?.isConnected) trigger.focus(); else (document.activeElement as HTMLElement | null)?.blur?.(); });
bindModelDetailsDialog();
function updateRangeControls(): void {
  const label = usagePresetLabel(state.range);
  $("#usage-range").textContent = label;
  $("#usage-range").setAttribute("aria-label", `Usage period: ${label}`);
  document.querySelectorAll<HTMLButtonElement>("[data-range]").forEach((item) => {
    const selected = item.dataset.range === state.range;
    item.classList.toggle("active", selected);
    item.setAttribute("aria-checked", String(selected));
  });
}
document.querySelectorAll<HTMLButtonElement>("[data-range]").forEach((button) => button.addEventListener("click", async () => {
  const value = button.dataset.range || "today";
  state.range = value;
  state.days = value === "today" ? 1 : value.startsWith("relative-") ? Number(value.slice(9)) : value === "calendar-year" ? 365 : value === "calendar-month" ? 31 : 7;
  closeRangeMenus(true);
  updateRangeControls();
  updateRepresentationControls();
  await loadUsage();
}));
document.querySelectorAll<HTMLElement>("[data-representation]").forEach((button) => button.addEventListener("click", (event) => { const value = element(event.currentTarget).dataset.representation as ChartRepresentation | undefined; if (!value) return; state.representation = value; closeRangeMenus(true); updateRepresentationControls(); if (state.dashboard) renderUsage(state.dashboard.usage, "preserve"); }));
document.querySelectorAll<HTMLButtonElement>("[data-chart-group]").forEach((button) => button.addEventListener("click", () => {
  state.chartGroup = button.dataset.chartGroup === "family" ? "family" : "tool";
  try { localStorage.setItem(chartGroupStorageKey, state.chartGroup); } catch { /* The choice then lasts until a reload. */ }
  updateChartGroupControls();
  if (state.dashboard) renderUsage(state.dashboard.usage, "preserve");
}));
function bindRangeMenus(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>(".range-menu").forEach((container) => {
    const trigger = container.querySelector<HTMLButtonElement>(".range-menu-button");
    const menu = container.querySelector<HTMLElement>(".range-menu-items");
    if (!trigger || !menu) return;
    const enabledItems = () => Array.from(menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    const open = (last = false) => {
      closeRangeMenus();
      menu.classList.add("open");
      trigger.setAttribute("aria-expanded", "true");
      const triggerRect = trigger.getBoundingClientRect();
      const bounds = container.closest("dialog")?.getBoundingClientRect() || { top: 0, bottom: window.innerHeight };
      const below = bounds.bottom - triggerRect.bottom - 17;
      const above = triggerRect.top - bounds.top - 17;
      const height = menu.getBoundingClientRect().height;
      const opensUp = height > below && above > below;
      menu.classList.toggle("opens-up", opensUp);
      menu.style.maxHeight = `${Math.max(44, Math.min(height, opensUp ? above : below))}px`;
      const items = enabledItems();
      (last ? items.at(-1) : items.find((item) => item.getAttribute("aria-checked") === "true") || items[0])?.focus();
    };
    trigger.addEventListener("click", () => { if (menu.classList.contains("open")) closeRangeMenus(); else open(); });
    container.addEventListener("keydown", (event) => {
      if (event.target === trigger) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          open(event.key === "ArrowUp");
        }
        return;
      }
      if (event.key === "Tab") { closeRangeMenus(true); return; }
      const items = enabledItems();
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      let next: HTMLButtonElement | undefined;
      if (event.key === "ArrowDown") next = items[(index + 1) % items.length];
      else if (event.key === "ArrowUp") next = items[(index - 1 + items.length) % items.length];
      else if (event.key === "Home") next = items[0];
      else if (event.key === "End") next = items.at(-1);
      else if (event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey && event.key !== " ") {
        next = [...items.slice(index + 1), ...items.slice(0, index + 1)].find((item) => item.textContent?.trim().toLowerCase().startsWith(event.key.toLowerCase()));
      }
      if (next) { event.preventDefault(); next.focus(); }
    });
  });
}
bindRangeMenus();
function closeRangeMenus(restoreFocus = false): void {
  const trigger = document.querySelector<HTMLButtonElement>('.range-menu-button[aria-expanded="true"]');
  document.querySelectorAll<HTMLElement>(".range-menu-items").forEach((menu) => {
    menu.classList.remove("open", "opens-up");
    menu.style.removeProperty("max-height");
  });
  document.querySelectorAll(".range-menu-button").forEach((button) => button.setAttribute("aria-expanded", "false"));
  if (restoreFocus) trigger?.focus();
}
document.addEventListener("keydown", (event) => { if (event.key === "Escape") { if (document.querySelector(".range-menu-items.open")) event.preventDefault(); closeRangeMenus(true); closeHostStatusPopover(); } });
document.addEventListener("pointerdown", (event) => {
  if (!element(event.target).closest(".range-menu")) closeRangeMenus();
  if (activeHostStatusPopover && !element(event.target).closest(".usage-host-status-popover, .usage-host-alert")) closeHostStatusPopover();
});
document.addEventListener("focusin", (event) => {
  if (!element(event.target).closest(".range-menu")) closeRangeMenus();
  if (activeHostStatusPopover && !activeHostStatusPopover.anchor.closest(".usage-host-pill")?.contains(element(event.target))) closeHostStatusPopover();
});
function markFailedIcon(image: HTMLImageElement): void {
  image.closest(".source-icon")?.classList.add("icon-failed");
  if (image.dataset.icon?.startsWith("selfhst-")) for (const [id, slug] of Object.entries(labelIcons)) if (`selfhst-${slug}` === image.dataset.icon) { labelIconErrors.set(id, "Icon unavailable. Edit the slug to retry."); updateLabelIconError(id); }
}

function updateLabelIconError(id: string): void {
  document.querySelectorAll<HTMLElement>("[data-tool-row]").forEach((row) => {
    if (row.dataset.toolRow !== id) return;
    const error = row.querySelector<HTMLElement>("[data-icon-error]");
    if (error) { error.textContent = labelIconErrors.get(id) || ""; error.hidden = !error.textContent; }
  });
}

const VERSION_CHECK_INTERVAL_MS = 15 * 60_000;
let serverVersion: string | undefined;
const versionRequests = { sent: 0, applied: 0 };
let updateDismissed = false;

/** The popup's icon beside the page's version. The page has none until the server's version is known. Only the one that
 * applies is added: a screen reader reads a closed popup's text too, including what the stylesheet hides. */
const versionIcon = (name: string, label: string, path: string) => `<svg class="${name}" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="${label}"><path d="${path}"/></svg>`;
const VERSION_MATCH_ICON = versionIcon("version-match", "Same as the server", "M5 12.5l4.5 4.5L19 7.5");
const VERSION_MISMATCH_ICON = versionIcon("version-mismatch", "Differs from the server", "M20 7v5h-5M4 17v-5h5M6.1 6.1A8 8 0 0 1 20 12M4 12a8 8 0 0 0 13.9 5.9");

/** Whether the page has the notice. A page loaded while the server moves from an older release to this one can get the
 * old HTML with this script, and must still load its data. v0.122.0's page has the notice but not the Build number's
 * popup; there the browser's own tooltip keeps showing the versions. */
const hasUpdateNotice = () => Boolean($("#update-notice"));

/** Offers a reload when the server runs another version than this page, whose own version build-pwa.mjs wrote into the
 * footer. "Another" rather than "newer", so a rollback counts too. Dismissing lasts until the server's version changes
 * again or the page is reloaded.
 *
 * Call before sending a request, then pass the reply's version to the result. Replies can arrive out of order, so one is
 * dropped once a later request's is in: an old server's late reply must not undo a dismissal. The requests give the order
 * because the servers' clocks can differ or be set back. */
function askServerVersion(): (version: unknown) => void {
  const request = ++versionRequests.sent;
  return (version) => {
    if (!hasUpdateNotice() || typeof version !== "string" || !version || request < versionRequests.applied) return;
    versionRequests.applied = request;
    if (version !== serverVersion) updateDismissed = false;
    serverVersion = version;
    const build = $("#app-version");
    $("#update-notice").hidden = updateDismissed || version === build.dataset.version;
    const tooltip = $("#app-version-tip");
    if (tooltip) {
      $("#server-version").textContent = `Server: ${version}`;
      // v0.123.0's page has the popup without a place for the icon.
      const status = $("#version-status");
      if (status) status.innerHTML = version === build.dataset.version ? VERSION_MATCH_ICON : VERSION_MISMATCH_ICON;
      if (activeQuotaTooltip?.tooltip === tooltip) positionQuotaTooltip(build, tooltip);
    } else build.title = `Client: ${build.dataset.version}\nServer: ${version}`;
  };
}

/** A failure says nothing about the version (the server may be restarting), so it leaves the notice as it is. */
async function checkServerVersion(): Promise<void> {
  if (document.visibilityState !== "visible") return;
  const noteVersion = askServerVersion();
  try {
    const response = await fetch("/api/v1/time", { cache: "no-store", signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS) });
    if (response.ok) noteVersion((await response.json() as { version?: unknown }).version);
  } catch { /* Offline or restarting: the next check asks again. */ }
}

function bindUpdateNotice(): void {
  if (!hasUpdateNotice()) return;
  const tooltip = $("#app-version-tip");
  if (tooltip) bindQuotaTooltipTrigger($("#app-version"), tooltip);
  $("#update-reload").addEventListener("click", () => location.reload());
  $("#update-dismiss").addEventListener("click", () => { updateDismissed = true; $("#update-notice").hidden = true; });
  document.addEventListener("visibilitychange", () => void checkServerVersion());
  setInterval(() => void checkServerVersion(), VERSION_CHECK_INTERVAL_MS);
}

async function checkProviderIcons(): Promise<void> {
  new Set(Array.from(document.querySelectorAll<HTMLElement>("[data-logo]"), (logo) => logo.dataset.logo!)).forEach(loadMakerLogo);
  try {
    const response = await fetch("/api/v1/icons/refresh", { method: "POST" });
    if (!response.ok) return;
    const data = await response.json();
    const next: Record<string, string> = {};
    for (const icon of Object.values(sourceIcons)) {
      if (typeof data.icons?.[icon] === "string" && /^[a-f0-9]{64}$/.test(data.icons[icon])) next[icon] = data.icons[icon];
    }
    for (const [icon, revision] of Object.entries(data.icons || {})) if (/^selfhst-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(icon) && typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision)) next[icon] = revision;
    iconRevisions = { ...iconRevisions, ...next };
    document.querySelectorAll<HTMLImageElement>("img[data-icon]").forEach((image) => {
      const icon = image.dataset.icon!;
      if (!Object.hasOwn(iconRevisions, icon)) return;
      const url = sourceIconUrl(icon);
      if (image.getAttribute("src") !== url || !icon.startsWith("selfhst-") && image.closest(".source-icon")?.classList.contains("icon-failed")) {
        image.closest(".source-icon")?.classList.remove("icon-failed");
        image.src = url;
      }
    });
  } catch { /* Offline: the service worker and bundled icons remain usable. */ }
}

// Image errors do not bubble. Capture handles both placeholder and dynamically rendered icons.
document.addEventListener("error", (event) => {
  if (event.target instanceof HTMLImageElement && event.target.matches("img[data-icon]")) markFailedIcon(event.target);
}, true);
document.querySelectorAll<HTMLImageElement>("img[data-icon]").forEach((image) => { if (image.complete && !image.naturalWidth) markFailedIcon(image); });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { void checkProviderIcons(); resyncServerClock(); } });
void checkProviderIcons();
bindRefreshTooltip("refresh-button", "refresh-freshness");
bindRefreshTooltip("usage-refresh-button", "usage-refresh-freshness");
bindQuotaTooltipDismissal();
bindUpdateNotice();
updateRangeControls();
updateChartGroupControls();
updateRepresentationControls(); renderClock(); setInterval(renderClock, 30_000); setInterval(() => { if (state.dashboard) renderQuotas(state.dashboard); }, 60_000);
const firstDashboardLoad = loadDashboard().catch((error) => { const message = error instanceof Error ? error.message : "Dashboard request failed"; $("#status-copy").textContent = message; showToast(message); })
  .finally(() => { firstDashboardLoadPending = false; });
// Settings shows machines, dates, colors and the provider order from the first load, so an address that names a section
// waits for it, but not forever.
bindSettingsDialog(Promise.race([firstDashboardLoad, new Promise((resolve) => setTimeout(resolve, USAGE_REQUEST_TIMEOUT_MS))]));
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

function repositionActiveChartTooltip(): void {
  updateAverageLineTooltip($("#usage-chart"));
  if (activeChartTooltip) positionChartTooltip(activeChartTooltip.anchor, activeChartTooltip.tooltip);
  if (activeQuotaTooltip) positionQuotaTooltip(activeQuotaTooltip.anchor, activeQuotaTooltip.tooltip);
  if (activeHostStatusPopover) positionHostStatusPopover(activeHostStatusPopover.anchor, activeHostStatusPopover.popover);
}

window.addEventListener("resize", repositionActiveChartTooltip);
window.addEventListener("scroll", repositionActiveChartTooltip, { passive: true });
// On narrow screens the chart scrolls sideways in its own box, and that scroll does not reach the window.
$(".chart-scroll").addEventListener("scroll", repositionActiveChartTooltip, { passive: true });
window.addEventListener("beforeunload", stopHotUsagePolling);
