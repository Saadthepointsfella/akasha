export function renderLoadKey(rootId, packHash) {
  return `${String(rootId)}:${String(packHash || "DISCOVER")}`;
}

export function createSingleFlightLoader(load) {
  const inFlight = new Map();
  let completed = null;
  const counters = { requests: 0, builds: 0, joined: 0, completedNoops: 0 };

  async function run(key, ...args) {
    counters.requests += 1;
    if (completed?.key === key) {
      counters.completedNoops += 1;
      return completed.value;
    }
    const pending = inFlight.get(key);
    if (pending) {
      counters.joined += 1;
      return pending;
    }
    counters.builds += 1;
    const promise = Promise.resolve().then(() => load(...args)).then((value) => {
      completed = { key, value };
      return value;
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
  }

  return {
    run,
    snapshot: () => ({ ...counters, inFlight: inFlight.size, completedKey: completed?.key ?? null }),
  };
}
