/**
 * @vitest-environment jsdom
 */
// Bugsee P28: an element recorded as a blocked placeholder that stops being blocked is recorded again with its content
// (as a snapshot of the page would have it), whether the block was lifted after the snapshot or after a sliced emit
// walked the element (blocked) and before its part was serialized. Masking applies to what it then adds, and an element
// that is still blocked stays a placeholder. The replay oracle compares the recorded events with an independent
// snapshot of the live page.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';
import { record } from '../../src';
import { expected as expectedFor, replay } from './replay-oracle';

const OPTS = { blockClass: 'rr-block', maskTextClass: 'mk' };
const expected = () => expectedFor(OPTS);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const SECRET = 'TOPSECRETVALUE';

const g = globalThis as unknown as { scheduler?: unknown };
let resolvers: Array<() => void> = [];
beforeEach(() => {
  resolvers = [];
  g.scheduler = {
    yield: () => new Promise<void>((resolve) => resolvers.push(resolve)),
  };
});
afterEach(() => {
  delete g.scheduler;
});
async function drain() {
  for (let i = 0; i < 5000 && resolvers.length; i++) {
    resolvers.shift()?.();
    await flush();
  }
  await flush();
  for (let i = 0; i < 5000 && resolvers.length; i++) {
    resolvers.shift()?.();
    await flush();
  }
}

let events: eventWithTime[] = [];
let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  document.body.innerHTML = '';
});
function start(extra: Record<string, unknown> = {}) {
  events = [];
  stop = record({ emit: (e) => events.push(e), ...OPTS, ...extra });
}
const emitted = () => JSON.stringify(events);

describe('a blocked root that stops being blocked', () => {
  it('after the snapshot: gets its attributes and children, as a snapshot would', async () => {
    document.body.innerHTML = `<div id="u" class="rr-block" data-x="1"><span>shown</span><p class="mk">${SECRET}<b>deep</b></p></div><i id="after">after</i>`;
    start();
    expect(emitted()).not.toContain('shown');
    document.getElementById('u')!.className = '';
    await flush();
    expect(emitted()).toContain('shown');
    expect(replay(events)).toBe(expected());
    // masking applies to what the block lifted shows
    expect(emitted()).not.toContain(SECRET);
  });

  it('lifted and blocked again in one batch: still a placeholder', async () => {
    document.body.innerHTML = `<div id="u" class="rr-block"><span>${SECRET}</span></div>`;
    start();
    const u = document.getElementById('u')!;
    u.className = '';
    u.className = 'rr-block';
    await flush();
    expect(emitted()).not.toContain(SECRET);
    expect(replay(events)).toBe(expected());
  });

  it('through the unblock selector', async () => {
    document.body.innerHTML = `<div id="u" class="blk"><span>shown</span></div>`;
    start({ blockSelector: '.blk', unblockSelector: '.ub' });
    const options = { blockSelector: '.blk', unblockSelector: '.ub' };
    document.getElementById('u')!.classList.add('ub');
    await flush();
    expect(emitted()).toContain('shown');
    expect(replay(events)).toBe(expectedFor(options));
  });

  it('with a block that stays: an inner placeholder keeps its secret out', async () => {
    document.body.innerHTML = `<div id="u" class="rr-block"><section class="rr-block" id="in">${SECRET}</section><span>shown</span></div>`;
    start();
    document.getElementById('u')!.className = '';
    await flush();
    expect(emitted()).toContain('shown');
    expect(emitted()).not.toContain(SECRET);
    expect(replay(events)).toBe(expected());
  });

  it('lifted with a nested element still under it', async () => {
    document.body.innerHTML = `<div id="o"><div id="u" class="rr-block"><span>shown</span></div></div>`;
    start();
    document.getElementById('u')!.className = 'x';
    await flush();
    expect(replay(events)).toBe(expected());
  });

  it('in a shadow root', async () => {
    document.body.innerHTML = `<div id="h"></div>`;
    const root = document.getElementById('h')!.attachShadow({ mode: 'open' });
    root.innerHTML = `<div id="u" class="rr-block"><span>shown</span></div>`;
    start();
    (root.getElementById('u') as HTMLElement).className = '';
    await flush();
    expect(emitted()).toContain('shown');
  });
});

describe('a lift in the callback of a move', () => {
  const page = () => {
    document.body.innerHTML = `<div id="a"><div id="u" class="rr-block"><span>shown</span></div></div><div id="b"></div>`;
    start();
  };
  const removes = () =>
    events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.Mutation,
      )
      .flatMap((e) => (e.data as { removes: unknown[] }).removes);

  it('unblocked and moved in one callback: no ghost placeholder in the old parent', async () => {
    page();
    const a = document.getElementById('a')!;
    document.getElementById('u')!.className = '';
    document.getElementById('b')!.appendChild(document.getElementById('u')!);
    await flush();
    expect(removes()).toEqual([
      expect.objectContaining({ parentId: record.mirror.getId(a) }),
    ]);
    expect(replay(events, true)).toBe(expected());
    expect(replay(events, true)).not.toContain('rr_width');
  });

  it('moved and then unblocked', async () => {
    page();
    document.getElementById('b')!.appendChild(document.getElementById('u')!);
    document.getElementById('u')!.className = '';
    await flush();
    expect(replay(events, true)).toBe(expected());
  });

  it('unblocked and its ancestor removed in one callback: nothing is added', async () => {
    page();
    document.getElementById('u')!.className = '';
    document.getElementById('a')!.remove();
    await flush();
    expect(replay(events, true)).toBe(expected());
    expect(emitted()).not.toContain('shown');
  });

  it('unblocked and removed in one callback: nothing is added', async () => {
    page();
    const u = document.getElementById('u')!;
    u.className = '';
    u.remove();
    await flush();
    expect(replay(events, true)).toBe(expected());
    expect(emitted()).not.toContain('shown');
  });
});

