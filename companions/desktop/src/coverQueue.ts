// Scrolling can unmount cards faster than native artwork requests complete.
// Drop work for cards that left the grid before allocating a native worker.
const pending = new Set<() => Promise<void>>();
const refresh = new Set<() => Promise<void>>();
let running = 0;

function dispatch() {
  while (running < 4 && (pending.size || refresh.size)) {
    const queue = pending.size ? pending : refresh;
    const next = queue.values().next().value!;
    queue.delete(next);
    running++;
    void next().finally(() => {
      running--;
      dispatch();
    });
  }
}

export function scheduleCover(load: () => Promise<void>, background = false) {
  const queue = background ? refresh : pending;
  queue.add(load);
  queueMicrotask(dispatch);
  return () => { queue.delete(load); };
}
