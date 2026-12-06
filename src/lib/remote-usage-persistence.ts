import type { IngestResult, RawUsageContainer } from "./usage-store.js";

export type RemoteUsagePersistenceOptions<T extends RawUsageContainer> = {
  ingest: (message: T) => Promise<IngestResult>;
  onStored?: (message: T, result: IngestResult) => void;
  onFailed?: (message: T, error: unknown) => void;
};

export type RemoteUsagePersistence<T extends RawUsageContainer> = {
  /**
   * Store one message after every earlier message for the same host. Rejects when the ingest fails. `skip`, when given,
   * runs in the same place first: true leaves the message unstored ("skipped"), and an error from it is handled like an
   * ingest failure, so it is logged and shown as the host's error. "recorded" is "stored" where this message also
   * completed the host's newest hot run, so the usage store now holds it as the host's hot run.
   */
  store: (message: T, options?: { skip?: () => Promise<boolean> }) => Promise<"stored" | "recorded" | "skipped">;
  /** The host's persistence error, if any of its dates failed since its last recorded hot run. */
  error: (hostId: string) => string | null;
};

/**
 * Stores remote usage messages one host at a time, in arrival order, so a run's dates land in the order the publisher
 * sent them. Errors are kept per date: a date that keeps failing would hold the host's hot run back, so another date's
 * success must not hide it. A date's own success, or a recorded hot run, clears it.
 */
export function createRemoteUsagePersistence<T extends RawUsageContainer>(options: RemoteUsagePersistenceOptions<T>): RemoteUsagePersistence<T> {
  const chains = new Map<string, Promise<unknown>>();
  const errors = new Map<string, Map<string, string>>();
  return {
    store(message, storeOptions = {}) {
      const hostId = message.hostId;
      const previous = chains.get(hostId) || Promise.resolve();
      const next = previous.catch(() => undefined).then(async () => {
        if (await storeOptions.skip?.()) return null;
        return options.ingest(message);
      }).then((result): "stored" | "recorded" | "skipped" => {
        if (!result) return "skipped";
        if (result.hotRunRecorded) errors.delete(hostId);
        else errors.get(hostId)?.delete(message.date);
        if (errors.get(hostId)?.size === 0) errors.delete(hostId);
        options.onStored?.(message, result);
        return result.hotRunRecorded ? "recorded" : "stored";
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
