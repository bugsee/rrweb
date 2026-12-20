import {
  untaintedSetTimeout,
  untaintedClearTimeout,
  untaintedRequestAnimationFrame,
  untaintedMessageTask,
  untaintedThen,
} from '@rrweb/utils';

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
    // P22: the native `then` (zone.js patches it and would run each slice in the zone that started the chain)
    untaintedThen(scheduler.yield(), fn, () => yieldByMessage(fn));
    return;
  }
  yieldByMessage(fn);
}

/**
 * P15: run `fn` in a task after the next frame was rendered (the browser did the layout the page owed it), or after
 * 100 ms when no frame comes; a hidden page renders no frames, so it only yields.
 */
export function afterFrame(fn: () => void) {
  if (
    typeof globalThis.requestAnimationFrame !== 'function' ||
    (typeof document !== 'undefined' && document.hidden)
  )
    return yieldToPage(fn);
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    untaintedClearTimeout(timer);
    yieldToPage(fn);
  };
  const timer = untaintedSetTimeout(go, 100);
  untaintedRequestAnimationFrame(go);
}

function yieldByMessage(fn: () => void) {
  // P22: untainted (Zone.js would run change detection after every slice)
  try {
    if (untaintedMessageTask(fn)) return;
  } catch {
    // no usable MessageChannel: a timer
  }
  untaintedSetTimeout(fn, 0);
}