describe('in a sliced emit', () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => `<p>row ${i} <b>${i}</b></p>`).join('');

  it('a root blocked when walked and unblocked before its part is serialized gets its children', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    start({ sliceMutations: { budgetMs: 0 } });
    document
      .getElementById('m')!
      .insertAdjacentHTML(
        'beforeend',
        `${rows(
          100,
        )}<div id="u" class="rr-block"><span>shown</span><p class="mk">${SECRET}</p></div>${rows(
          100,
        )}`,
      );
    await flush(); // walked (the block is in force), the first part emitted
    expect(resolvers.length).toBeGreaterThan(0);
    document.getElementById('u')!.className = '';
    await drain();
    expect(emitted()).toContain('shown');
    expect(emitted()).not.toContain(SECRET);
    expect(replay(events)).toBe(expected());
  });

  const lifted = async (storm: boolean) => {
    document.body.innerHTML = '<main id="m"></main>';
    let checkouts = 0;
    events = [];
    stop = record({
      emit: (e, isCheckout) => {
        events.push(e);
        if (isCheckout && e.type === EventType.FullSnapshot) checkouts++;
      },
      ...OPTS,
      sliceMutations: { budgetMs: 0 },
      ...(storm
        ? {
            mutationStorm: {
              snapshot: { minNodes: 600, ratio: 0.01, minIntervalMs: 0 },
            },
          }
        : {}),
    });
    document
      .getElementById('m')!
      .insertAdjacentHTML(
        'beforeend',
        `${rows(100)}<div id="u" class="rr-block">${rows(200)}</div>${rows(
          10,
        )}`,
      );
    await flush();
    expect(resolvers.length).toBeGreaterThan(0);
    document.getElementById('u')!.className = '';
    return () => checkouts;
  };
  const mutationEvents = () =>
    events.filter(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Mutation,
    );

  it('the children of a lifted root are walked in parts, under the budget', async () => {
    const checkouts = await lifted(false);
    await drain();
    expect(checkouts()).toBe(0);
    expect(replay(events)).toBe(expected());
    // a walk in one go would put the root and all of its content in one part
    const lift = mutationEvents()
      .reverse()
      .find((e) =>
        (e.data as { adds: Array<{ node: { id: number } }> }).adds.some(
          (a) =>
            a.node.id === record.mirror.getId(document.getElementById('u')!),
        ),
      )!;
    expect((lift.data as { adds: unknown[] }).adds.length).toBeLessThan(600);
    expect(mutationEvents().length).toBeGreaterThan(4);
  });

  it('a lifted root at stop is emitted whole, with no checkout in the middle of the emit', async () => {
    const checkouts = await lifted(true);
    stop?.();
    stop = undefined;
    expect(checkouts()).toBe(0);
    expect(replay(events)).toBe(expected());
  });

  it('a root that stays blocked stays a placeholder', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    start({ sliceMutations: { budgetMs: 0 } });
    document
      .getElementById('m')!
      .insertAdjacentHTML(
        'beforeend',
        `${rows(
          100,
        )}<div id="u" class="rr-block"><span>${SECRET}</span></div>${rows(
          100,
        )}`,
      );
    await flush();
    document.getElementById('u')!.setAttribute('data-x', '1');
    await drain();
    expect(emitted()).not.toContain(SECRET);
    expect(replay(events)).toBe(expected());
  });
});

describe('what a lift records', () => {
  it('is nothing for an element that was never a placeholder', async () => {
    document.body.innerHTML = `<div id="u"><span>plain</span></div>`;
    start();
    document.getElementById('u')!.className = 'mk';
    await flush();
    for (const m of mutations()) {
      const d = m.data as { adds: unknown[]; removes: unknown[] };
      expect(d.adds.length + d.removes.length).toBe(0);
    }
  });

  const mutations = () =>
    events.filter(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Mutation,
    );

  it('is one removal and one add of the element', async () => {
    document.body.innerHTML = `<div id="u" class="rr-block"><span>shown</span></div>`;
    start();
    document.getElementById('u')!.className = '';
    await flush();
    expect(mutations().length).toBe(1);
    const data = mutations()[0].data as { adds: unknown[]; removes: unknown[] };
    expect(data.removes.length).toBe(1);
    expect(data.adds.length).toBe(3); // the element, its child and the text
  });

  it('is nothing for a change that leaves the element blocked', async () => {
    document.body.innerHTML = `<div id="u" class="rr-block"><span>${SECRET}</span></div>`;
    start();
    document.getElementById('u')!.className = 'rr-block mk';
    await flush();
    for (const m of mutations())
      expect((m.data as { adds: unknown[] }).adds.length).toBe(0);
    expect(emitted()).not.toContain(SECRET);
  });
});

describe('an interaction on a node a sliced emit has not reached', () => {
  it('is recorded with the id the node has once its part is sent (P15 held, P28 pinned)', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    start({ sliceMutations: { budgetMs: 0 } });
    document
      .getElementById('m')!
      .insertAdjacentHTML(
        'beforeend',
        Array.from(
          { length: 300 },
          (_, i) => `<p id="r${i}">row ${i}<b>x</b></p>`,
        ).join(''),
      );
    await flush();
    expect(resolvers.length).toBeGreaterThan(0);
    const last = document.getElementById('r299')!;
    last.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await drain();
    const clicks = events.filter(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.MouseInteraction,
    );
    expect(clicks.length).toBe(1);
    expect((clicks[0].data as { id: number }).id).toBe(
      record.mirror.getId(last),
    );
    expect(record.mirror.getId(last)).not.toBe(-1);
  });
});
