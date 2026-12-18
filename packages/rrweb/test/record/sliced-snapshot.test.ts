/**
 * @vitest-environment jsdom
 */
// Bugsee P11 (bugsee-javascript#484): a full snapshot serialized in slices across tasks. The page may change between
// slices; the result must still replay exactly (recorded events rebuilt == an independent snapshot of the live page),
// no node may be serialized twice, nothing may come between the snapshot's Meta and FullSnapshot, and the snapshot must
// be masked and blocked as of its EMISSION (option (b) of #484): text that is masked or blocked when the FullSnapshot is
// emitted never appears in it, even if it was serialized before its mask or block mark appeared.
import { afterEach, describe, expect, it } from 'vitest';
import {
  EventType,
  IncrementalSource,
  type eventWithTime,
  type serializedNodeWithId,
} from '@rrweb/types';
import { _isBlockedElement, needMaskingText } from 'rrweb-snapshot';
import { record } from '../../src';
import { expected as expectedFor, replay } from './replay-oracle';

const OPTS = {
  maskTextClass: 'mk',
  blockSelector: '.blk',
};
const expected = (opts: object = OPTS) => expectedFor(opts);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

let events: eventWithTime[] = [];
let stop: (() => void) | undefined;
// the live page's masked/blocked tokens at the moment the FullSnapshot was emitted
let hiddenAtEmission: string[] = [];

afterEach(() => {
  stop?.();
  stop = undefined;
  document.body.innerHTML = '';
});

const full = () => events.filter((e) => e.type === EventType.FullSnapshot);

function hiddenTokens(opts: {
  maskTextClass: string;
  maskTextSelector?: string;
  blockSelector: string;
}): string[] {
  const out: string[] = [];
  const walker = document.createTreeWalker(document.body, 4 /* text */);
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    const text = t.textContent ?? '';
    if (!/w\d+x/.test(text)) continue;
    let blocked = false;
    for (let el = t.parentElement; el; el = el.parentElement)
      if (_isBlockedElement(el, 'rr-block', opts.blockSelector, null))
        blocked = true;
    if (
      blocked ||
      needMaskingText(t, opts.maskTextClass, opts.maskTextSelector ?? null)
    )
      out.push(...(text.match(/w\d+x/g) ?? []));
  }
  return out;
}

function start(
  slice: { budgetMs?: number; maxDurationMs?: number } | undefined,
  opts: {
    maskTextClass: string;
    maskTextSelector?: string;
    blockSelector: string;
  } = OPTS,
) {
  events = [];
  hiddenAtEmission = [];
  stop = record({
    emit: (e) => {
      if (e.type === EventType.FullSnapshot)
        hiddenAtEmission = hiddenTokens(opts);
      events.push(e);
    },
    ...opts,
    ...(slice ? { sliceSnapshot: slice } : {}),
  });
}

async function untilSnapshot() {
  for (let i = 0; i < 2000 && full().length === 0; i++) await tick();
  expect(full()).toHaveLength(1);
  await tick(); // the mutations released after it
}

let token = 0;
const tok = () => `w${token++}x`;

function page(sections: number, rows: number) {
  const parts: string[] = [];
  for (let s = 0; s < sections; s++) {
    const r: string[] = [];
    for (let i = 0; i < rows; i++)
      r.push(`<p id="p${s}-${i}"><span>${tok()}</span> ${tok()}</p>`);
    parts.push(`<section id="s${s}">${r.join('')}</section>`);
  }
  document.body.innerHTML = parts.join('');
}

function ids(node: serializedNodeWithId, out: number[] = []): number[] {
  out.push(node.id);
  for (const c of (node as { childNodes?: serializedNodeWithId[] })
    .childNodes ?? [])
    ids(c, out);
  return out;
}

function expectNotInSnapshot(tokens: string[]) {
  const text = JSON.stringify(full()[0]);
  for (const t of tokens) expect(text).not.toContain(t);
}

