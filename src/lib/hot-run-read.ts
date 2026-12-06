/**
 * Reading a host's recorded hot run together with its pricing warning. A hot run is recorded first and its warning is
 * written after it, both under one lock: the host lock for a remote host, the local hot lock for the dashboard's own
 * runs. Reading both under the same lock means a reader sees either the old run with the old warning or the new run
 * with the new warning, never the new run without its warning.
 */

export type SerialLock = <T>(work: () => Promise<T>) => Promise<T>;

/** A lock that runs its work one call at a time, in call order. A failed call does not block the next one. */
export function createSerialLock(): SerialLock {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.catch(() => undefined);
    return next;
  };
}

export type HotRunReadDependencies<Run> = {
  localHostId: string;
  readHotRun: (hostId: string) => Promise<Run>;
  /** The lock the local hot run's dates and warning are committed under. */
  localLock: SerialLock;
  localWarning: () => string | null;
  remote: {
    has: (hostId: string) => boolean;
    /** The host lock its hot runs are committed under. */
    withHost: <T>(hostId: string, work: () => Promise<T>) => Promise<T>;
    warning: (hostId: string) => string | null;
  };
};

/** Read a host's recorded hot run and its pricing warning under the lock they are committed under. */
export function readHotRunWithWarning<Run>(hostId: string, dependencies: HotRunReadDependencies<Run>): Promise<{ hotRun: Run; warning: string | null }> {
  const local = hostId === dependencies.localHostId;
  const read = async () => {
    const hotRun = await dependencies.readHotRun(hostId);
    return { hotRun, warning: local ? dependencies.localWarning() : dependencies.remote.warning(hostId) };
  };
  if (local) return dependencies.localLock(read);
  // A host with no record has no hot run committed under a lock, so there is nothing to wait for.
  return dependencies.remote.has(hostId) ? dependencies.remote.withHost(hostId, read) : read();
}
