/**
 * @vitest-environment jsdom
 */
// Bugsee P16, `record({ moveInPlace })`: an element moved within its parent is one add of the element, its subtree
// kept by the replay. Replayed by the oracle (its `buildNodeWithSN` reuses a known node whose serialized form is
// unchanged, as the replayer does), and compared with the live page and with a recording without the option.
import { afterEach, describe, expect, it } from 'vitest';
import {
  EventType,
  IncrementalSource,
  type eventWithTime,
  type removedNodeMutation,
} from '@rrweb/types';
import { record } from '../../src';
import { expected as expectedFor, replay } from './replay-oracle';

const OPTS = { maskTextClass: 'mk', blockSelector: '.blk' };
let events: eventWithTime[] = [];
let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  document.body.innerHTML = '';
});
const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 30; i++) await flush();
};
type Mut = {
  adds: Array<{ node: { id: number } }>;
  removes: removedNodeMutation[];
};
const muts = () =>
  events
    .filter(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Mutation,
    )
    .map((e) => e.data as unknown as Mut);
function start(extra: Record<string, unknown> = {}) {
  events = [];
  stop = record({
    emit: (e) => events.push(e),
    ...OPTS,
    moveInPlace: true,
    ...extra,
  });
}
const item = (i: number) =>
  `<li id="i${i}" class="${
    i % 5 === 0 ? 'mk' : ''
  }"><span>item ${i}</span><b class="${
    i % 7 === 0 ? 'blk' : ''
  }">bold ${i}</b><input value="v${i}"><i>x<u>deep ${i}</u></i></li>`;
function page(n: number) {
  document.body.innerHTML = `<ul id="a">${Array.from({ length: n }, (_, i) =>
    item(i),
  ).join('')}</ul><ul id="b">${Array.from({ length: 5 }, (_, i) =>
    item(1000 + i),
  ).join('')}</ul><div id="box"><ul id="c">${Array.from({ length: 4 }, (_, i) =>
    item(2000 + i),
  ).join('')}</ul></div>`;
}
function rng(seed: number) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}
const $ = (id: string) => document.getElementById(id)!;