describe('sliced full snapshot', () => {
  it('is off by default: the snapshot is synchronous', () => {
    page(2, 20);
    start(undefined);
    expect(full()).toHaveLength(1);
  });

  it('runs across tasks and replays exactly', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    expect(full()).toHaveLength(0); // not done in the first task
    await untilSnapshot();
    expect(replay(events)).toBe(expected());
  });

  it('holds other events back until the snapshot is emitted', async () => {
    page(4, 50);
    document.body.insertAdjacentHTML('afterbegin', '<input id="in">');
    start({ budgetMs: 0 });
    const input = document.getElementById('in') as HTMLInputElement;
    input.value = 'typed';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await untilSnapshot();
    const types = events.map((e) => e.type);
    expect(types.indexOf(EventType.FullSnapshot)).toBe(
      types.indexOf(EventType.Meta) + 1,
    );
    const inputAt = events.findIndex(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Input,
    );
    expect(inputAt).toBeGreaterThan(types.indexOf(EventType.FullSnapshot));
  });

  it('masks text whose mask mark appeared after it was serialized', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    await tick();
    await tick(); // some slices done: the first section is serialized
    document.getElementById('s0')!.classList.add('mk');
    await untilSnapshot();
    expect(hiddenAtEmission.length).toBeGreaterThan(0);
    expectNotInSnapshot(hiddenAtEmission);
    expect(replay(events)).toBe(expected());
  });

  it('turns an element blocked after it was serialized into a placeholder, and records nothing under it later', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    await tick();
    await tick();
    document.getElementById('s0')!.classList.add('blk');
    await untilSnapshot();
    expectNotInSnapshot(hiddenAtEmission);
    const later = tok();
    document.querySelector('#p0-1 span')!.textContent = later; // inside the now-blocked section
    await tick();
    expect(JSON.stringify(events)).not.toContain(later);
    expect(replay(events)).toBe(expected());
  });

  it('re-checks the whole tree when a selector depends on siblings', async () => {
    const opts = { ...OPTS, maskTextSelector: '.mk ~ p' };
    page(4, 50);
    start({ budgetMs: 0 }, opts);
    await tick();
    await tick();
    document.getElementById('p0-0')!.classList.add('mk'); // masks its later siblings, already serialized
    await untilSnapshot();
    expect(hiddenAtEmission.length).toBeGreaterThan(0);
    expectNotInSnapshot(hiddenAtEmission);
    expect(replay(events)).toBe(expected(opts));
  });

  it('serializes a node added during the pass once: the mutation places it, the snapshot does not', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    const late = document.createElement('p');
    late.textContent = 'late';
    document.getElementById('s3')!.appendChild(late); // a region not serialized yet
    await untilSnapshot();
    const { mirror } = record;
    const id = mirror.getId(late);
    const inSnapshot = ids(
      (full()[0] as { data: { node: serializedNodeWithId } }).data.node,
    ).filter((x) => x === id).length;
    const inAdds = events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.Mutation,
      )
      .flatMap(
        (e) => (e.data as { adds: Array<{ node: { id: number } }> }).adds,
      )
      .filter((a) => a.node.id === id).length;
    expect([inSnapshot, inAdds]).toEqual([0, 1]);
    expect(replay(events)).toBe(expected());
  });

  it('does not serialize what was removed before the pass reached it', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    const s3 = document.getElementById('s3')!;
    const gone = (s3.textContent ?? '').match(/w\d+x/g)!;
    await tick();
    s3.remove(); // its rows were not reached yet (but the section may already be a continuation)
    await untilSnapshot();
    expectNotInSnapshot(gone);
    expect(replay(events)).toBe(expected());
  });

  it('masks or blocks a node serialized in place and then moved under an existing mark', async () => {
    page(4, 50);
    document.getElementById('s3')!.classList.add('mk');
    document.getElementById('s2')!.classList.add('blk');
    start({ budgetMs: 0 });
    await tick();
    await tick(); // the first section is serialized
    document
      .getElementById('s3')!
      .appendChild(document.getElementById('p0-0')!);
    document
      .getElementById('s2')!
      .appendChild(document.getElementById('p0-1')!);
    await untilSnapshot();
    expect(hiddenAtEmission.length).toBeGreaterThan(0);
    expectNotInSnapshot(hiddenAtEmission);
    expect(replay(events)).toBe(expected());
  });

  it('drops what is left of an element removed while the pass was inside it', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    const s3 = document.getElementById('s3')!;
    const { mirror } = record;
    for (
      let i = 0;
      i < 2000 && !mirror.hasNode(document.getElementById('p3-0')!);
      i++
    )
      await tick();
    expect(mirror.hasNode(document.getElementById('p3-49')!)).toBe(false); // inside it
    const rest = (document.getElementById('p3-49')!.textContent ?? '').match(
      /w\d+x/g,
    )!;
    s3.remove();
    await untilSnapshot();
    expectNotInSnapshot(rest);
    expect(replay(events)).toBe(expected());
  });

  for (const [label, opts] of [
    ['', OPTS],
    [' (whole-tree re-check)', { ...OPTS, maskTextSelector: '.mk ~ p' }],
  ] as const) {
    it(`strips a serialized node moved into a blocked element inserted during the pass${label}`, async () => {
      page(4, 50);
      start({ budgetMs: 0 }, opts);
      await tick();
      await tick(); // the first section is serialized
      const box = document.createElement('div');
      box.className = 'blk';
      document.getElementById('s3')!.appendChild(box);
      const moved = document.getElementById('p0-0')!;
      const hidden = (moved.textContent ?? '').match(/w\d+x/g)!;
      box.appendChild(moved);
      await untilSnapshot();
      expectNotInSnapshot(hidden);
      expect(replay(events)).toBe(expected(opts));
    });
  }

  it('completes at once when recording stops', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    expect(full()).toHaveLength(0);
    stop!();
    stop = undefined;
    expect(full()).toHaveLength(1);
    const n = events.length;
    await tick();
    await tick();
    expect(events.length).toBe(n);
  });

  it('completes at once after maxDurationMs', async () => {
    page(4, 50);
    start({ budgetMs: 0, maxDurationMs: 0 });
    expect(full()).toHaveLength(0);
    await tick();
    await tick();
    expect(full()).toHaveLength(1);
  });

  it('takes no second snapshot while one is in progress', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    record.takeFullSnapshot(true);
    await untilSnapshot();
    expect(events.filter((e) => e.type === EventType.Meta)).toHaveLength(1);
  });
});

