/** Share one Realtime channel per key. Keep callbacks local to each subscriber.
 * No row data or authorization decisions cross the subscription boundary. */
export function shareInvalidations(connect: (key: string, invalidate: () => void) => () => void) {
  const streams = new Map<string, { listeners: Set<() => void>; stop: () => void }>();
  return (key: string, callback: () => void) => {
    let entry = streams.get(key);
    if (!entry) {
      const listeners = new Set<() => void>();
      const stop = connect(key, () => {
        for (const listener of listeners) listener();
      });
      entry = { listeners, stop };
      streams.set(key, entry);
    }
    const listener = () => callback();
    entry.listeners.add(listener);
    return () => {
      if (!entry.listeners.delete(listener) || entry.listeners.size) return;
      streams.delete(key);
      entry.stop();
    };
  };
}