describe('moves within one parent (P16)', () => {
  it('records a reversed list as one add per item, no removes, and replays it exactly', async () => {
    page(40);
    start();
    await settle();
    const a = $('a');
    for (const li of Array.from(a.children).reverse()) a.appendChild(li);
    await settle();
    const m = muts();
    expect(m).toHaveLength(1);
    expect(m[0].adds).toHaveLength(40);
    expect(m[0].removes).toHaveLength(0);
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  it('keeps the ids of the moved subtree: a later text change inside it applies', async () => {
    page(10);
    start();
    await settle();
    const a = $('a');
    a.insertBefore($('i9'), a.firstChild);
    await settle();
    $('i9').querySelector('u')!.textContent = 'changed later';
    await settle();
    expect(muts()[0].adds).toHaveLength(1);
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  it('is off without the option', async () => {
    page(10);
    start({ moveInPlace: false });
    await settle();
    const a = $('a');
    a.insertBefore($('i9'), a.firstChild);
    await settle();
    expect(muts()[0].removes).toHaveLength(1);
    expect(muts()[0].adds.length).toBeGreaterThan(1);
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  const demoted = async (act: () => void, extra = {}) => {
    page(10);
    start(extra);
    await settle();
    act();
    await settle();
    expect(muts().some((m) => m.removes.length > 0)).toBe(true);
    expect(replay(events)).toBe(expectedFor({ ...OPTS, ...extra }));
  };

  /** The same mutations (adds and removes per event) as without the option. */
  const asWithout = async (act: () => void, extra = {}) => {
    const shape = () => muts().map((m) => [m.adds.length, m.removes.length]);
    page(10);
    start(extra);
    await settle();
    act();
    await settle();
    const on = shape();
    stop?.();
    page(10);
    start({ ...extra, moveInPlace: false });
    await settle();
    act();
    await settle();
    expect(on).toEqual(shape());
  };

  /** Moves in place only: no removal, one add per moved element, the live page replayed. */
  const inPlace = async (
    act: () => void,
    adds: number,
    before?: () => void,
    extra = {},
  ) => {
    page(10);
    start(extra);
    await settle();
    if (before) {
      before();
      await settle();
    }
    const from = muts().length;
    act();
    await settle();
    const after = muts().slice(from);
    expect(after.flatMap((m) => m.removes)).toHaveLength(0);
    expect(after.flatMap((m) => m.adds)).toHaveLength(adds);
    expect(replay(events)).toBe(expectedFor({ ...OPTS, ...extra }));
  };

  it('keeps in place an element whose attributes changed in the batch (no rule reads them)', () =>
    inPlace(() => {
      const a = $('a');
      $('i3').setAttribute('title', 'new');
      $('i3').classList.add('zz');
      $('i3').style.color = 'red';
      a.insertBefore($('i3'), a.firstChild);
    }, 1));

  it('sends the element alone, not the subtree a snapshot stored for it', async () => {
    page(10);
    start();
    await settle();
    const a = $('a');
    a.insertBefore($('i3'), a.firstChild);
    await settle();
    const add = muts()[0].adds[0] as unknown as {
      node: { childNodes: unknown[] };
    };
    expect(add.node.childNodes).toEqual([]);
    expect(JSON.stringify(muts())).not.toContain('deep 3');
  });

  it('keeps in place an element whose attributes changed in an earlier batch', () =>
    inPlace(
      () => {
        const a = $('a');
        a.insertBefore($('i3'), a.firstChild);
        a.appendChild($('i4'));
      },
      2,
      () => {
        $('i3').setAttribute('title', 'earlier');
        $('i4').className = 'zz yy';
        $('i4').removeAttribute('id');
        $('a').children[9].id = 'i4';
      },
    ));

  it('records an ordinary move when a rule reads the attribute that changed', () =>
    demoted(
      () => {
        const a = $('a');
        $('i3').setAttribute('data-x', '2');
        a.appendChild($('i3'));
      },
      { blockSelector: '.blk, [data-x="1"]' },
    ));

  it('records an ordinary move when the moved element became masked', () =>
    demoted(() => {
      const a = $('a');
      $('i3').classList.add('mk');
      a.appendChild($('i3'));
    }));

  it('records what it records without the option when the parent became blocked', () =>
    asWithout(() => {
      const a = $('a');
      a.appendChild($('i3'));
      a.classList.add('blk');
    }));

  it('keeps in place an element and its parent moved to another parent', () =>
    inPlace(() => {
      const a = $('a');
      a.appendChild($('i3'));
      $('box').appendChild(a);
    }, 2));

  it('records an ordinary move to another parent that masks differently', async () => {
    page(10);
    $('box').classList.add('mk'); // before recording (text already sent is not re-masked when an ancestor changes)
    start();
    await settle();
    $('c').appendChild($('i3'));
    await settle();
    expect(muts()[0].removes).toHaveLength(1);
    expect(replay(events)).toBe(expectedFor(OPTS));
    expect(JSON.stringify(muts())).not.toContain('deep 3'); // re-serialized, masked
  });

  it('records an ordinary move to another parent when a selector has a combinator', () =>
    demoted(
      () => {
        $('b').appendChild($('i3'));
      },
      { maskTextSelector: '#box span' },
    ));

  it('demotes a move kept under an ancestor whose own move is demoted after it (review of #33)', async () => {
    page(10);
    $('box').classList.add('mk'); // before recording
    start();
    await settle();
    const li = $('i3');
    li.appendChild(li.querySelector('span')!); // decided first: kept, its ancestor being a move in place
    $('c').appendChild(li); // then demoted: the other parent masks differently
    await settle();
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  it('records an ordinary move when a rule reads an attribute whose masked value did not change', async () => {
    const extra = {
      maskAttributeFn: (key: string, value: string) =>
        key === 'data-x' ? '*'.repeat(value.length) : value,
      maskTextSelector: '[data-x="1"]',
    };
    page(10);
    $('i3').setAttribute('data-x', '2'); // before recording
    start(extra);
    await settle();
    $('i3').setAttribute('data-x', '1'); // serialized as '*' before and after
    $('a').appendChild($('i3'));
    await settle();
    expect(muts()[0].removes).toHaveLength(1);
    expect(JSON.stringify(muts())).not.toContain('deep 3');
    expect(replay(events)).toBe(expectedFor({ ...OPTS, ...extra }));
  });

  it("sends a kept element's attributes as they serialize now (a masking function redacts one)", async () => {
    const extra = {
      maskAttributeFn: (key: string, value: string, el: HTMLElement) =>
        key === 'title' && el.getAttribute('data-private') === '1'
          ? 'REDACTED'
          : value,
    };
    page(10);
    $('i3').setAttribute('title', 'clear title'); // before recording
    start(extra);
    await settle();
    $('i3').setAttribute('data-private', '1');
    $('a').insertBefore($('i3'), $('a').firstChild);
    await settle();
    expect(muts()[0].removes).toHaveLength(0);
    expect(JSON.stringify(muts())).toContain('REDACTED');
    expect(replay(events)).toBe(expectedFor({ ...OPTS, ...extra }));
  });

  it('records an ordinary move when the parent it left became masked in the batch', async () => {
    page(10);
    $('box').classList.add('mk'); // before recording
    start();
    await settle();
    $('a').classList.add('mk');
    $('c').appendChild($('i3'));
    await settle();
    expect(muts()[0].removes).toHaveLength(1);
    expect(JSON.stringify(muts())).not.toContain('deep 3');
  });

  it('records an ordinary move of an element holding a frame or media (a detach reloads or pauses them)', async () => {
    for (const html of [
      '<video src="data:video/mp4;base64,AAAA"></video>',
      '<audio></audio>',
      '<iframe></iframe>',
      '<object></object>',
    ]) {
      stop?.();
      page(10);
      $('i3').querySelector('i')!.insertAdjacentHTML('beforeend', html);
      start();
      await settle();
      $('a').insertBefore($('i3'), $('a').firstChild);
      await settle();
      // (an iframe's own load adds mutation events of its own)
      expect([html, muts().flatMap((m) => m.removes).length]).toEqual([
        html,
        1,
      ]);
    }
  });

  it('records what it records without the option under a state selector', () =>
    asWithout(
      () => {
        const a = $('a');
        a.insertBefore($('i3'), a.firstChild);
      },
      { maskTextSelector: ':focus-within' },
    ));

  it('records both moves in place when the parent moved within its own parent', async () => {
    page(10);
    start();
    await settle();
    const a = $('a');
    a.appendChild($('i3'));
    document.body.appendChild(a);
    await settle();
    expect(muts()[0].removes).toHaveLength(0);
    expect(muts()[0].adds).toHaveLength(2);
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  // (an independent snapshot under `li:first-child` does not replay the same in the oracle, with or without the option)
  it('records what it records without the option under a positional selector', () =>
    asWithout(
      () => {
        const a = $('a');
        a.appendChild($('i0'));
      },
      { blockSelector: 'li:first-child' },
    ));

  it('keeps in place an element moved to another parent', () =>
    inPlace(() => {
      $('b').appendChild($('i3'));
      $('c').insertBefore($('i4'), $('c').firstChild);
    }, 2));

  it('records the removal of an element moved in place and then removed in the same batch', async () => {
    page(10);
    start();
    await settle();
    const a = $('a');
    a.appendChild($('i3'));
    await Promise.resolve(); // a callback in between (the same batch with coalescing or deferral, not here)
    $('i3').remove();
    await settle();
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  it('carries the subtree when a checkout starts while the move is pending (sliced snapshot)', async () => {
    page(30);
    start({
      sliceSnapshot: { budgetMs: 0, maxDurationMs: 600_000 },
      sliceMutations: { budgetMs: 0 },
    });
    await settle();
    const a = $('a');
    for (const li of Array.from(a.children).reverse()) a.appendChild(li);
    record.takeFullSnapshot(true);
    await settle();
    expect(replay(events)).toBe(
      expectedFor({
        ...OPTS,
      }),
    );
  });

  it('carries the subtree when a sliced checkout starts while a decided move waits (coalesced batch)', async () => {
    page(30);
    start({
      sliceSnapshot: { budgetMs: 0, maxDurationMs: 600_000 },
      mutationStorm: { snapshot: false, coalesce: { nodesPerSecond: 0 } },
    });
    await settle();
    $('b').appendChild(document.createElement('hr')); // the first callback of a burst is emitted at once
    await flush();
    const a = $('a');
    for (const li of Array.from(a.children).reverse()) a.appendChild(li);
    await Promise.resolve(); // decided in the observer callback, held by coalescing
    record.takeFullSnapshot(true); // the pass leaves the held moves, with their subtrees, to the batch
    $('i5').querySelector('u')!.textContent = 'during the pass';
    await settle();
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  async function scenario(
    seed: number,
    extra: Record<string, unknown>,
    marks: boolean,
    checkouts: boolean,
  ) {
    const r = rng(seed);
    page(12);
    start(extra);
    await settle();
    const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
    let fresh = 3000;
    for (let round = 0; round < 4; round++) {
      const ops = 1 + Math.floor(r() * 8);
      for (let k = 0; k < ops; k++) {
        const a = $('a');
        const b = $('b');
        const c = $('c');
        const lists = [a, a, a, b, c];
        const from = pick(lists);
        const kids = Array.from(from.children);
        if (!kids.length) continue;
        const li = pick(kids) as HTMLElement;
        const x = r();
        if (x < 0.4) {
          // reorder within the parent
          const ref = pick([...Array.from(from.children), null]);
          if (ref !== li) from.insertBefore(li, ref);
        } else if (x < 0.47) {
          const to = pick([a, b, c].filter((l) => l !== from));
          to.insertBefore(li, pick([...Array.from(to.children), null]));
        } else if (x < 0.52) li.remove();
        else if (x < 0.6) {
          const t = document.createElement('template');
          t.innerHTML = item(fresh++);
          from.insertBefore(t.content, pick([...kids, null]));
        } else if (x < 0.67) li.querySelector('u')!.textContent = 'chg' + k;
        else if (x < 0.73)
          li.classList.toggle(pick(marks ? ['mk', 'blk', 'zz'] : ['zz', 'yy']));
        else if (x < 0.76) li.setAttribute('title', 't' + k + round);
        else if (x < 0.78) li.querySelector('span')?.remove();
        else if (x < 0.83) {
          const s = document.createElement('em');
          s.textContent = 'new' + k;
          li.appendChild(s);
        } else if (x < 0.87) {
          // the container of a list moves: its items move with it
          const box = $('box');
          box.parentNode!.insertBefore(box, pick([a, b, null]));
        } else if (x < 0.9 && marks) {
          $('box').classList.toggle(pick(['mk', 'blk']));
        } else if (x < 0.93 && checkouts) {
          record.takeFullSnapshot(true);
        } else {
          // out and back in
          const p = li.parentNode!;
          const nx = li.nextSibling;
          li.remove();
          p.insertBefore(li, pick([nx, p.firstChild, null]));
        }
        if (r() < 0.15) await flush();
      }
      await settle();
    }
    await settle();
  }

  const variants: Array<[string, Record<string, unknown>]> = [
    ['', {}],
    [' sliced', { sliceMutations: { budgetMs: 0 } }],
    [
      ' sliced, sliced checkouts',
      {
        sliceMutations: { budgetMs: 0 },
        sliceSnapshot: { budgetMs: 0, maxDurationMs: 600_000 },
      },
    ],
    [' coalesced', { mutationStorm: { snapshot: false } }],
    // P29: the defaults (no move in place), whose synchronous checkouts once repeated a node moved in their task
    [' no move in place', { moveInPlace: false }],
    [
      ' coalesced, no move in place',
      { moveInPlace: false, mutationStorm: { snapshot: false } },
    ],
  ];
  for (const [name, extra] of variants)
    for (
      let seed = 1;
      seed <= (extra.moveInPlace === false ? 300 : 200);
      seed++
    )
      it(`fuzz: replays the live page, seed ${seed}${name}`, async () => {
        await scenario(seed, extra, false, true);
        expect(replay(events, true)).toBe(expectedFor(OPTS));
      });

  // Under masks and blocks toggled on the moved elements and their ancestors, the replay can differ from the live page
  // (upstream does not re-mask text already sent when an ancestor becomes masked) and from a recording without the
  // option (an ordinary move re-serializes the subtree under the rules of then). Privacy: a move in place sends
  // nothing about the subtree, so every string the recording sends is also sent without the option.
  const strings = (evs: eventWithTime[]) => {
    const out = new Set<string>();
    for (const e of evs)
      for (const m of JSON.stringify(e.data).matchAll(/"((?:[^"\\]|\\.)*)"/g))
        out.add(m[1]);
    return out;
  };
  for (const [name, extra] of variants.slice(0, 2))
    for (let seed = 1; seed <= 60; seed++)
      it(`fuzz with masks and blocks: sends nothing an ordinary move would not, seed ${seed}${name}`, async () => {
        await scenario(seed, extra, true, false);
        const fast = strings(events);
        stop?.();
        stop = undefined;
        await scenario(seed, { ...extra, moveInPlace: false }, true, false);
        const base = strings(events);
        expect([...fast].filter((x) => !base.has(x))).toEqual([]);
      });
});

describe('moves in place: review of the SDK vendoring of P13-P16 (P17)', () => {
  it('decides each move once per batch, not once per part of a sliced emit', async () => {
    const n = 400;
    document.body.innerHTML = `<ul id="a">${Array.from(
      { length: n },
      (_, i) => `<li data-k="${i}"><span>item ${i}</span></li>`,
    ).join('')}</ul>`;
    let reads = 0;
    start({
      sliceMutations: { budgetMs: 0 },
      maskAttributeFn: (key: string, value: string) => {
        if (key === 'data-k') reads++;
        return value;
      },
    });
    await settle();
    expect(reads).toBe(n);
    const a = $('a');
    // a first move: the recorder's one-time setup (an untainted prototype, read through an iframe it adds and removes:
    // two records, which make the moves be decided again) happens here, not in the batch measured below
    a.appendChild(a.firstElementChild!);
    await settle();
    const atSnapshot = reads;
    const before = muts().length;
    for (const li of Array.from(a.children).reverse()) a.appendChild(li);
    for (
      let i = 0;
      i < 400 &&
      muts()
        .slice(before)
        .reduce((k, m) => k + m.adds.length, 0) < n;
      i++
    )
      await flush();
    await settle();
    const m = muts().slice(before);
    expect(m.length).toBeGreaterThan(1); // sliced: several parts
    expect(m.reduce((k, x) => k + x.adds.length, 0)).toBe(n);
    expect(m.reduce((k, x) => k + x.removes.length, 0)).toBe(0); // all in place
    // one probe per move (before: every part probed every move left)
    expect(reads - atSnapshot).toBe(n);
    expect(replay(events)).toBe(expectedFor(OPTS));
  });

  // P29: a change made in the task that takes a checkout is not delivered to the observer yet. The snapshot is of the
  // page as it is (the node already under its new parent); recorded after it, the move was a removal naming the old
  // parent, which the replayer only unmaps, and an add: the node twice. The strict oracle replays as the replayer does
  // (the lenient one removed the node wherever it was). The move goes from a later list into an earlier one, so that it
  // is the sliced pass's own first slice (`budgetMs: 0`: about `ul#a`) that serialized it before the record came.
  const checkoutOpts: Array<[string, Record<string, unknown>]> = [
    ['sliced', { sliceSnapshot: { budgetMs: 0, maxDurationMs: 600_000 } }],
    [
      'sliced, no move in place',
      { sliceSnapshot: { budgetMs: 0 }, moveInPlace: false },
    ],
    ['synchronous', {}],
    ['synchronous, no move in place', { moveInPlace: false }],
    [
      'synchronous, coalesced, no move in place',
      {
        moveInPlace: false,
        mutationStorm: { snapshot: false, coalesce: { nodesPerSecond: 0 } },
      },
    ],
  ];
  for (const [name, extra] of checkoutOpts)
    it(`a move made in the task of a checkout is not recorded again after it (${name})`, async () => {
      page(6);
      start({ ...extra });
      await settle();
      $('a').insertBefore($('i2001'), $('i1')); // from a later list into an earlier one
      $('c').insertBefore($('i0'), $('i2002')); // and the other way
      $('a').appendChild($('i3')); // within one parent
      record.takeFullSnapshot(true);
      await settle();
      expect(replay(events, true)).toBe(expectedFor(OPTS));
    });

  // a coalesced batch held across a synchronous checkout (the snapshot covers it; sent after it, it repeated the node)
  it('a coalesced batch held when a synchronous checkout is taken is covered by it', async () => {
    page(6);
    start({
      moveInPlace: false,
      mutationStorm: { snapshot: false, coalesce: { nodesPerSecond: 0 } },
    });
    await settle();
    $('b').appendChild(document.createElement('hr'));
    await flush();
    $('c').insertBefore($('i0'), $('i2001'));
    await Promise.resolve();
    record.takeFullSnapshot(true);
    await settle();
    expect(replay(events, true)).toBe(expectedFor(OPTS));
  });

  // review of P29: the drain runs the page's mask functions; one that throws must not leave the buffers locked
  it('a mask function that throws while a synchronous checkout drains is reported, and recording goes on', async () => {
    page(6);
    const errors: unknown[] = [];
    start({
      moveInPlace: false,
      errorHandler: (e: unknown) => {
        errors.push(e);
        return true;
      },
      maskTextFn: (v: string) => {
        if (v === 'boom' && !errors.length) throw new Error('mask'); // the drain's call only
        return v.replace(/\S/g, '*');
      },
    });
    await settle();
    $('i0').querySelector('span')!.firstChild!.textContent = 'boom';
    expect(() => record.takeFullSnapshot(true)).not.toThrow();
    await settle();
    expect(errors.length).toBeGreaterThan(0);
    // recording was not left locked: a later change is recorded
    $('i1').querySelector('u')!.textContent = 'later';
    await settle();
    expect(JSON.stringify(events.slice(-3))).toContain('later');
  });
});