describe('random changes while the snapshot is sliced', () => {
  function mulberry32(seed: number) {
    return () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  for (const [name, opts] of [
    ['local selectors', OPTS],
    ['sibling selector', { ...OPTS, maskTextSelector: '.mk + p' }],
  ] as const) {
    it(name, async () => {
      let slices = 0;
      for (let seed = 1; seed <= 15; seed++) {
        const rand = mulberry32(seed * 6151);
        page(5, 30);
        if (rand() < 0.5) document.getElementById('s4')!.classList.add('mk');
        if (rand() < 0.5) document.getElementById('s3')!.classList.add('blk');
        start({ budgetMs: 0 }, opts);
        const els = () =>
          Array.from(document.body.querySelectorAll('section, p, span'));
        let steps = 0;
        while (full().length === 0 && steps < 400) {
          steps++;
          const all = els();
          const pick = () => all[Math.floor(rand() * all.length)];
          const op = rand();
          const a = pick();
          if (!a) break;
          if (op < 0.2) {
            const p = document.createElement('p');
            p.innerHTML = `<span>${tok()}</span>${tok()}`;
            (a.closest('section') ?? document.body).insertBefore(
              p,
              rand() < 0.5 ? a.closest('section')?.firstChild ?? null : null,
            );
          } else if (op < 0.32) {
            if (a.tagName !== 'SECTION') a.remove();
          } else if (op < 0.47) {
            const b = pick(); // a move, possibly from a serialized region into an unserialized one
            const target = b?.closest('section');
            if (target && !a.contains(target) && a.tagName === 'P')
              target.appendChild(a);
          } else if (op < 0.6) {
            const span =
              a.querySelector('span') ?? (a.tagName === 'SPAN' ? a : null);
            if (span) span.textContent = tok();
          } else if (op < 0.75) {
            // only added: a mark removed after serialization leaves the replay masked, by design (only tightens)
            a.classList.add('mk');
          } else if (op < 0.85) {
            a.classList.add('blk');
          } else {
            a.setAttribute('data-x', tok());
          }
          if (rand() < 0.7) {
            await tick();
            slices++;
          }
        }
        await untilSnapshot();
        const snapshotIds = ids(
          (full()[0] as { data: { node: serializedNodeWithId } }).data.node,
        );
        expect(new Set(snapshotIds).size).toBe(snapshotIds.length); // nothing serialized twice
        expectNotInSnapshot(hiddenAtEmission);
        expect(replay(events)).toBe(expected(opts));
        stop?.();
        stop = undefined;
      }
      expect(slices).toBeGreaterThan(15); // changes really happened between slices
    });
  }
});
