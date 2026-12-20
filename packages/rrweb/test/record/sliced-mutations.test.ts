/**
 * @vitest-environment jsdom
 */
// Bugsee P12 (bugsee-javascript#484): a mutation batch whose serialization runs past its budget is emitted in parts,
// across tasks. Every part must apply on its own (a node's parent and next sibling come in the same or an earlier
// part), changes made between parts must join the pending part, and the result must replay exactly (recorded events
// rebuilt == an independent snapshot of the live page).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';
import { record } from '../../src';
import { expected as expectedFor, replay } from './replay-oracle';

const OPTS = {
  maskTextClass: 'mk',
  blockSelector: '.blk',
};
type Opts = typeof OPTS & Record<string, unknown>;

// A controllable scheduler: the buffer continues with `scheduler.yield()`, and each `tick()` lets exactly one part run.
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
// one part, then the observer callbacks of what the test changed
const tick = async () => {
  resolvers.shift()?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const flushObserver = () => new Promise((resolve) => setTimeout(resolve, 0));

let events: eventWithTime[] = [];
let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  document.body.innerHTML = '';
});

function start(opts: Opts = OPTS, extra: Record<string, unknown> = {}) {
  events = [];
  stop = record({
    emit: (e) => events.push(e),
    ...opts,
    sliceMutations: { budgetMs: 0 }, // one part per 64 nodes walked
    ...extra,
  });
}

const mutations = () =>
  events.filter(
    (e) =>
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.Mutation,
  );
const pending = () => resolvers.length > 0;
// Nothing is sent twice: a node is added again only after it was removed (a move is a remove and an add), and no text
// change is repeated in a later part.
function expectNoRepeats() {
  const added = new Set<number>();
  const texts = new Set<string>();
  for (const e of mutations()) {
    const d = e.data as {
      adds: Array<{ node: { id: number } }>;
      removes: Array<{ id: number }>;
      texts: Array<{ id: number; value: string | null }>;
    };
    for (const r of d.removes) added.delete(r.id);
    for (const a of d.adds) {
      expect(added.has(a.node.id), `node ${a.node.id} added twice`).toBe(false);
      added.add(a.node.id);
    }
    for (const t of d.texts) {
      const key = `${t.id}:${t.value}`;
      expect(texts.has(key), `text ${key} sent twice`).toBe(false);
      texts.add(key);
    }
  }
}
async function drain() {
  for (let i = 0; i < 5000 && pending(); i++) await tick();
  await flushObserver();
  for (let i = 0; i < 5000 && pending(); i++) await tick();
}

let token = 0;
const tok = () => `w${token++}x`;
const rows = (n: number, cls = '') =>
  Array.from(
    { length: n },
    (_, i) => `<p id="r${token}-${i}"${cls}><span>${tok()}</span> ${tok()}</p>`,
  ).join('');

const nested = (n: number) =>
  Array.from(
    { length: n },
    () =>
      `<div class="g"><h4>${tok()}</h4><ul>${Array.from(
        { length: 3 },
        () => `<li>${tok()}<i>${tok()}</i></li>`,
      ).join('')}</ul></div>`,
  ).join('');

