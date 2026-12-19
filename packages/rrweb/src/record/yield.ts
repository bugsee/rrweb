/**
 * P11, P12: run `fn` in a new task, after the page had its turn: `scheduler.yield()` where available (it lets input in
 * first), else a MessageChannel message (not `setTimeout(0)`, which is clamped, nor `requestIdleCallback`, which may not
 * run for long on a busy page).
 */
export function yieldToPage(fn: () => void) {
  const scheduler = (
    globalThis as unknown as { scheduler?: { yield?: () => Promise<void> } }
  ).scheduler;
  if (scheduler && typeof scheduler.yield === 'function') {
    // `scheduler.yield()` inherits the abort signal of a `postTask` callback the pass started in: if it rejects,
    // continue by the next means (a failure of `fn` itself is not a rejection of the yield, and is not retried)
    scheduler.yield().then(fn, () => yieldByMessage(fn));
    return;
  }
  yieldByMessage(fn);
}

function yieldByMessage(fn: () => void) {
  if (typeof MessageChannel !== 'undefined') {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      fn();
    };
    channel.port2.postMessage(null);
    return;
  }
  setTimeout(fn, 0);
}
