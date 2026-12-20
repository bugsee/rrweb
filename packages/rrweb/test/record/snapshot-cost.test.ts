/**
 * @vitest-environment jsdom
 */
// Bugsee P26: `record.lastSnapshotCost()`, the main-thread time of the last full snapshot (the SDK's adaptive checkout
// cadence reads it in `emit`, when the FullSnapshot arrives). A fake clock makes the values exact: each masked text
// costs `STEP` ms (a `maskTextFn` that advances the clock), and the test advances it by `GAP` between slices, which
// the cost must not include.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventType, type eventWithTime } from '@rrweb/types';
import { record } from '../../src';

const STEP = 5;
const GAP = 100_000;
const ROWS = 300;
const META = 7; // the sink's own time on a Meta
let now = 0;
let events: eventWithTime[] = [];
// what `record.lastSnapshotCost()` answered when each FullSnapshot reached the sink
let seen: Array<number | undefined> = [];
let stop: (() => void) | undefined;
let onMeta: (() => void) | undefined;

const g = globalThis as unknown as { scheduler?: unknown };
let resolvers: Array<() => void> = [];
const tick = async () => {
  now += GAP; // the page's own tasks between two slices
  resolvers.shift()?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const drain = async () => {
  for (let i = 0; i < 200 && resolvers.length; i++) await tick();
};

beforeEach(() => {
  now = 0;
  events = [];
  seen = [];
  onMeta = undefined;
  resolvers = [];
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  g.scheduler = {
    yield: () => new Promise<void>((resolve) => resolvers.push(resolve)),
  };
  document.body.innerHTML = Array.from(
    { length: ROWS },
    (_, i) => `<p class="mk">row ${i}</p>`,
  ).join('');
});
afterEach(() => {
  stop?.();
  stop = undefined;
  delete g.scheduler;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function start(options: Record<string, unknown> = {}) {
  stop = record({
    emit: (e) => {
      events.push(e);
      if (e.type === EventType.Meta) {
        now += META;
        onMeta?.();
      }
      if (e.type === EventType.FullSnapshot)
        seen.push(record.lastSnapshotCost());
    },
    maskTextClass: 'mk',
    maskTextFn: (t: string) => {
      now += STEP;
      return t.replace(/\S/g, '*');
    },
    ...options,
  });
}
const sliced = { sliceSnapshot: { budgetMs: 0, maxDurationMs: 10_000_000 } };

describe('record.lastSnapshotCost', () => {
  it('is undefined with no snapshot taken, and after the recording stopped', () => {
    expect(record.lastSnapshotCost()).toBeUndefined();
    start();
    expect(record.lastSnapshotCost()).toBeDefined();
    stop?.();
    stop = undefined;
    expect(record.lastSnapshotCost()).toBeUndefined();
  });

  it('is set when the opening FullSnapshot reaches emit (not sliced)', () => {
    start();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThanOrEqual(STEP);
    expect(seen[0]).toBeLessThan(GAP);
    expect(record.lastSnapshotCost()).toBe(seen[0]);
  });

  it('excludes the time yielded between slices (sliced)', async () => {
    start(sliced);
    await drain();
    expect(seen).toHaveLength(1);
    expect(now).toBeGreaterThan(GAP * 3); // there were several slices, each after a gap
    expect(seen[0]).toBeGreaterThanOrEqual(STEP);
    expect(seen[0]).toBeLessThan(GAP);
  });

  it.each([
    ['not sliced', {}],
    ['sliced', sliced],
  ])('a checkout asked for (%s) has its own cost', async (_n, opts) => {
    start(opts);
    await drain();
    seen = [];
    now += GAP;
    record.takeFullSnapshot(true);
    await drain();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThanOrEqual(STEP);
    expect(seen[0]).toBeLessThan(GAP);
    expect(record.lastSnapshotCost()).toBe(seen[0]);
  });

  it('measures what the pass did: a heavier snapshot costs more', async () => {
    start();
    const light = seen[0] as number;
    document.body.innerHTML = Array.from(
      { length: ROWS * 2 },
      () => '<p class="mk">secret</p>',
    ).join('');
    record.takeFullSnapshot(true);
    expect(seen[1]).toBe(light + ROWS * STEP);
  });

  it.each([
    ['not sliced', {}],
    ['sliced', sliced],
  ])('covers a storm checkout (%s)', async (_n, opts) => {
    start({
      ...opts,
      mutationStorm: { snapshot: { minNodes: 50 }, coalesce: false },
    });
    await drain();
    seen = [];
    const f = document.createDocumentFragment();
    for (let i = 0; i < 1500; i++) {
      const d = document.createElement('div');
      d.innerHTML = '<span>cell</span>';
      f.appendChild(d);
    }
    document.body.replaceChildren(f);
    await new Promise((r) => setTimeout(r, 10));
    await drain();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeLessThan(GAP);
    expect(seen[0]).toBeGreaterThanOrEqual(0);
    expect(record.lastSnapshotCost()).toBe(seen[0]);
  });

  it('covers checkoutEveryNms', async () => {
    start({ checkoutEveryNms: 10 });
    seen = [];
    await new Promise((r) => setTimeout(r, 30));
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeLessThan(GAP);
    expect(seen[0]).toBeGreaterThanOrEqual(STEP);
  });

  it('a retry after a failed pass reports its own cost, and a failed pass leaves none', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let fail = true;
    start({
      errorHandler: () => true,
      maskTextFn: (t: string) => {
        now += STEP;
        if (fail) {
          now += GAP; // the failed attempt is slow
          throw new Error('mask failed');
        }
        return t.replace(/\S/g, '*');
      },
    });
    expect(seen).toHaveLength(0);
    expect(record.lastSnapshotCost()).toBeUndefined();
    fail = false;
    await vi.advanceTimersByTimeAsync(1500);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeLessThan(GAP); // not the failed attempt's time
    expect(seen[0]).toBeGreaterThanOrEqual(STEP);
  });

  it.each([
    ['not sliced', {}],
    ['sliced', sliced],
  ])(
    'a failed checkout does not leave the previous value (%s)',
    async (_n, opts) => {
      let fail = false;
      start({
        ...opts,
        errorHandler: () => true,
        maskTextFn: (t: string) => {
          if (fail) throw new Error('mask failed');
          return t.replace(/\S/g, '*');
        },
      });
      await drain();
      expect(record.lastSnapshotCost()).toBeDefined();
      fail = true;
      record.takeFullSnapshot(true);
      await drain();
      expect(seen).toHaveLength(1);
      expect(record.lastSnapshotCost()).toBeUndefined();
    },
  );

  it('stopping mid-pass completes it with its cost, then clears it', async () => {
    start(sliced);
    await tick();
    expect(seen).toHaveLength(0);
    now += GAP;
    stop?.();
    stop = undefined;
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeLessThan(GAP);
    expect(record.lastSnapshotCost()).toBeUndefined();
  });

  it('a new recording does not report the previous one', async () => {
    start();
    stop?.();
    stop = undefined;
    start(sliced);
    expect(record.lastSnapshotCost()).toBeUndefined(); // its pass is still going
    await drain();
    expect(record.lastSnapshotCost()).toBeDefined();
  });
});

describe('what the value counts', () => {
  it.each([
    ['not sliced', {}],
    ['sliced', sliced],
  ])(
    'is every masked text and the Meta, nothing else (%s)',
    async (_n, opts) => {
      start(opts);
      await drain();
      expect(seen).toEqual([ROWS * STEP + META]);
    },
  );

  it('counts the revalidation of the finishing task (sliced)', async () => {
    start(sliced);
    await tick();
    await tick();
    // a masked text changed after its slice: the finishing task masks it again
    document.body.firstElementChild!.firstChild!.textContent = 'changed';
    await drain();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThan(ROWS * STEP + META);
    expect(seen[0]).toBeLessThan(ROWS * STEP + META + 10 * STEP);
  });

  it('counts the sink on the Meta of a sliced pass, which is after the last slice', async () => {
    start(sliced);
    await drain();
    expect(seen[0]).toBe(ROWS * STEP + META);
    seen = [];
    onMeta = () => (now += 1000);
    record.takeFullSnapshot(true);
    await drain();
    expect(seen).toEqual([ROWS * STEP + META + 1000]);
  });

  it('a sink that stops the recording on the Meta gets no value afterwards', async () => {
    for (const opts of [{}, sliced]) {
      seen = [];
      start(opts);
      await drain();
      onMeta = () => {
        stop?.();
        stop = undefined;
      };
      record.takeFullSnapshot(true);
      await drain();
      expect(record.lastSnapshotCost()).toBeUndefined();
      onMeta = undefined;
    }
  });

  it.each([
    ['not sliced', {}],
    ['sliced', sliced],
  ])(
    'a sink that throws on the FullSnapshot leaves none (%s)',
    async (_n, opts) => {
      let refuse = false;
      stop = record({
        emit: (e) => {
          if (refuse && e.type === EventType.FullSnapshot)
            throw new Error('no');
        },
        errorHandler: () => true,
        maskTextClass: 'mk',
        ...opts,
      });
      await drain();
      expect(record.lastSnapshotCost()).toBeDefined();
      refuse = true;
      record.takeFullSnapshot(true);
      await drain();
      expect(record.lastSnapshotCost()).toBeUndefined();
    },
  );
});