describe('sliced mutation emit', () => {
  it('is off by default: a batch is one event', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    events = [];
    stop = record({ emit: (e) => events.push(e), ...OPTS });
    document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
    await flushObserver();
    expect(mutations()).toHaveLength(1);
    expect(pending()).toBe(false);
  });

  it('emits a large batch in parts across tasks, each applying on its own', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    start();
    document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
    await flushObserver();
    // the observer's task walks and emits only what its budget allows
    expect(mutations().length).toBeLessThanOrEqual(1);
    expect(pending()).toBe(true);
    await drain();
    expect(mutations().length).toBeGreaterThan(3);
    // every part on its own: replaying the events up to it works (parents and next siblings exist)
    const first = events.findIndex((e) => e.type === EventType.FullSnapshot);
    for (let k = first + 1; k <= events.length; k++) replay(events.slice(0, k));
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  it('takes in changes made between parts: removals, moves, edits, more adds', async () => {
    document.body.innerHTML =
      '<main id="m"></main><aside id="a"><p id="old">old</p></aside>';
    start();
    const m = document.getElementById('m')!;
    m.insertAdjacentHTML('beforeend', rows(300));
    await flushObserver();
    await tick();
    const ps = m.querySelectorAll('p');
    // a part emitted already and a part still pending, in both directions
    ps[0].remove();
    ps[ps.length - 1].remove();
    document.getElementById('a')!.appendChild(ps[150]);
    m.insertBefore(document.getElementById('old')!, ps[200]);
    ps[250].querySelector('span')!.textContent = 'edited';
    ps[1].setAttribute('title', 'attr');
    ps[280].setAttribute('title', 'pending-attr');
    m.insertAdjacentHTML('afterbegin', rows(100));
    await drain();
    expectNoRepeats();
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  it('sends nothing twice when emitted nodes change between parts', async () => {
    document.body.innerHTML = '<main id="m"></main><p id="old">old</p>';
    start();
    const m = document.getElementById('m')!;
    m.insertAdjacentHTML('beforeend', rows(300));
    await flushObserver();
    // A row is walked from its end, so the last rows went out in the first part. One of them moves to where the
    // next part starts (the end of the row), and a text emitted before changes in place.
    const ps = m.querySelectorAll('p');
    for (let i = 0; i < 1000 && !record.mirror.hasNode(ps[290]); i++)
      await tick();
    expect(record.mirror.hasNode(ps[290])).toBe(true);
    expect(pending()).toBe(true);
    m.appendChild(ps[290]);
    (document.getElementById('old')!.firstChild as Text).data = 'old-edited';
    await tick();
    expect(pending()).toBe(true);
    // moved again once its first move went out, while the batch still has parts to go
    m.prepend(ps[290]);
    await tick();
    expect(pending()).toBe(true);
    await drain();
    expectNoRepeats();
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  it('masks and blocks each part as of its own emission', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    start();
    const m = document.getElementById('m')!;
    m.insertAdjacentHTML(
      'beforeend',
      `<section id="s1">${rows(200)}</section>`,
    );
    m.insertAdjacentHTML(
      'beforeend',
      `<section id="s2">${rows(200)}</section>`,
    );
    await flushObserver();
    expect(pending()).toBe(true);
    // the second section is still pending: marked now, its text is emitted masked or not at all
    const s2 = document.getElementById('s2')!;
    const maskedTok = s2.querySelector('span')!.textContent!;
    s2.classList.add('mk');
    await drain();
    const text = JSON.stringify(events);
    expect(text).not.toContain(maskedTok);
    expect(replay(events)).toBe(expectedFor(OPTS));
    // and a pending region blocked before it is reached is never emitted
    stop?.();
    document.body.innerHTML = '<main id="m"></main>';
    start();
    document
      .getElementById('m')!
      .insertAdjacentHTML(
        'beforeend',
        `<section id="b">${rows(300)}</section>`,
      );
    await flushObserver();
    const b = document.getElementById('b')!;
    const blockedTok = b.lastElementChild!.querySelector('span')!.textContent!;
    b.classList.add('blk');
    await drain();
    // (no replay comparison here: an element that blocks itself records no attribute change, sliced or not)
    expect(JSON.stringify(events)).not.toContain(blockedTok);
  });

  it('emits the rest at once when recording stops, and nothing after', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    start();
    document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
    await flushObserver();
    expect(pending()).toBe(true);
    const live = expectedFor(OPTS);
    stop!();
    stop = undefined;
    expect(replay(events)).toBe(live);
    const count = events.length;
    await drain();
    expect(events.length).toBe(count);
  });

  it('stays exact across a checkout taken while a batch is pending (sync and sliced snapshot)', async () => {
    for (const sliceSnapshot of [undefined, { budgetMs: 0 }]) {
      stop?.();
      document.body.innerHTML = '<main id="m"></main>';
      start(OPTS, { sliceSnapshot });
      await drain(); // the first snapshot
      document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
      await flushObserver();
      expect(pending()).toBe(true);
      record.takeFullSnapshot(true);
      await drain();
      expect(replay(events)).toBe(expectedFor(OPTS));
    }
  });

  it('replays exactly under seeded random churn between parts', async () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let run = 0; run < 8; run++) {
      stop?.();
      document.body.innerHTML = '<main id="m"></main><aside id="a"></aside>';
      start();
      const m = document.getElementById('m')!;
      const a = document.getElementById('a')!;
      m.insertAdjacentHTML('beforeend', rows(400));
      await flushObserver();
      for (let step = 0; step < 40 && pending(); step++) {
        const all = Array.from(document.querySelectorAll('main p, aside p'));
        for (let k = 0; k < 3 && all.length; k++) {
          const p = all[rand(all.length)];
          if (!p.isConnected) continue; // detached by an earlier change of this step
          switch (rand(6)) {
            case 0:
              p.remove();
              break;
            case 1:
              (rand(2) ? a : m).appendChild(p);
              break;
            case 2:
              p.insertAdjacentHTML('afterend', rows(1 + rand(40)));
              break;
            case 3:
              p.querySelector('span')?.replaceChildren(tok());
              break;
            case 4:
              p.setAttribute('data-x', tok());
              break;
            default: {
              const at = all[rand(all.length)];
              if (at.isConnected && !p.contains(at)) at.before(p);
            }
          }
        }
        await tick();
      }
      await drain();
      // (a re-add without a remove is how rrweb records some moves, sliced or not: only the replay is compared)
      expect(replay(events)).toBe(expectedFor(OPTS));
    }
  }, 30_000); // ~1.6 s locally; CI runners are several times slower, and vitest 5 runs more files at once

  it('walks a large insertion across tasks too, against the DOM as it is then', async () => {
    document.body.innerHTML = '<main id="m"></main><aside id="a"></aside>';
    start();
    const m = document.getElementById('m')!;
    m.insertAdjacentHTML('beforeend', `<section id="w">${rows(400)}</section>`);
    await flushObserver();
    expect(pending()).toBe(true);
    // most of the section is not walked yet: nothing of it is emitted
    const w = document.getElementById('w')!;
    const ps = w.querySelectorAll('p');
    expect(record.mirror.hasNode(ps[10])).toBe(false);
    // a not-walked node is removed, one moved out, one edited, and a part of it blocked
    ps[10].remove();
    document.getElementById('a')!.appendChild(ps[20]);
    ps[30].querySelector('span')!.textContent = 'late-edit';
    const blockedTok = ps[40].querySelector('span')!.textContent!;
    ps[40].classList.add('blk');
    await drain();
    expect(JSON.stringify(events)).not.toContain(blockedTok);
    expectNoRepeats();
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  it('checks for a storm once a late walk knows the batch', async () => {
    // the page is replaced: only the removals make it a storm, which the early check (made while adding) cannot know
    document.body.innerHTML = `<main id="m"></main><div id="old">${rows(
      400,
    )}</div>`;
    start(OPTS, {
      mutationStorm: {
        snapshot: { minNodes: 500, ratio: 0.5, minIntervalMs: 0 },
      },
    });
    await drain();
    const fulls = () =>
      events.filter((e) => e.type === EventType.FullSnapshot).length;
    expect(fulls()).toBe(1);
    document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
    document.getElementById('old')!.remove();
    await flushObserver();
    await drain();
    expect(fulls()).toBe(2); // replaced by a checkout, as unsliced
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  describe('review round 1', () => {
    // the ids the last FullSnapshot holds
    const snapshotIds = () => {
      const full = events.filter((e) => e.type === EventType.FullSnapshot);
      const ids = new Set<number>();
      const walk = (n: { id: number; childNodes?: unknown[] }) => {
        ids.add(n.id);
        for (const c of n.childNodes ?? [])
          walk(c as { id: number; childNodes?: unknown[] });
      };
      walk((full[full.length - 1].data as { node: { id: number } }).node);
      return { ids, at: events.lastIndexOf(full[full.length - 1]) };
    };
    const addsAfter = (at: number) =>
      events
        .slice(at + 1)
        .filter(
          (e) =>
            e.type === EventType.IncrementalSnapshot &&
            e.data.source === IncrementalSource.Mutation,
        )
        .flatMap((e) =>
          (e.data as { adds: Array<{ node: { id: number } }> }).adds.map(
            (a) => a.node.id,
          ),
        );

    it('re-masks a text change held across tasks with the batch', async () => {
      document.body.innerHTML =
        '<main id="m"></main><section id="sec"><p id="t">public</p></section>';
      start();
      document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
      (document.getElementById('t')!.firstChild as Text).data = 'secret-now';
      await flushObserver();
      expect(pending()).toBe(true);
      document.getElementById('sec')!.classList.add('mk');
      await drain();
      expect(JSON.stringify(events)).not.toContain('secret-now');
      expect(replay(events)).toBe(expectedFor(OPTS));
    });

    it('emits a batch at stop that a storm check would replace', async () => {
      document.body.innerHTML = `<main id="m"></main><div id="old">${rows(
        400,
      )}</div>`;
      start(OPTS, {
        mutationStorm: {
          snapshot: { minNodes: 500, ratio: 0.5, minIntervalMs: 0 },
        },
      });
      await drain();
      document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
      document.getElementById('old')!.remove();
      await flushObserver();
      expect(pending()).toBe(true);
      const live = expectedFor(OPTS);
      stop!();
      stop = undefined;
      expect(replay(events)).toBe(live);
    });

    it('still tears down when the final emit fails', async () => {
      document.body.innerHTML = '<main id="m"></main>';
      let fail = false;
      events = [];
      stop = record({
        emit: (e) => {
          if (fail) throw new Error('sink failed');
          events.push(e);
        },
        ...OPTS,
        sliceMutations: { budgetMs: 0 },
      });
      document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
      await flushObserver();
      expect(pending()).toBe(true);
      fail = true;
      const warn = console.warn;
      console.warn = () => undefined;
      try {
        expect(() => stop!()).not.toThrow();
      } finally {
        console.warn = warn;
      }
      stop = undefined;
      fail = false;
      const count = events.length;
      document.getElementById('m')!.append('after stop');
      await drain();
      expect(events.length).toBe(count); // the observer is disconnected
    });

    it('does not add again what a synchronous checkout took', async () => {
      document.body.innerHTML = '<main id="m"></main>';
      start();
      await drain();
      document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
      await flushObserver();
      await tick(); // a part is out, the rest is pending
      expect(pending()).toBe(true);
      record.takeFullSnapshot(true);
      await drain();
      const { ids, at } = snapshotIds();
      expect(addsAfter(at).filter((id) => ids.has(id))).toEqual([]);
      expect(replay(events)).toBe(expectedFor(OPTS));
    });

    it('does not add again what a sliced checkout took, with the walk pending', async () => {
      document.body.innerHTML = '<main id="m"></main>';
      start(OPTS, { sliceSnapshot: { budgetMs: 0 } });
      await drain();
      document
        .getElementById('m')!
        .insertAdjacentHTML('beforeend', `<section>${rows(300)}</section>`);
      await flushObserver();
      expect(pending()).toBe(true);
      record.takeFullSnapshot(true);
      await drain();
      const { ids, at } = snapshotIds();
      expect(addsAfter(at).filter((id) => ids.has(id))).toEqual([]);
      expect(replay(events)).toBe(expectedFor(OPTS));
    });

    it('keeps a node moved by an earlier part in a sliced checkout', async () => {
      document.body.innerHTML = '<main id="m"></main><p id="mv">moved</p>';
      start(OPTS, { sliceSnapshot: { budgetMs: 0 } });
      await drain();
      const m = document.getElementById('m')!;
      m.insertAdjacentHTML('beforeend', rows(300));
      m.append(document.getElementById('mv')!); // walked last, so sent in the first part
      await flushObserver();
      for (let i = 0; i < 1000 && pending(); i++) {
        const sent = mutations().some((e) =>
          (e.data as { adds: Array<{ node: { id: number } }> }).adds.some(
            (a) =>
              a.node.id === record.mirror.getId(document.getElementById('mv')),
          ),
        );
        if (sent) break;
        await tick();
      }
      expect(pending()).toBe(true);
      record.takeFullSnapshot(true);
      await drain();
      expect(replay(events)).toBe(expectedFor(OPTS));
    });

    it('emits at stop an insertion alone big enough for a storm', async () => {
      document.body.innerHTML = '<main id="m"></main>';
      start(OPTS, {
        mutationStorm: {
          snapshot: { minNodes: 500, ratio: 0.5, minIntervalMs: 0 },
        },
      });
      await drain();
      document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
      await flushObserver();
      expect(pending()).toBe(true);
      const live = expectedFor(OPTS);
      stop!();
      stop = undefined;
      expect(replay(events)).toBe(live);
    });

    it('emits a batch in progress when the page freezes', async () => {
      document.body.innerHTML = '<main id="m"></main>';
      start();
      document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
      await flushObserver();
      expect(pending()).toBe(true);
      const live = expectedFor(OPTS);
      record.freezePage();
      expect(replay(events)).toBe(live);
      document.getElementById('m')!.append('while frozen');
      await drain();
      expect(replay(events)).toBe(live); // nothing collected while frozen goes out
    });
  });

  describe('review round 2: containers sent before their content', () => {
    const has = (n: Node | null) => !!n && record.mirror.hasNode(n);
    // tick until a group is sent while its list is not, and return it
    async function sentWithPendingList(): Promise<Element> {
      for (let i = 0; i < 2000 && pending(); i++) {
        const g = Array.from(document.querySelectorAll('main .g')).find(
          (d) => has(d) && !has(d.querySelector('ul')),
        );
        if (g) return g;
        await tick();
      }
      throw new Error('no group sent before its list');
    }

    it('keeps the content of a pending node moved out of a sent container that moved', async () => {
      document.body.innerHTML =
        '<main id="m"></main><aside id="a"></aside><nav id="n"></nav>';
      start();
      document.getElementById('m')!.insertAdjacentHTML('beforeend', nested(80));
      await flushObserver();
      const g = await sentWithPendingList();
      document.getElementById('a')!.appendChild(g); // its removal caches its pending subtree
      await flushObserver(); // (in one task, the removal would see the li gone already)
      document.getElementById('n')!.appendChild(g.querySelector('li')!);
      await drain();
      expect(replay(events)).toBe(expectedFor(OPTS));
    });

    // A sent container whose pending content a removal took out of `addedSet` (the container was moved under a pending
    // node, an ancestor still to be re-added was removed), then moved out again, needs its content added again: the
    // fuzz below finds that sequence (seeds 1065-1066, 1109 failed without it); a hand-made one needs exact part timing.
    it('replays exactly under seeded random churn of nested content', async () => {
      for (let run = 0; run < Number(process.env.NESTED_RUNS || 150); run++) {
        let seed = 1000 + run;
        const rand = (n: number) => {
          seed = (seed * 1103515245 + 12345) % 2 ** 31;
          return seed % n;
        };
        stop?.();
        document.body.innerHTML =
          '<main id="m"></main><aside id="a"></aside><nav id="n"></nav>';
        start();
        const m = document.getElementById('m')!;
        m.insertAdjacentHTML('beforeend', nested(80));
        await flushObserver();
        for (let step = 0; step < 30; step++) {
          const pool = Array.from(
            document.querySelectorAll('main *, aside *, nav *'),
          );
          const parents = [
            m,
            document.getElementById('a')!,
            document.getElementById('n')!,
            ...Array.from(document.querySelectorAll('.g, ul')),
          ];
          for (let k = 0; k < 3 && pool.length; k++) {
            const x = pool[rand(pool.length)];
            if (!x.isConnected) continue;
            const p = parents[rand(parents.length)];
            switch (rand(5)) {
              case 0:
                x.remove();
                break;
              case 1:
                if (!x.contains(p) && p.isConnected) p.appendChild(x);
                break;
              case 2: {
                const y = pool[rand(pool.length)];
                if (y.isConnected && !x.contains(y) && y !== x) y.before(x);
                break;
              }
              case 3:
                if (x.parentNode)
                  x.insertAdjacentHTML('afterend', nested(1 + rand(4)));
                break;
              default:
                x.setAttribute('data-x', tok());
            }
          }
          await tick();
        }
        await drain();
        expect(replay(events), `seed ${1000 + run}`).toBe(expectedFor(OPTS));
      }
    }, 120_000);
  });

  describe('review round 4', () => {
    it('masks a held value once with a mask function that is not idempotent', async () => {
      document.body.innerHTML =
        '<main id="m"></main><section class="mk"><p id="t">public</p></section><input id="in" value="a">';
      events = [];
      stop = record({
        emit: (e) => events.push(e),
        ...OPTS,
        maskTextFn: (t: string) => `[${t}]`,
        maskInputOptions: { text: true },
        maskInputFn: (v: string) => `<${v}>`,
        sliceMutations: { budgetMs: 0 },
      });
      document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
      await flushObserver();
      expect(pending()).toBe(true);
      // captured while the batch is pending, masked at capture, emitted by a later part
      (document.getElementById('t')!.firstChild as Text).data = 'secret';
      document.getElementById('in')!.setAttribute('value', 'typed');
      await flushObserver();
      await drain();
      const text = JSON.stringify(events);
      expect(text).toContain('"[secret]"');
      expect(text).not.toContain('[[secret]]');
      expect(text).toContain('"<typed>"');
      expect(text).not.toContain('<<typed>>');
    });

    it('keeps a redaction made at capture when its rule no longer matches', async () => {
      document.body.innerHTML =
        '<main id="m"></main><input id="in" class="priv" value="a"><p id="p" class="priv">x</p>';
      events = [];
      stop = record({
        emit: (e) => events.push(e),
        ...OPTS,
        maskInputOptions: { text: true },
        maskInputFn: (v: string) => v[0] + '*'.repeat(v.length - 1), // keeps the first character
        maskAttributeFn: (key: string, value: string, el: HTMLElement) =>
          (key === 'value' || key === 'data-secret') &&
          el.classList.contains('priv')
            ? '#####'
            : value,
        sliceMutations: { budgetMs: 0 },
      });
      document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300));
      await flushObserver();
      expect(pending()).toBe(true);
      const input = document.getElementById('in')!;
      input.setAttribute('value', 'typed'); // captured as '#####'
      const p = document.getElementById('p')!;
      p.setAttribute('data-secret', 'hidden'); // captured as '#####'
      await flushObserver();
      input.classList.remove('priv'); // the attribute rule no longer redacts it
      p.classList.remove('priv'); // nor this one: no rule redacts it now
      await drain();
      const values = mutations().flatMap((e) =>
        (
          e.data as {
            attributes: Array<{ attributes: Record<string, unknown> }>;
          }
        ).attributes
          .map((a) => a.attributes.value)
          .filter((v) => v !== undefined),
      );
      expect(values.length).toBeGreaterThan(0);
      for (const v of values) expect(v).not.toMatch(/^t/); // nothing of the raw value
      expect(JSON.stringify(events)).not.toContain('hidden');
    });

    it('records a change made in the same task as the stop', async () => {
      for (const sliced of [true, false]) {
        document.body.innerHTML = '<main id="m"></main>';
        events = [];
        stop = record({
          emit: (e) => events.push(e),
          ...OPTS,
          ...(sliced ? { sliceMutations: { budgetMs: 0 } } : {}),
        });
        await flushObserver();
        document.getElementById('m')!.append('last words');
        const live = expectedFor(OPTS);
        stop();
        stop = undefined;
        expect(replay(events)).toBe(live);
      }
    });
  });

  describe('review round 5', () => {
    it('counts a walk deferred to later tasks toward the coalescing rate', async () => {
      document.body.innerHTML = '<main id="m"></main>';
      start(OPTS, {
        mutationStorm: {
          snapshot: false,
          coalesce: { nodesPerSecond: 500, windowMs: 60_000 },
        },
      });
      await drain();
      document.getElementById('m')!.insertAdjacentHTML('beforeend', rows(300)); // ~1,500 nodes, walked in parts
      await flushObserver();
      await drain();
      const before = mutations().length;
      document.getElementById('m')!.append('more'); // within the same second: coalesced
      await flushObserver();
      expect(mutations().length).toBe(before);
    });

    it('freezes every buffer even when the flush before a freeze fails', async () => {
      document.body.innerHTML = '<main id="m"></main><div id="host"></div>';
      const shadow = document
        .getElementById('host')!
        .attachShadow({ mode: 'open' });
      shadow.innerHTML = '<section id="s"></section>';
      let fail = false;
      events = [];
      stop = record({
        emit: (e) => {
          if (fail) throw new Error('sink failed');
          events.push(e);
        },
        ...OPTS,
        sliceMutations: { budgetMs: 0 },
      });
      // the shadow root's buffer (made by the first snapshot, so frozen first) has a batch in progress
      shadow.getElementById('s')!.insertAdjacentHTML('beforeend', rows(300));
      await flushObserver();
      expect(pending()).toBe(true);
      fail = true;
      expect(() => record.freezePage()).toThrow('sink failed');
      fail = false;
      const count = events.length;
      document.getElementById('m')!.append('while frozen'); // the document's buffer comes after the one that failed
      shadow.append('while frozen'); // and the one that failed is frozen too
      await drain();
      expect(events.length).toBe(count); // frozen: nothing is emitted
    });

    it('a sliced checkout starts no nested checkout while it resets the shadow observers', async () => {
      document.body.innerHTML = '<main id="m"></main><div id="host"></div>';
      const host = document.getElementById('host')!;
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<section id="s"></section>';
      start(OPTS, { checkoutEveryNth: 1, sliceSnapshot: { budgetMs: 0 } });
      await drain();
      const metas = () =>
        events.filter((e) => e.type === EventType.Meta).length;
      const before = metas();
      // a change the shadow observer has not delivered: resetting it emits it, which reaches the checkout count
      shadow.getElementById('s')!.insertAdjacentHTML('beforeend', rows(5));
      record.takeFullSnapshot(true);
      await drain();
      expect(metas() - before, 'one checkout, none nested in it').toBe(1);
      const kinds = events
        .map((e) => e.type)
        .filter((t) => t === EventType.Meta || t === EventType.FullSnapshot);
      for (let k = 0; k < kinds.length; k += 2) {
        expect(kinds[k]).toBe(EventType.Meta);
        expect(kinds[k + 1]).toBe(EventType.FullSnapshot);
      }
      expect(replay(events)).toBe(expectedFor(OPTS));
    });

    it('emits nothing from a shadow buffer during a synchronous checkout', async () => {
      document.body.innerHTML = '<main id="m"></main><div id="host"></div>';
      const host = document.getElementById('host')!;
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<section id="s"></section>';
      start(OPTS, { checkoutEveryNth: 1 });
      await drain();
      shadow.getElementById('s')!.insertAdjacentHTML('beforeend', rows(300)); // a sliced batch in the shadow buffer
      await flushObserver();
      // a change not delivered yet, then a checkout: its shadow observers are reset, which stops (and flushes) the
      // shadow buffer
      shadow.getElementById('s')!.append('same task');
      record.takeFullSnapshot(true);
      await drain();
      // every Meta is followed by its FullSnapshot, with no checkout nested in another
      const kinds = events
        .map((e) => e.type)
        .filter((t) => t === EventType.Meta || t === EventType.FullSnapshot);
      for (let k = 0; k < kinds.length; k += 2) {
        expect(kinds[k]).toBe(EventType.Meta);
        expect(kinds[k + 1]).toBe(EventType.FullSnapshot);
      }
      expect(replay(events)).toBe(expectedFor(OPTS));
    });
  });

  it('starts no iframe observer after stop for an iframe its last emit serialized', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    start();
    await drain();
    const iframe = document.createElement('iframe');
    document.getElementById('m')!.append(iframe); // in the same task as the stop: emitted by its drain
    stop!();
    stop = undefined;
    const count = events.length;
    await new Promise((resolve) => setTimeout(resolve, 50)); // the iframe loads
    iframe.contentDocument!.body.append('after stop');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.length).toBe(count);
  });
});

