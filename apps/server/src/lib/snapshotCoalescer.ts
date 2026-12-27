export interface SnapshotCoalescer {
  trigger(): Promise<void>;
}

export function createSnapshotCoalescer(
  run: () => Promise<void>,
  onError: (error: unknown) => void = () => {},
): SnapshotCoalescer {
  let running = false;
  let queued = false;
  let queuedResolvers: Array<() => void> = [];

  async function drain() {
    while (queued) {
      queued = false;
      const resolvers = queuedResolvers;
      queuedResolvers = [];
      try {
        await run();
      } catch (error) {
        try {
          onError(error);
        } catch {
          // Error reporting must not stop the snapshot loop.
        }
      }
      for (const resolve of resolvers) resolve();
    }
    running = false;
  }

  function trigger(): Promise<void> {
    const promise = new Promise<void>((resolve) => {
      queuedResolvers.push(resolve);
    });
    queued = true;
    if (!running) {
      running = true;
      void drain();
    }
    return promise;
  }

  return { trigger };
}
