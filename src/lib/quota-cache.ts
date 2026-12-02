import type { ProviderId, ProviderResult } from "./core.js";

export type QuotaAttempt = { configured: boolean; identity?: string; fetch: () => Promise<ProviderResult> };
type Entry = { cachedAt: number; value: ProviderResult };
// afterRead: the in-flight request had already read its own credentials when settings made this observation.
type Observation = { identity: string; failure?: ProviderResult; afterRead: boolean };
type Verdict = { identity: string; failure?: ProviderResult; conflict?: boolean };
type State = { generation: number; identity?: string; cached?: Entry; success?: ProviderResult; cooldownUntil?: number; backoff: number;
  observations?: Observation[]; verdict?: Verdict; read?: boolean };

export function createQuotaCache(options: {
  prepare: (id: ProviderId) => Promise<QuotaAttempt>;
  // Reads the current credentials without side effects such as a renewal: their identity, and whether they failed
  // locally (when known). Defaults to prepare().
  identify?: (id: ProviderId) => Promise<string | undefined | { identity?: string; failed: boolean }>;
  now?: () => number;
  ttl?: (id: ProviderId) => number;
  onChange?: () => void;
}) {
  const now = options.now ?? Date.now;
  const states = new Map<ProviderId, State>();
  const inFlight = new Map<ProviderId, Promise<ProviderResult>>();
  const cachedCopies = new WeakMap<ProviderResult, ProviderResult>();
  // Grants can expire while a cached or stale result is being served.
  function liveCredits(credits: ProviderResult["resetCredits"]): ProviderResult["resetCredits"] {
    return credits?.filter((credit) => !credit.expiresAt || !(Date.parse(credit.expiresAt) <= now()));
  }
  function cachedCopy(value: ProviderResult): ProviderResult {
    const copy = { ...value, cached: true, ...(value.resetCredits ? { resetCredits: liveCredits(value.resetCredits) } : {}) };
    cachedCopies.set(copy, value);
    return copy;
  }
  function isCurrent(id: ProviderId, value: ProviderResult): boolean {
    return states.get(id)?.cached?.value === (cachedCopies.get(value) ?? value);
  }
  const stateFor = (id: ProviderId): State => {
    let state = states.get(id);
    if (!state) { state = { generation: 0, backoff: 0 }; states.set(id, state); }
    return state;
  };
  const safeError = (configured: boolean): ProviderResult => ({ configured, status: "error", errorKind: "internal",
    error: "Quota request failed unexpectedly", windows: [], fetchedAt: new Date(now()).toISOString() });
  const ttlFor = (id: ProviderId) => options.ttl?.(id) ?? (id === "claude" ? 300_000 : 120_000);
  function expiresAt(id: ProviderId): number {
    const state = stateFor(id);
    return state.cooldownUntil ?? (state.cached ? state.cached.cachedAt + ttlFor(id) : now());
  }

  function invalidate(id: ProviderId) {
    const state = stateFor(id);
    state.generation++;
    state.observations = undefined;
    state.verdict = undefined;
    state.read = false;
    clearSnapshot(state);
    inFlight.delete(id);
    options.onChange?.();
  }

  function clearSnapshot(state: State) {
    state.success = undefined;
    // Do not erase a server cooldown when toggling a provider or changing accounts.
    if (state.cached && state.cooldownUntil && state.cooldownUntil > now()) {
      state.cached = { cachedAt: now(), value: { ...state.cached.value, windows: [], creditBalance: undefined,
        planType: undefined, subscriptionActiveUntil: undefined, resetCredits: undefined, stale: false,
        status: "error", errorKind: state.cached.value.errorKind ?? "response",
        error: state.cached.value.error ?? "Quota measurements cleared; refresh is paused until the current cooldown expires" } };
    } else state.cached = undefined;
  }

  // Credential checks in settings must not leave old-account snapshots available.
  // This observes identity without making an upstream request or bypassing cooldowns.
  // While a request is in flight, preparing can take a while (a credential renewal), so the request is not failed:
  // a differing observation clears the snapshot now, and the request settles the rest when it finishes.
  function observe(id: ProviderId, identity: string, failure?: ProviderResult) {
    const state = stateFor(id);
    if (inFlight.has(id)) {
      if (state.identity !== identity || failure) {
        clearSnapshot(state);
        options.onChange?.();
      }
      (state.observations ??= []).push({ identity, failure, afterRead: Boolean(state.read) });
      return;
    }
    applyObservation(id, identity, failure);
  }

  function applyObservation(id: ProviderId, identity: string, failure?: ProviderResult) {
    const state = stateFor(id);
    if (state.identity !== identity || failure) {
      invalidate(id);
      state.identity = identity;
      if (failure) {
        state.cached = { cachedAt: now(), value: { ...failure,
          ...(state.cooldownUntil !== undefined && state.cooldownUntil > now() ? { cooldownUntil: state.cooldownUntil } : {}) } };
      }
    }
  }

  function get(id: ProviderId, force = false): Promise<ProviderResult> {
    const state = stateFor(id);
    if (state.cooldownUntil && state.cooldownUntil > now() && state.cached) return Promise.resolve(cachedCopy(state.cached.value));
    const pending = inFlight.get(id);
    if (pending) return pending;
    const ttl = ttlFor(id);
    if (!force && state.cached && now() - state.cached.cachedAt < ttl &&
      !(state.cooldownUntil !== undefined && state.cooldownUntil <= now())) return Promise.resolve(cachedCopy(state.cached.value));

    const generation = state.generation;
    let configured = false;
    let attemptIdentity: string | undefined;
    let promise: Promise<ProviderResult>;
    promise = Promise.resolve().then(async () => {
      const attempt = await options.prepare(id);
      configured = attempt.configured;
      attemptIdentity = attempt.identity;
      if (state.generation !== generation) return safeError(configured);
      state.read = true;
      if (state.identity !== attempt.identity) {
        state.identity = attempt.identity;
        state.cached = undefined;
        state.success = undefined;
        options.onChange?.();
      }
      const value = await attempt.fetch();
      // Invalidation can happen while a request is awaiting the upstream response.
      if (state.generation !== generation) return safeError(configured);
      // Settings observed credentials during this request. Observations can arrive in any order relative to this
      // request's read (an expired token before a renewal, a new account after this request read the old one, delayed
      // reads of the old file from other tabs), so a fresh read decides. The result is dropped when that read differs
      // from this request's credentials, or when anything observed after this request read its credentials differs
      // from it: when reads disagree, neither is trusted. Observations from before this request's read are superseded
      // by it once the fresh read confirms it. An observed failure is kept only when it is the latest observation of the confirmed identity.
      if (state.observations?.length) {
        const fresh = options.identify ? await options.identify(id) : (await options.prepare(id)).identity;
        const freshIdentity = typeof fresh === "object" ? fresh.identity : fresh;
        // Healthy fresh credentials outrank a failure observed earlier for the same identity (a login repaired in place).
        const freshFailed = typeof fresh === "object" ? fresh.failed : true;
        if (state.generation !== generation) return safeError(configured);
        const seen = state.observations ?? [];
        state.observations = undefined;
        const conflict = freshIdentity !== attempt.identity || seen.some((observation) => observation.afterRead && observation.identity !== freshIdentity);
        // The latest observation for the confirmed identity decides, so a repaired login outranks an earlier failure.
        const failure = freshFailed ? [...seen].reverse().find((observation) => observation.identity === freshIdentity)?.failure : undefined;
        if (conflict) state.verdict = { identity: freshIdentity ?? attempt.identity ?? seen[seen.length - 1].identity, conflict: true };
        else if (failure && freshIdentity !== undefined) state.verdict = { identity: freshIdentity, failure };
      }
      return value;
    }).catch(() => safeError(configured)).then((result) => {
      if (state.generation !== generation) return safeError(configured);
      let value = result;
      let cooldownUntil = value.cooldownUntil;
      if (value.errorKind === "rate_limit" && !(cooldownUntil !== undefined && cooldownUntil > now())) {
        cooldownUntil = now() + Math.min(300_000 * 2 ** state.backoff, 3_600_000);
        state.backoff = Math.min(state.backoff + 1, 4);
      }
      if (value.status === "ok") state.backoff = 0;
      state.cooldownUntil = cooldownUntil !== undefined && cooldownUntil > now() ? cooldownUntil : undefined;
      value = { ...value, ...(state.cooldownUntil !== undefined ? { cooldownUntil: state.cooldownUntil } : {}) };
      if (value.status === "ok") state.success = value;
      else if (["network", "server", "rate_limit"].includes(value.errorKind ?? "") && state.success) {
        // Copy only measurement fields. Never copy old status, errors, or credentials.
        const success = state.success;
        value = { ...value, windows: success.windows, fetchedAt: success.fetchedAt, creditBalance: success.creditBalance,
          planType: success.planType, subscriptionActiveUntil: success.subscriptionActiveUntil, resetCredits: liveCredits(success.resetCredits), stale: true };
      } else state.success = undefined;
      state.cached = { cachedAt: now(), value };
      options.onChange?.();
      return settleObservation(value);
    }).catch(() => {
      const value = safeError(configured);
      if (state.generation === generation) {
        state.success = undefined;
        state.cached = { cachedAt: now(), value };
        return settleObservation(value);
      }
      return value;
    }).finally(() => {
      if (inFlight.get(id) === promise) {
        inFlight.delete(id);
        state.read = false;
      }
    });
    // A remaining settings observation keeps the result only when it matches this request's credentials and carries no
    // failure; otherwise it applies now, so an old account's result is never served or cached.
    function settleObservation(value: ProviderResult): ProviderResult {
      let verdict = state.verdict;
      state.verdict = undefined;
      // Observations that arrived after the decision (or on a path that skipped it) still cannot keep another identity.
      const late = state.observations ?? [];
      state.observations = undefined;
      const differing = late.find((observation) => observation.identity !== attemptIdentity);
      if (differing) verdict = { identity: differing.identity, conflict: true };
      else if (!verdict && late.length && late[late.length - 1].failure) verdict = late[late.length - 1];
      if (!verdict) return value;
      if (verdict.conflict) {
        // The reads disagree, so neither is trusted: drop this result and let the next request read again.
        invalidate(id);
        state.identity = verdict.identity;
      } else applyObservation(id, verdict.identity, verdict.failure);
      return state.cached?.value ?? safeError(configured);
    }
    inFlight.set(id, promise);
    return promise;
  }
  return { get, invalidate, expiresAt, observe, isCurrent };
}
