import type { IngestOptions, IngestResult, RawUsageContainer } from "./usage-store.js";

export type RemoteUsagePersistenceOptions<T extends RawUsageContainer> = {
  ingest: (message: T, options: IngestOptions) => Promise<IngestResult>;
  onStored?: (message: T, result: IngestResult) => void;
  onFailed?: (message: T, error: unknown) => void;
};

export type RemoteStoreOutcome = "stored" | NonNullable<IngestResult["skipped"]> | "skipped";

export type RemoteUsagePersistence<T extends RawUsageContainer> = {
  /**
   * Store one message after every earlier message for the same host. Rejects when the ingest fails. The options go to
   * the ingest; a message the ingest does not write resolves with the reason the ingest gave (see IngestResult), or
   * "skipped" when it gave none.
   */
  store: (message: T, options?: IngestOptions) => Promise<RemoteStoreOutcome>;
  /** The host's persistence error, if any of its dates failed since its last recorded hot run. */
  error: (hostId: string) => string | null;
};

/**
 * Stores remote usage messages one host at a time, in arrival order, so a run's dates land in the order the publisher
 * sent them. Errors are kept per date: a date that keeps failing would hold the host's hot run back, so another date's
 * success must not hide it. A date's own success (also a cold run that changed nothing), or a recorded hot run, clears it.
 */
export function createRemoteUsagePersistence<T extends RawUsageContainer>(options: RemoteUsagePersistenceOptions<T>): RemoteUsagePersistence<T> {
  const chains = new Map<string, Promise<unknown>>();
  const errors = new Map<string, Map<string, string>>();
  const clearDate = (hostId: string, date: string) => {
    errors.get(hostId)?.delete(date);
    if (errors.get(hostId)?.size === 0) errors.delete(hostId);
  };
  return {
    store(message, storeOptions = {}) {
      const hostId = message.hostId;
      const previous = chains.get(hostId) || Promise.resolve();
      const next = previous.catch(() => undefined).then(() => options.ingest(message, storeOptions)).then((result): RemoteStoreOutcome => {
        // A cold run that would change nothing has the date as it should be, so a retry that gets this far clears the
        // date's error. It is still not "stored": nothing changed.
        if (!result.written && result.skipped === "unchanged") clearDate(hostId, message.date);
        // Not written, for whatever reason: not "stored", so the date's error is kept.
        if (!result.written) return result.skipped ?? "skipped";
        if (result.hotRunRecorded) errors.delete(hostId);
        else clearDate(hostId, message.date);
        options.onStored?.(message, result);
        return "stored";
      }, (error) => {
        const dates = errors.get(hostId) ?? new Map<string, string>();
        dates.set(message.date, error instanceof Error ? error.message : String(error));
        errors.set(hostId, dates);
        options.onFailed?.(message, error);
        throw error;
      });
      chains.set(hostId, next);
      const forget = () => { if (chains.get(hostId) === (next as Promise<unknown>)) chains.delete(hostId); };
      void next.then(forget, forget);
      return next;
    },
    error(hostId) {
      const dates = errors.get(hostId);
      if (!dates) return null;
      const newest = [...dates.keys()].sort().at(-1)!;
      return dates.get(newest)!;
    },
  };
}
