/**
 * @vitest-environment jsdom
 */
// Bugsee P9 (bugsee-javascript#481): mutation storms. A batch that adds about as many nodes as the page holds is replaced
// by a checkout; while nodes are added faster than a rate, mutations are emitted once per window. Neither may change
// what a replay shows, nor what masking hides. The oracle rebuilds the recorded events (full snapshot + removes, adds,
// texts, attributes) into a fresh document and compares it with a rebuild of an independent snapshot of the live page.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';
import { expected as expectedFor, replay } from './replay-oracle';
import { record } from '../../src';
import type { MutationStormOptions } from '../../src/types';

const SECRET = 'TOPSECRET';
const MASKED = '*'.repeat(SECRET.length);
const MASK = { maskTextClass: 'mk' };

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const expected = () => expectedFor(MASK);

function row(i: number, secret: boolean): HTMLElement {
  const r = document.createElement('div');
  r.className = secret ? 'row mk' : 'row';
  r.innerHTML = `<span>cell ${i}</span><b>${
    secret ? SECRET : `v${i}`
  }</b><i><u>${i}</u></i>`;
  return r;
}

const rows = (from: number, k: number) => {
  const f = document.createDocumentFragment();
  for (let i = 0; i < k; i++)
    f.appendChild(row(from + i, (from + i) % 3 === 0));
  return f;
};

interface Recording {
  events: eventWithTime[];
  checkouts: number;
  stop: () => void;
}

function start(mutationStorm?: MutationStormOptions): Recording {
  const rec: Recording = { events: [], checkouts: 0, stop: () => undefined };
  rec.stop =
    record({
      emit: (e, isCheckout) => {
        rec.events.push(e);
        if (isCheckout && e.type === EventType.FullSnapshot) rec.checkouts++;
      },
      ...MASK,
      ...(mutationStorm ? { mutationStorm } : {}),
    }) ?? rec.stop;
  return rec;
}

const mutations = (events: eventWithTime[]) =>
  events.filter(
    (e) =>
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.Mutation,
  );

function expectMaskedOnly(events: eventWithTime[]) {
  const text = JSON.stringify(events);
  expect(text).toContain(MASKED);
  expect(text).not.toContain(SECRET);
}

let app: HTMLElement;
let current: Recording | undefined;

function page(initialRows: number) {
  document.body.innerHTML =
    '<header><h1>title</h1></header><main id="app"></main>';
  app = document.getElementById('app')!;
  app.appendChild(rows(0, initialRows));
}

afterEach(() => {
  vi.useRealTimers();
  current?.stop();
  current = undefined;
  document.body.innerHTML = '';
});

describe('storm snapshot', () => {
  it('is off by default: a page-sized batch is a mutation', async () => {
    page(5);
    current = start();
    app.replaceChildren(rows(100, 60));
    await wait();
    expect(current.checkouts).toBe(0);
    expect(mutations(current.events)).toHaveLength(1);
    expect(replay(current.events)).toBe(expected());
    expectMaskedOnly(current.events);
  });

  it('replaces a page-sized batch by one checkout, masked as any snapshot', async () => {
    page(5);
    current = start({ snapshot: { minNodes: 50 }, coalesce: false });
    const before = current.events.length;
    app.replaceChildren(rows(100, 60));
    await wait();
    expect(current.checkouts).toBe(1);
    const after = current.events.slice(before);
    // the batch itself is not emitted: only Meta + FullSnapshot
    expect(mutations(after)).toHaveLength(0);
    expect(after.map((e) => e.type)).toEqual([
      EventType.Meta,
      EventType.FullSnapshot,
    ]);
    expect(replay(current.events)).toBe(expected());
    expectMaskedOnly(after);
  });

  it('keeps a batch that is small next to the page a mutation', async () => {
    page(200);
    current = start({ snapshot: { minNodes: 50 }, coalesce: false });
    app.appendChild(rows(1000, 20)); // ~180 nodes on a ~1800-node page
    await wait();
    expect(current.checkouts).toBe(0);
    expect(replay(current.events)).toBe(expected());
  });

  it('keeps a batch under minNodes a mutation', async () => {
    page(1);
    current = start({ snapshot: { minNodes: 5000 }, coalesce: false });
    app.replaceChildren(rows(100, 60));
    await wait();
    expect(current.checkouts).toBe(0);
  });

  it('takes at most one storm checkout per minIntervalMs', async () => {
    page(5);
    current = start({
      snapshot: { minNodes: 50, minIntervalMs: 60_000 },
      coalesce: false,
    });
    app.replaceChildren(rows(100, 60));
    await wait();
    app.replaceChildren(rows(200, 60));
    await wait();
    expect(current.checkouts).toBe(1);
    expect(replay(current.events)).toBe(expected());
    expectMaskedOnly(current.events);
  });

  it('holds a stormed batch while frozen and replaces it by a checkout when unfrozen', async () => {
    page(5);
    current = start({ snapshot: { minNodes: 50 }, coalesce: false });
    record.freezePage();
    const before = current.events.length;
    app.replaceChildren(rows(100, 60)); // stormed, held: the buffer is frozen
    await wait();
    expect(current.events.length).toBe(before);
    record.addCustomEvent('unfreeze', {}); // a user event unfreezes the buffers
    await wait();
    expect(current.checkouts).toBe(1);
    expect(mutations(current.events.slice(before))).toHaveLength(0);
    app.appendChild(rows(500, 2)); // recorded normally afterwards
    await wait();
    expect(replay(current.events)).toBe(expected());
    expectMaskedOnly(current.events);
  });
});