describe('record.flush() (P17)', () => {
  const addedTexts = () => JSON.stringify(mutations());

  it('emits a sliced batch in progress at once, in full, and nothing of it again later', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    start();
    const html = rows(300);
    const tokens = html.match(/w\d+x/g)!;
    document.getElementById('m')!.insertAdjacentHTML('beforeend', html);
    await flushObserver(); // the observer took the batch and walked what its budget allowed
    expect(pending()).toBe(true);
    record.flush();
    for (const t of tokens) expect(addedTexts()).toContain(t);
    const n = mutations().length;
    await drain(); // the continuation it had scheduled finds nothing left
    expect(mutations().length).toBe(n);
    expectNoRepeats();
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  it('emits changes the observer has not delivered yet (made in the same task)', () => {
    document.body.innerHTML = '<main id="m"></main>';
    start();
    const html = rows(20);
    document.getElementById('m')!.insertAdjacentHTML('beforeend', html);
    record.flush();
    for (const t of html.match(/w\d+x/g)!) expect(addedTexts()).toContain(t);
  });

  it('emits a batch held back by coalescing', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    start(OPTS, {
      sliceMutations: undefined,
      mutationStorm: {
        snapshot: false,
        coalesce: { nodesPerSecond: 10, windowMs: 60_000 },
      },
    });
    const m = document.getElementById('m')!;
    m.insertAdjacentHTML('beforeend', rows(20)); // the burst begins: emitted with its own timing
    await flushObserver();
    const held = rows(20);
    m.insertAdjacentHTML('beforeend', held); // held for the window (a minute)
    await flushObserver();
    expect(addedTexts()).not.toContain(held.match(/w\d+x/)![0]);
    record.flush();
    for (const t of held.match(/w\d+x/g)!) expect(addedTexts()).toContain(t);
    expectNoRepeats();
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  it('emits a click held for the batch right after it, with the id of its node', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    start();
    const m = document.getElementById('m')!;
    m.insertAdjacentHTML('beforeend', rows(300));
    await flushObserver(); // held: sliced
    const btn = document.createElement('button');
    m.appendChild(btn);
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const isClick = (e: eventWithTime) =>
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.MouseInteraction;
    expect(events.some(isClick)).toBe(false); // waits for the batch
    record.flush();
    const click = events.find(isClick)!;
    expect(click).toBeDefined();
    expect((click.data as { id: number }).id).toBe(record.mirror.getId(btn));
    expect(record.mirror.getId(btn)).toBeGreaterThan(0);
  });

  it('emits at once a click on a node removed before it was sent (no batch is held after the flush)', async () => {
    document.body.innerHTML = '<main id="m"></main>';
    start();
    const m = document.getElementById('m')!;
    m.insertAdjacentHTML('beforeend', rows(300));
    await flushObserver(); // held: sliced
    const btn = document.createElement('button');
    m.appendChild(btn);
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    btn.remove();
    const isClick = (e: eventWithTime) =>
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.MouseInteraction;
    expect(events.some(isClick)).toBe(false);
    record.flush();
    expect(events.some(isClick)).toBe(true);
  });

  it('is a no-op when not recording', () => {
    expect(() => record.flush()).not.toThrow();
  });
});