describe('coalescing', () => {
  it('emits the first callback of a burst at once, the rest once per window', async () => {
    // fake time: the window cannot run out during the test's own waits (a loaded machine made it flaky)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    page(5);
    current = start({
      snapshot: false,
      coalesce: { nodesPerSecond: 1, windowMs: 40 },
    });
    const before = mutations(current.events).length;
    app.appendChild(rows(100, 1));
    await tick();
    expect(mutations(current.events).length).toBe(before + 1); // exact timing for the first
    for (let i = 0; i < 10; i++) {
      app.appendChild(rows(200 + i, 1));
      await tick();
    }
    expect(mutations(current.events).length).toBe(before + 1); // held back
    await tick(80);
    expect(mutations(current.events).length).toBe(before + 2); // one batch for the window
    expect(replay(current.events)).toBe(expected());
    expectMaskedOnly(current.events);
  });

  it('re-masks a held batch as the page is when the window ends: a mask added meanwhile applies', async () => {
    page(5);
    current = start({
      snapshot: false,
      coalesce: { nodesPerSecond: 1, windowMs: 40 },
    });
    app.appendChild(rows(100, 1)); // the first callback of the burst: emitted at once
    await wait();
    const target = app.querySelector('.row:not(.mk) b') as HTMLElement;
    const held = current.events.length;
    target.firstChild!.textContent = SECRET; // captured in the clear: the row is not masked yet
    await wait();
    expect(current.events.length).toBe(held); // held back by coalescing
    target.parentElement!.classList.add('mk'); // masked before the window ends
    await wait(80);
    expect(current.events.length).toBe(held + 1);
    expect(JSON.stringify(current.events)).not.toContain(SECRET);
    // the held text change went out masked (text recorded in the clear before the mark stays so, as unsliced: rrweb
    // does not re-send unchanged text when a mask is added, so no replay comparison here)
    const texts = mutations(current.events)
      .slice(-1)
      .flatMap((e) => (e.data as { texts: Array<{ value: string }> }).texts);
    expect(texts.map((t) => t.value)).toEqual([MASKED]);
  });

  it('flushes a held batch on stop, and emits nothing after', async () => {
    page(5);
    current = start({
      snapshot: false,
      coalesce: { nodesPerSecond: 1, windowMs: 1000 },
    });
    app.appendChild(rows(100, 1));
    await wait();
    app.appendChild(rows(200, 3));
    await wait();
    const held = current.events.length;
    current.stop();
    expect(current.events.length).toBe(held + 1);
    expect(replay(current.events)).toBe(expected());
    await wait(30);
    expect(current.events.length).toBe(held + 1);
    current = undefined;
  });
});

describe('random churn: the replay equals the page, nothing secret leaks', () => {
  const configs: Array<[string, MutationStormOptions | undefined]> = [
    ['off', undefined],
    [
      'storm',
      { snapshot: { minNodes: 30, minIntervalMs: 0 }, coalesce: false },
    ],
    [
      'coalesce',
      { snapshot: false, coalesce: { nodesPerSecond: 1, windowMs: 15 } },
    ],
    [
      'both',
      {
        snapshot: { minNodes: 30, minIntervalMs: 0 },
        coalesce: { nodesPerSecond: 1, windowMs: 15 },
      },
    ],
  ];
  for (const [name, options] of configs) {
    it(name, async () => {
      let storms = 0;
      for (let seed = 1; seed <= 12; seed++) {
        const rand = mulberry32(seed * 7919);
        page(4);
        const rec = start(options);
        current = rec;
        let next = 1000;
        const pick = () =>
          app.children[Math.floor(rand() * app.children.length)] as
            | HTMLElement
            | undefined;
        for (let step = 0; step < 25; step++) {
          const op = rand();
          if (op < 0.15)
            app.replaceChildren(rows((next += 50), 3 + Math.floor(rand() * 8)));
          else if (op < 0.4)
            app.insertBefore(
              rows((next += 50), 1 + Math.floor(rand() * 4)),
              pick() ?? null,
            );
          else if (op < 0.55) pick()?.remove();
          else if (op < 0.65) {
            const a = pick();
            const b = pick();
            if (a && b && a !== b) app.insertBefore(a, b); // a move
          } else if (op < 0.8) {
            const r = pick();
            const span = r?.querySelector('span');
            if (span) span.textContent = `edit ${next++}`;
            const b = r?.querySelector('b');
            if (b && r!.classList.contains('mk'))
              b.textContent = `${SECRET} ${next++}`;
          } else {
            pick()?.setAttribute('data-x', String(next++));
          }
          if (rand() < 0.6) await wait(); // sometimes several changes share a callback
        }
        await wait(40); // past any coalescing window
        storms += rec.checkouts;
        expect(replay(rec.events)).toBe(expected());
        expect(JSON.stringify(rec.events)).not.toContain(SECRET);
        rec.stop();
        current = undefined;
      }
      if (name === 'storm' || name === 'both')
        expect(storms).toBeGreaterThan(0); // not vacuous
    });
  }
});
