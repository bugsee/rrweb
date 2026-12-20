/**
 * @vitest-environment jsdom
 */
// Bugsee P11 (bugsee-javascript#484): a full snapshot serialized in slices across tasks. The page may change between
// slices; the result must still replay exactly (recorded events rebuilt == an independent snapshot of the live page),
// no node may be serialized twice, nothing may come between the snapshot's Meta and FullSnapshot, and the snapshot must
// be masked and blocked as of its EMISSION (option (b) of #484): text that is masked or blocked when the FullSnapshot is
// emitted never appears in it, even if it was serialized before its mask or block mark appeared.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EventType,
  IncrementalSource,
  type eventWithTime,
  type serializedNodeWithId,
} from '@rrweb/types';
import {
  _isBlockedElement,
  createMirror,
  currentRuleRoots,
  hasNonLocalSelectors,
  hasStateSelectors,
  needMaskingText,
  revalidateSerialized,
  snapshot,
} from 'rrweb-snapshot';
import { record } from '../../src';
import { expected as expectedFor, replay } from './replay-oracle';

const OPTS = {
  maskTextClass: 'mk',
  blockSelector: '.blk',
};
const expected = (opts: object = OPTS) => expectedFor(opts);

// A controllable scheduler: the recorder yields with `scheduler.yield()`, and each `tick()` lets exactly one slice run
// (then a task, for observer callbacks), so what a test sees between slices does not depend on timing.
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
const tick = async () => {
  resolvers.shift()?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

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

type Opts = {
  maskTextClass: string;
  maskTextSelector?: string;
  blockSelector: string;
} & Record<string, unknown>;

function start(
  slice: { budgetMs?: number; maxDurationMs?: number } | undefined,
  opts: Opts = OPTS,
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

/**
 * Wait until the pass has serialized `target` (default: the last text of the first section) while the snapshot is
 * not emitted yet: a change made then is one the pass must re-apply, not one it sees when it gets there.
 */
async function untilSerialized(
  target: Node = document.querySelector('#p0-49 span')!.firstChild!,
) {
  for (let i = 0; i < 2000 && !record.mirror.hasNode(target); i++) await tick();
  expect(record.mirror.hasNode(target)).toBe(true);
  expect(full()).toHaveLength(0);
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
    await untilSerialized(); // the whole first section is serialized, the snapshot is not out yet
    document.getElementById('s0')!.classList.add('mk');
    await untilSnapshot();
    expect(hiddenAtEmission.length).toBeGreaterThan(0);
    expectNotInSnapshot(hiddenAtEmission);
    expect(replay(events)).toBe(expected());
  });

  it('turns an element blocked after it was serialized into a placeholder, and records nothing under it later', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    await untilSerialized(); // the whole first section is serialized, the snapshot is not out yet
    document.getElementById('s0')!.classList.add('blk');
    await untilSnapshot();
    expectNotInSnapshot(hiddenAtEmission);
    const later = tok();
    document.querySelector('#p0-1 span')!.textContent = later; // inside the now-blocked section
    await tick();
    expect(JSON.stringify(events)).not.toContain(later);
    expect(replay(events)).toBe(expected());
  });

  it('records the content of an element whose block was lifted after it was serialized as a placeholder (P28)', async () => {
    page(4, 50);
    document.getElementById('s0')!.classList.add('blk');
    const hidden = document.getElementById('s0')!.textContent!;
    start({ budgetMs: 0 });
    await untilSerialized(document.getElementById('s0')!);
    document.getElementById('s0')!.classList.remove('blk');
    await untilSnapshot();
    expect(JSON.stringify(full()[0])).not.toContain('w0x');
    await tick();
    expect(JSON.stringify(events)).toContain(hidden.match(/w\d+x/)![0]);
    expect(replay(events)).toBe(expected());
  });

  it('records a click on a node the pass had not serialized yet with the id the node has once it did (P28)', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    const target = document.getElementById('p3-49')!;
    expect(record.mirror.hasNode(target)).toBe(false);
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await untilSnapshot();
    await tick();
    const clicks = events.filter(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.MouseInteraction,
    );
    expect(clicks.length).toBeGreaterThan(0);
    const click = clicks[clicks.length - 1].data as { id: number };
    expect(click.id).toBe(record.mirror.getId(target));
    expect(click.id).not.toBe(-1);
  });

  it('records clicks on nodes the pass had and had not serialized yet in their order, and drops an input the snapshot has (P28)', async () => {
    page(4, 50);
    document
      .getElementById('s3')!
      .insertAdjacentHTML('beforeend', '<input id="in3" type="text">');
    start({ budgetMs: 0 });
    const early = document.getElementById('p0-0')!; // serialized first
    const late = document.getElementById('p3-49')!;
    expect(record.mirror.hasNode(early)).toBe(true);
    early.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    late.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    // a change made during the pass: its mutation is emitted when the pass unlocks, before the held events are released
    document.getElementById('s0')!.appendChild(document.createElement('i'));
    const input = document.getElementById('in3') as HTMLInputElement;
    input.value = 'typed';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await untilSnapshot();
    await tick();
    const ids = events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          (e.data.source === IncrementalSource.MouseInteraction ||
            e.data.source === IncrementalSource.Input),
      )
      .map((e) => (e.data as { id: number }).id);
    expect(ids).not.toContain(-1);
    expect(ids).toContain(record.mirror.getId(late));
    expect(ids).toContain(record.mirror.getId(early));
    // an input on a node not serialized yet is not recorded: the snapshot has the value
    expect(ids).not.toContain(record.mirror.getId(input));
    expect(JSON.stringify(full()[0])).toContain('typed');
    // the clicks keep their order (the early one was held with the pass's events, the late one waited for its id)
    expect(ids.indexOf(record.mirror.getId(early))).toBeLessThan(
      ids.indexOf(record.mirror.getId(late)),
    );
  });

  it('keeps a click on an unserialized node for a pass that outlasts the await deadline (P28)', async () => {
    page(4, 50);
    start({ budgetMs: 0, maxDurationMs: 10000 });
    const late = document.getElementById('p3-49')!;
    late.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 1300)); // past AWAIT_MS, the pass stalled
    expect(full()).toHaveLength(0);
    await untilSnapshot();
    await tick();
    const ids = events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.MouseInteraction,
      )
      .map((e) => (e.data as { id: number }).id);
    expect(ids).toEqual([record.mirror.getId(late)]);
  });

  it('re-checks the whole tree when a selector depends on siblings', async () => {
    const opts = { ...OPTS, maskTextSelector: '.mk ~ p' };
    page(4, 50);
    start({ budgetMs: 0 }, opts);
    await untilSerialized(); // the whole first section is serialized, the snapshot is not out yet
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
    await untilSerialized(); // the whole first section is serialized, the snapshot is not out yet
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
      await untilSerialized(); // the whole first section is serialized, the snapshot is not out yet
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

describe('sliced full snapshot: review findings (PR #11)', () => {
  const after = (type: EventType, from = 0) =>
    events.slice(from).filter((e) => e.type === type);

  it('progresses through a wide child list at any budget', async () => {
    const items: string[] = [];
    for (let i = 0; i < 3000; i++) items.push(`<i>${i}</i>`);
    document.body.innerHTML = `<div id="wide">${items.join('')}</div>`;
    start({ budgetMs: 0, maxDurationMs: 600_000 }); // the cap must not be what finishes it
    let slices = 0;
    while (full().length === 0 && slices < 1000) {
      await tick();
      slices++;
    }
    expect(full()).toHaveLength(1);
    expect(slices).toBeGreaterThan(5);
    expect(replay(events)).toBe(expected());
  });

  it('re-checks a selector that follows browser state, with no mutation at all', async () => {
    // `:checked` follows the property, which changes with no record (jsdom has no `:focus-within`, the same case)
    const opts = { ...OPTS, blockSelector: '.blk, input:checked' };
    page(4, 50);
    document
      .getElementById('p0-0')!
      .insertAdjacentHTML(
        'beforeend',
        '<input type="checkbox" id="c" value="secret-v" title="secret-t">',
      );
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    const box = document.getElementById('c') as HTMLInputElement;
    box.checked = true; // blocked now; no record says so
    expect(box.hasAttribute('checked')).toBe(false);
    await untilSnapshot();
    expectNotInSnapshot(['secret-v', 'secret-t']);
  });

  it('keeps no attributes of an element hidden only by a blocked ancestor', async () => {
    page(4, 50);
    document.getElementById('p0-0')!.setAttribute('title', 'secret-title');
    document.getElementById('s2')!.classList.add('blk');
    start({ budgetMs: 0 });
    await untilSerialized();
    document
      .getElementById('s2')!
      .appendChild(document.getElementById('p0-0')!);
    await untilSnapshot();
    expect(JSON.stringify(events)).not.toContain('secret-title');
    expect(replay(events)).toBe(expected());
  });

  it('never unmasks an input value whose opt-out matches only after it was serialized', async () => {
    const opts = {
      ...OPTS,
      maskAllInputs: true,
      unmaskInputSelector: '.public',
    };
    page(4, 50);
    document
      .getElementById('p0-0')!
      .insertAdjacentHTML('beforeend', '<input id="v" value="secret-value">');
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    document.getElementById('v')!.classList.add('public');
    await untilSnapshot();
    expectNotInSnapshot(['secret-value']);
  });

  it('masks text a mutation captured during the pass if it needs masking when emitted', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    await untilSerialized();
    const secret = tok();
    (document.querySelector('#p0-3 span')!.firstChild as Text).data = secret; // a characterData record, captured clear
    await tick(); // delivered to the (held) buffer
    expect(full()).toHaveLength(0);
    document.getElementById('s0')!.classList.add('mk');
    await untilSnapshot();
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(replay(events)).toBe(expected());
  });

  it('drops a held event about a node blocked before the snapshot is emitted', async () => {
    page(4, 50);
    document
      .getElementById('p0-0')!
      .insertAdjacentHTML('beforeend', '<input id="in">');
    start({ budgetMs: 0 });
    await untilSerialized();
    const input = document.getElementById('in') as HTMLInputElement;
    input.value = 'typed-secret';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('s0')!.classList.add('blk');
    await untilSnapshot();
    expect(JSON.stringify(events)).not.toContain('typed-secret');
  });

  it('does not replay a stylesheet edit the snapshot already holds', async () => {
    page(4, 50);
    document
      .getElementById('s3')!
      .insertAdjacentHTML(
        'beforeend',
        '<style id="st">.a { color: red; }</style>',
      );
    start({ budgetMs: 0 });
    await untilSnapshot();
    const from = events.length;
    record.takeFullSnapshot(true); // a checkout: the style element has an id from the first snapshot
    const sheet = (document.getElementById('st') as HTMLStyleElement).sheet!;
    sheet.insertRule('.b { color: blue; }', 1); // before the pass reaches it
    for (
      let i = 0;
      i < 2000 && after(EventType.FullSnapshot, from).length === 0;
      i++
    )
      await tick();
    await tick();
    const later = events.slice(from);
    expect(JSON.stringify(after(EventType.FullSnapshot, from))).toContain('.b');
    expect(
      later.filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.StyleSheetRule,
      ),
    ).toHaveLength(0);
  });

  it('applies a change made in the same task as stop', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    await untilSerialized();
    const hidden = (document.getElementById('s0')!.textContent ?? '').match(
      /w\d+x/g,
    )!;
    document.getElementById('s0')!.classList.add('mk');
    stop!(); // no observer callback ran for the class change yet
    stop = undefined;
    expect(full()).toHaveLength(1);
    expectNotInSnapshot(hidden);
  });

  it('tears down on stop even if completing the pass fails, and emits nothing after', async () => {
    let fail = false;
    page(4, 50);
    events = [];
    stop = record({
      emit: (e) => events.push(e),
      ...OPTS,
      maskTextFn: (t: string) => {
        if (fail) throw new Error('mask failed');
        return t.replace(/\S/g, '*');
      },
      sliceSnapshot: { budgetMs: 0 },
    });
    await untilSerialized();
    document.getElementById('s0')!.classList.add('mk'); // the re-check calls maskTextFn
    fail = true;
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      expect(() => stop!()).not.toThrow();
    } finally {
      console.warn = warn;
    }
    stop = undefined;
    const n = events.length;
    document.body.appendChild(document.createElement('p'));
    await tick();
    await tick();
    expect(events.length).toBe(n);
  });

  it('after a failed pass, emits nothing against the unpublished baseline, and the next checkout works', async () => {
    let fail = false;
    page(4, 50);
    events = [];
    stop = record({
      emit: (e) => events.push(e),
      ...OPTS,
      maskTextFn: (t: string) => {
        if (fail) throw new Error('mask failed');
        return t.replace(/\S/g, '*');
      },
      errorHandler: () => true, // the failure inside a slice task is reported here
      sliceSnapshot: { budgetMs: 0 },
    });
    await untilSerialized();
    document.getElementById('s0')!.classList.add('mk');
    document.getElementById('s1')!.appendChild(document.createElement('b'));
    fail = true;
    for (let i = 0; i < 200; i++) await tick();
    expect(full()).toHaveLength(0);
    expect(
      events.filter((e) => e.type === EventType.IncrementalSnapshot),
    ).toHaveLength(0);
    fail = false;
    record.takeFullSnapshot(true);
    for (let i = 0; i < 2000 && full().length === 0; i++) await tick();
    expect(full()).toHaveLength(1);
  });

  it('takes no checkout while a pass delivers what it held, nor after stop', async () => {
    page(4, 50);
    document.body.insertAdjacentHTML('afterbegin', '<input id="in">');
    events = [];
    stop = record({
      emit: (e) => events.push(e),
      ...OPTS,
      checkoutEveryNth: 1,
      sliceSnapshot: { budgetMs: 0 },
    });
    const input = document.getElementById('in') as HTMLInputElement;
    input.value = 'x';
    input.dispatchEvent(new Event('input', { bubbles: true })); // held: its release reaches the count
    stop();
    stop = undefined;
    for (let i = 0; i < 50; i++) await tick();
    expect(events.filter((e) => e.type === EventType.Meta)).toHaveLength(1);
    expect(full()).toHaveLength(1);
  });

  it('defers a checkout that held events ask for until the pass has settled', async () => {
    page(4, 50);
    document.body.insertAdjacentHTML('afterbegin', '<input id="in">');
    events = [];
    stop = record({
      emit: (e) => events.push(e),
      ...OPTS,
      checkoutEveryNth: 2,
      sliceSnapshot: { budgetMs: 0 },
    });
    const input = document.getElementById('in') as HTMLInputElement;
    for (const v of ['a', 'ab', 'abc']) {
      input.value = v;
      input.dispatchEvent(new Event('input', { bubbles: true })); // held: their release reaches the count
    }
    await untilSnapshot();
    for (let i = 0; i < 5; i++) await tick();
    expect(events.filter((e) => e.type === EventType.Meta)).toHaveLength(1); // none started while delivering
    input.value = 'abcd';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    for (let i = 0; i < 2000 && full().length < 2; i++) await tick();
    expect(events.filter((e) => e.type === EventType.Meta)).toHaveLength(2); // the next event takes it
    expect(full()).toHaveLength(2);
  });

  it('continues when scheduler.yield() rejects', async () => {
    g.scheduler = { yield: () => Promise.reject(new Error('aborted')) };
    page(4, 50);
    start({ budgetMs: 0 });
    await untilSnapshot();
    expect(replay(events)).toBe(expected());
  });

  it('replaces a storm-sized batch made during a pass with a checkout (P9 at unlock)', async () => {
    const opts = {
      ...OPTS,
      mutationStorm: { snapshot: { minNodes: 50, ratio: 0.1 } },
    };
    page(4, 50);
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    const extra: string[] = [];
    for (let i = 0; i < 100; i++) extra.push(`<p><span>${tok()}</span></p>`);
    document
      .getElementById('s0')!
      .insertAdjacentHTML('beforeend', extra.join(''));
    await untilSnapshot();
    // the batch the pass held is a storm: not emitted, a checkout (a second sliced pass) takes its place
    for (let i = 0; i < 2000 && full().length < 2; i++) await tick();
    await tick();
    expect(full()).toHaveLength(2);
    const adds = events.map((e) =>
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.Mutation
        ? e.data.adds.length
        : 0,
    );
    expect(Math.max(0, ...adds)).toBeLessThan(100);
    expect(replay(events)).toBe(expected(opts));
  });
});

describe('sliced full snapshot: second review round (PR #11)', () => {
  it('treats an escaped pseudo-class as browser state', () => {
    expect(hasStateSelectors(['section:\\68 over'])).toBe(true);
    expect(hasStateSelectors(['.a:not(.b) > p:nth-child(2)'])).toBe(false);
    expect(hasStateSelectors(['section:focus-within'])).toBe(true);
  });

  it('drops the captured value of an input emptied after it was serialized', async () => {
    const opts = {
      ...OPTS,
      maskAllInputs: true,
      unmaskInputSelector: '.public',
    };
    page(4, 50);
    document
      .getElementById('p0-0')!
      .insertAdjacentHTML(
        'beforeend',
        '<input id="v" class="public" value="clear-secret">',
      );
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    const input = document.getElementById('v') as HTMLInputElement;
    input.value = '';
    input.classList.remove('public');
    await untilSnapshot();
    expectNotInSnapshot(['clear-secret']);
  });

  it('leaves a node added in the same task as stop to its mutation (one id, one add)', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    await untilSerialized();
    const late = document.createElement('p');
    late.textContent = 'late';
    document.getElementById('s3')!.appendChild(late); // the pass has not reached s3
    stop!();
    stop = undefined;
    const id = record.mirror.getId(late);
    const snapshotIds = ids(
      (full()[0] as { data: { node: serializedNodeWithId } }).data.node,
    );
    expect(new Set(snapshotIds).size).toBe(snapshotIds.length);
    expect(snapshotIds).not.toContain(id);
    const adds = events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.Mutation,
      )
      .flatMap(
        (e) => (e.data as { adds: Array<{ node: { id: number } }> }).adds,
      )
      .filter((a) => a.node.id === id);
    expect(adds).toHaveLength(1);
  });

  it('re-masks a held attribute value whose masking rule applies only at emission', async () => {
    const opts = {
      ...OPTS,
      maskAttributeFn: (key: string, value: string, el: HTMLElement) =>
        key === 'title' && el.closest('.private') ? '***' : value,
    };
    page(4, 50);
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    document.getElementById('p0-2')!.setAttribute('title', 'title-secret'); // captured clear
    await tick();
    document.getElementById('s0')!.classList.add('private');
    await untilSnapshot();
    expect(JSON.stringify(events)).not.toContain('title-secret');
  });

  it('re-masks a held input value attribute whose opt-out was removed', async () => {
    const opts = {
      ...OPTS,
      maskAllInputs: true,
      unmaskInputSelector: '.public',
    };
    page(4, 50);
    document
      .getElementById('p0-0')!
      .insertAdjacentHTML('beforeend', '<input id="v" class="public">');
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    const input = document.getElementById('v')!;
    input.setAttribute('value', 'value-secret'); // captured clear: it is public now
    await tick();
    input.classList.remove('public');
    await untilSnapshot();
    expect(JSON.stringify(events)).not.toContain('value-secret');
  });

  it('re-masks a held input value through a context-sensitive maskAttributeFn', async () => {
    const opts = {
      ...OPTS,
      maskAttributeFn: (key: string, value: string, el: HTMLElement) =>
        key === 'value' && el.closest('.private') ? '***' : value,
    };
    page(4, 50);
    document
      .getElementById('p0-0')!
      .insertAdjacentHTML('beforeend', '<input id="v">');
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    document.getElementById('v')!.setAttribute('value', 'fn-secret'); // captured clear: not private yet
    await tick();
    document.getElementById('s0')!.classList.add('private');
    await untilSnapshot();
    expect(JSON.stringify(events)).not.toContain('fn-secret');
  });

  it('refuses a checkout asked for while its Meta is emitted', async () => {
    page(4, 50);
    events = [];
    let armed = false;
    stop = record({
      emit: (e) => {
        events.push(e);
        if (e.type === EventType.Meta && armed) {
          armed = false;
          record.takeFullSnapshot(true); // from the sink, while the checkout's Meta is emitted
        }
      },
      ...OPTS,
      sliceSnapshot: { budgetMs: 0 },
    });
    await untilSnapshot();
    armed = true;
    record.takeFullSnapshot(true);
    // the Meta of a sliced pass comes at its end, right before its FullSnapshot
    for (let i = 0; i < 2000 && full().length < 2; i++) await tick();
    expect(armed).toBe(false);
    for (let i = 0; i < 20; i++) await tick();
    expect(events.filter((e) => e.type === EventType.Meta)).toHaveLength(2);
    expect(full()).toHaveLength(2);
    expect(replay(events)).toBe(expected());
  });

  it('delivers once and nothing more when the sink stops the recording at the FullSnapshot', async () => {
    page(4, 50);
    document.body.insertAdjacentHTML('afterbegin', '<input id="in">');
    events = [];
    let stopNow: (() => void) | undefined;
    stopNow = record({
      emit: (e) => {
        events.push(e);
        if (e.type === EventType.FullSnapshot) stopNow?.();
      },
      ...OPTS,
      sliceSnapshot: { budgetMs: 0 },
    });
    const input = document.getElementById('in') as HTMLInputElement;
    input.value = 'held';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    for (let i = 0; i < 2000 && full().length === 0; i++) await tick();
    for (let i = 0; i < 20; i++) await tick();
    stopNow = undefined;
    expect(full()).toHaveLength(1);
    expect(events[events.length - 1].type).toBe(EventType.FullSnapshot); // the held input was not sent after stop
  });

  it('after the sink fails to take the FullSnapshot, sends no incremental until a new baseline', async () => {
    page(4, 50);
    events = [];
    let fails = 2; // the pass and the checkout retried at once both fail
    stop = record({
      emit: (e) => {
        if (e.type === EventType.FullSnapshot && fails-- > 0)
          throw new Error('sink failed');
        events.push(e);
      },
      ...OPTS,
      errorHandler: () => true,
      sliceSnapshot: { budgetMs: 0 },
    });
    for (let i = 0; i < 2000 && fails > 0; i++) await tick();
    for (let i = 0; i < 50; i++) await tick();
    expect(fails).toBe(0);
    document.getElementById('s1')!.appendChild(document.createElement('b')); // names the unpublished baseline
    for (let i = 0; i < 20; i++) await tick();
    expect(full()).toHaveLength(0);
    expect(
      events.filter((e) => e.type === EventType.IncrementalSnapshot),
    ).toHaveLength(0);
    record.takeFullSnapshot(true);
    for (let i = 0; i < 2000 && full().length === 0; i++) await tick();
    expect(full()).toHaveLength(1);
    document.getElementById('s2')!.appendChild(document.createElement('i'));
    await tick();
    expect(
      events.filter((e) => e.type === EventType.IncrementalSnapshot).length,
    ).toBeGreaterThan(0); // recorded again
    expect(replay(events)).toBe(expected());
  });

  it('delivers a held event forwarded from a cross-origin iframe, and drops it if the iframe was blocked', async () => {
    for (const blockIt of [false, true]) {
      document.body.innerHTML = '';
      page(4, 50);
      const frame = document.createElement('iframe');
      document.getElementById('p0-0')!.appendChild(frame);
      events = [];
      stop = record({
        emit: (e) => events.push(e),
        ...OPTS,
        recordCrossOriginIframes: true,
        sliceSnapshot: { budgetMs: 0 },
      });
      await untilSerialized();
      const origin = 'https://other.example';
      window.dispatchEvent(
        new MessageEvent('message', {
          origin,
          source: frame.contentWindow,
          data: {
            type: 'rrweb',
            origin,
            isCheckout: false,
            event: {
              type: EventType.IncrementalSnapshot,
              timestamp: Date.now(),
              data: {
                source: IncrementalSource.Input,
                text: 'remote-input',
                isChecked: false,
                id: 5,
              },
            },
          },
        }),
      );
      if (blockIt) frame.classList.add('blk');
      await untilSnapshot();
      expect(JSON.stringify(events).includes('remote-input')).toBe(!blockIt);
      stop?.();
      stop = undefined;
    }
  });
});

describe('sliced full snapshot: third review round (PR #11)', () => {
  const isMutation = (e: eventWithTime) =>
    e.type === EventType.IncrementalSnapshot &&
    e.data.source === IncrementalSource.Mutation;

  it('emits its Meta at the end of the pass, right before its FullSnapshot', async () => {
    page(4, 50);
    start({ budgetMs: 0 });
    await untilSerialized();
    expect(events.filter((e) => e.type === EventType.Meta)).toHaveLength(0);
    await untilSnapshot();
    const types = events.map((e) => e.type);
    expect(types.filter((t) => t === EventType.Meta)).toHaveLength(1);
    expect(types.indexOf(EventType.FullSnapshot)).toBe(
      types.indexOf(EventType.Meta) + 1,
    );
  });

  it('starts no pass after the sink stops the recording at a checkout Meta', async () => {
    page(4, 50);
    events = [];
    let stopAtMeta = false;
    let stopNow: (() => void) | undefined;
    stopNow = record({
      emit: (e) => {
        events.push(e);
        if (e.type === EventType.Meta && stopAtMeta) stopNow?.();
      },
      ...OPTS,
      sliceSnapshot: { budgetMs: 0 },
    });
    await untilSnapshot();
    stopAtMeta = true;
    record.takeFullSnapshot(true);
    for (let i = 0; i < 2000 && full().length < 2; i++) await tick();
    // a Meta is always followed by its FullSnapshot, and nothing comes after the stop
    expect(events.filter((e) => e.type === EventType.Meta)).toHaveLength(2);
    expect(full()).toHaveLength(2);
    const count = events.length;
    document.body.insertAdjacentHTML('beforeend', '<p>after stop</p>');
    for (let i = 0; i < 20; i++) await tick();
    expect(events.length).toBe(count);
    expect(resolvers).toHaveLength(0);
  });

  it('keeps a text redaction made at capture when the mask function would reveal more later', async () => {
    const opts = {
      ...OPTS,
      maskTextSelector: '.m',
      // context-sensitive: under `.partial`, the last four characters are shown
      maskTextFn: (text: string, el: HTMLElement | null) =>
        el?.closest('.partial')
          ? text.replace(/\S(?=\S{4})/g, '*')
          : text.replace(/\S/g, '*'),
    };
    page(4, 50);
    document
      .getElementById('p0-0')!
      .insertAdjacentHTML('beforeend', '<em class="m">card4821</em>');
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    document.getElementById('s0')!.classList.add('partial');
    await untilSnapshot();
    expect(JSON.stringify(full())).not.toContain('4821');
  });

  it('re-checks the object the snapshot holds, not a newer mirror entry for its node', async () => {
    page(4, 50);
    const el = document.getElementById('p0-0')!;
    el.setAttribute('title', 'held-title');
    start({ budgetMs: 0 });
    await untilSerialized();
    // what a stylesheet load does to its link: the mirror gets a new object for the node
    const id = record.mirror.getId(el);
    const meta = record.mirror.getMeta(el)!;
    record.mirror.add(el, { ...JSON.parse(JSON.stringify(meta)), id });
    el.classList.add('blk');
    await untilSnapshot();
    expect(JSON.stringify(full())).not.toContain('held-title');
  });

  it('applies the rule of now to a serialized attribute whose live value no longer shows it (emptied, then marked)', async () => {
    const opts = {
      ...OPTS,
      maskAttributeFn: (key: string, value: string, el: HTMLElement) =>
        key === 'data-x' && el.classList.contains('private')
          ? value.replace(/./g, '*')
          : value,
    };
    page(4, 50);
    const el = document.getElementById('p0-0')!;
    el.setAttribute('data-x', 'early-secret');
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    el.classList.add('private');
    el.setAttribute('data-x', ''); // masks to itself: the live value cannot say the serialized one needs redaction
    await untilSnapshot();
    expect(JSON.stringify(full())).not.toContain('early-secret');
  });

  it('keeps a redaction made at serialization when an element-aware rule allows more now', async () => {
    // the rule reads the live attribute, not its argument: asked about the redacted value, it answers with the raw one
    const opts = {
      ...OPTS,
      maskAttributeFn: (key: string, value: string, el: HTMLElement) =>
        key === 'title'
          ? el.classList.contains('private')
            ? '***'
            : el.getAttribute('title') ?? value
          : value,
    };
    page(4, 50);
    const el = document.getElementById('p0-0')!;
    el.setAttribute('title', 'raw-secret');
    el.classList.add('private');
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    el.classList.remove('private'); // allows more now: the redaction made when it was serialized stays
    await untilSnapshot();
    expect(JSON.stringify(full())).not.toContain('raw-secret');
  });

  it('keeps a sink-caused event behind the FullSnapshot: a custom event added while the sink takes the Meta', async () => {
    page(4, 50);
    events = [];
    let added = false;
    stop = record({
      emit: (e) => {
        events.push(e);
        if (e.type === EventType.Meta && !added) {
          added = true;
          record.addCustomEvent('on-meta', {});
        }
      },
      ...OPTS,
      sliceSnapshot: { budgetMs: 0 },
    });
    await untilSnapshot();
    for (let i = 0; i < 5; i++) await tick();
    expect(events.map((e) => e.type).slice(0, 3)).toEqual([
      EventType.Meta,
      EventType.FullSnapshot,
      EventType.Custom,
    ]);
  });

  it('drops a captured attribute removed since, when maskAttributeFn would redact it now', async () => {
    const opts = {
      ...OPTS,
      maskAttributeFn: (key: string, value: string, el: HTMLElement) =>
        key === 'title' && el.classList.contains('private') ? '***' : value,
    };
    page(4, 50);
    const el = document.getElementById('p0-0')!;
    el.setAttribute('title', 'gone-title');
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    el.removeAttribute('title');
    el.classList.add('private');
    await untilSnapshot();
    expect(JSON.stringify(full())).not.toContain('gone-title');
  });

  it('re-checks the attributes of an ancestor of a change for a maskAttributeFn that reads below it', async () => {
    const opts = {
      ...OPTS,
      maskAttributeFn: (key: string, value: string, el: HTMLElement) =>
        key === 'title' &&
        (el.querySelector('.private') || el.textContent?.includes('private'))
          ? '***'
          : value,
    };
    for (const change of ['child', 'text'] as const) {
      stop?.();
      page(4, 50);
      const el = document.getElementById('p0-0')!;
      el.setAttribute('title', `ctx-title-${change}`);
      start({ budgetMs: 0 }, opts);
      await untilSerialized();
      if (change === 'child')
        el.insertAdjacentHTML('beforeend', '<i class="private"></i>');
      else el.querySelector('span')!.firstChild!.textContent = 'private';
      await untilSnapshot();
      expect(JSON.stringify(full())).not.toContain(`ctx-title-${change}`);
    }
  });

  it('starts recording when the first slice fails once, and the retry makes its baseline', async () => {
    page(4, 50);
    let failures = 1;
    events = [];
    stop = record({
      emit: (e) => events.push(e),
      ...OPTS,
      maskTextSelector: 'span',
      maskTextFn: (t: string) => {
        if (failures-- > 0) throw new Error('capture hook failed');
        return t.replace(/\S/g, '*');
      },
      sliceSnapshot: { budgetMs: 1000 },
    });
    expect(typeof stop).toBe('function');
    // the retry comes on a timer (P20)
    for (let i = 0; i < 300 && full().length === 0; i++) {
      await tick();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(full()).toHaveLength(1);
    document.body.insertAdjacentHTML('beforeend', '<p id="later">observed</p>');
    for (let i = 0; i < 5; i++) await tick();
    expect(JSON.stringify(events.filter(isMutation))).toContain('observed');
  });

  it('delivers the events of a cross-origin iframe in arrival order, its new baseline after its older events', async () => {
    page(4, 50);
    const frame = document.createElement('iframe');
    document.getElementById('p0-0')!.appendChild(frame);
    events = [];
    stop = record({
      emit: (e) => events.push(e),
      ...OPTS,
      recordCrossOriginIframes: true,
      sliceSnapshot: { budgetMs: 0 },
    });
    await untilSerialized();
    const origin = 'https://other.example';
    const post = (event: object) =>
      window.dispatchEvent(
        new MessageEvent('message', {
          origin,
          source: frame.contentWindow,
          data: { type: 'rrweb', origin, isCheckout: false, event },
        }),
      );
    post({
      type: EventType.IncrementalSnapshot,
      timestamp: Date.now(),
      data: {
        source: IncrementalSource.Input,
        text: 'older',
        isChecked: false,
        id: 5,
      },
    });
    post({
      type: EventType.FullSnapshot,
      timestamp: Date.now(),
      data: {
        node: {
          type: 0,
          childNodes: [
            { type: 2, tagName: 'html', attributes: {}, childNodes: [], id: 2 },
          ],
          id: 1,
        },
        initialOffset: { top: 0, left: 0 },
      },
    });
    await untilSnapshot();
    const older = events.findIndex((e) =>
      JSON.stringify(e).includes('"older"'),
    );
    // the remote attach (its FullSnapshot) is the last one: the iframe's local document is attached first
    const attach = events
      .map(
        (e) =>
          isMutation(e) &&
          (e.data as { isAttachIframe?: boolean }).isAttachIframe === true,
      )
      .lastIndexOf(true);
    expect(older).toBeGreaterThan(-1);
    expect(attach).toBeGreaterThan(older);
  });

  it('serializes every sibling synchronously when a callback removes one during the walk', () => {
    document.body.innerHTML = '<p id="a">first</p><p id="b">second</p>';
    const a = document.getElementById('a')!;
    const node = snapshot(document, {
      mirror: createMirror(),
      onSerialize: (n) => {
        if (n === a) a.remove();
      },
    });
    expect(JSON.stringify(node)).toContain('second');
  });

  it('classifies selectors: :dir() is state, attribute strings are not syntax', () => {
    expect(hasStateSelectors([':dir(rtl)'])).toBe(true);
    expect(
      hasStateSelectors(['[data-k="a:hover"]', "[title='x:checked']"]),
    ).toBe(false);
    expect(hasStateSelectors(['[data-k="a"]:checked'])).toBe(true);
    expect(hasNonLocalSelectors(['[class~=x]', '[data-k="a+b"]'])).toBe(false);
    expect(hasNonLocalSelectors(['.a + .b'])).toBe(true);
  });

  it('applies browser-state rules where they match now, not across the whole page', () => {
    page(2, 20);
    document.getElementById('p0-3')!.classList.add('blk');
    const roots = currentRuleRoots(document, [], {
      blockClass: 'rr-block',
      blockSelector: '.blk',
      maskTextClass: 'mk',
      maskTextSelector: null,
    });
    expect(roots).toHaveLength(1);
    expect(roots[0]).toBe(document.getElementById('p0-3'));
    const whole = currentRuleRoots(document, [], {
      blockClass: /^x$/,
      blockSelector: null,
      maskTextClass: 'mk',
      maskTextSelector: null,
    });
    expect(whole).toHaveLength(1);
    expect(whole[0]).toBe(document);
  });
  it('blocks by a browser-state rule as of emission (where it matches now)', async () => {
    // jsdom has no `:focus-within`; `:checked` is browser state as well
    const opts = { ...OPTS, blockSelector: '.blk, input:checked' };
    page(4, 50);
    document
      .getElementById('p0-0')!
      .insertAdjacentHTML(
        'beforeend',
        '<input type="checkbox" id="f" title="state-secret">',
      );
    start({ budgetMs: 0 }, opts);
    await untilSerialized();
    (document.getElementById('f') as HTMLInputElement).checked = true;
    await untilSnapshot();
    expect(JSON.stringify(full())).not.toContain('state-secret');
  });

  it('masks, with no masking history (an iframe attach), text changed since it was serialized', () => {
    document.body.innerHTML = '<p id="t">John Doe</p><p id="c">kept clear</p>';
    const mirror = createMirror();
    snapshot(document, { mirror }); // nothing masked yet
    const p = document.getElementById('t')!;
    p.classList.add('m');
    p.firstChild!.textContent = 'Jane';
    revalidateSerialized(
      [document],
      {
        seen: { has: (n) => mirror.hasNode(n), get: (n) => mirror.getMeta(n) },
        blocked: new Set(),
      },
      {
        doc: document,
        mirror,
        blockClass: 'rr-block',
        blockSelector: null,
        maskTextClass: 'm',
        maskTextSelector: null,
      },
    );
    const text = JSON.stringify(mirror.getMeta(p.firstChild!));
    expect(text).not.toContain('John');
    expect(text).toContain('**** ***'); // the serialized text, every character masked
    expect(
      JSON.stringify(mirror.getMeta(document.getElementById('c')!.firstChild!)),
    ).toContain('kept clear');
  });
});

describe('sliced full snapshot: review of the SDK vendoring of P13-P16 (P17)', () => {
  it('masks and blocks what the sink changed while it took the Meta', async () => {
    page(4, 50);
    events = [];
    hiddenAtEmission = [];
    let armed = true;
    stop = record({
      emit: (e) => {
        if (e.type === EventType.Meta && armed) {
          armed = false;
          // the sink marks a section the pass serialized long ago, while it takes the Meta
          document.getElementById('s0')!.classList.add('blk');
        }
        if (e.type === EventType.FullSnapshot)
          hiddenAtEmission = hiddenTokens(OPTS);
        events.push(e);
      },
      ...OPTS,
      sliceSnapshot: { budgetMs: 0 },
    });
    await untilSnapshot();
    expect(armed).toBe(false);
    expect(hiddenAtEmission.length).toBe(100); // the section's text
    expectNotInSnapshot(hiddenAtEmission);
    expect(replay(events)).toBe(expected());
  });

  for (const [label, extra] of [
    ['', {}],
    [', sliced mutations', { sliceMutations: { budgetMs: 0 } }],
  ] as const)
    it(`emits a storm-sized batch the pass held when the recording stops (no checkout can replace it)${label}`, async () => {
      const opts = {
        ...OPTS,
        mutationStorm: { snapshot: { minNodes: 50, ratio: 0.1 } },
        ...extra,
      };
      page(4, 50);
      start({ budgetMs: 0 }, opts);
      await untilSerialized();
      const added: string[] = [];
      const rows: string[] = [];
      for (let i = 0; i < 100; i++) {
        const t = tok();
        added.push(t);
        rows.push(`<p><span>${t}</span></p>`);
      }
      document
        .getElementById('s0')!
        .insertAdjacentHTML('beforeend', rows.join(''));
      stop!();
      stop = undefined;
      expect(full()).toHaveLength(1);
      const text = JSON.stringify(events);
      for (const t of added) expect(text).toContain(t);
      expect(replay(events)).toBe(expected(opts));
    });

  it('keeps a text redaction made by the first revalidation when the sink loosens the rule at the Meta', async () => {
    page(4, 50);
    events = [];
    let armed = true;
    const s0 = document.getElementById('s0')!;
    const tokens = s0.textContent!.match(/w\d+x/g)!;
    stop = record({
      emit: (e) => {
        if (e.type === EventType.Meta && armed) {
          armed = false;
          s0.classList.remove('strict'); // still masked (`mk`), but the mask function would now reveal it
        }
        events.push(e);
      },
      ...OPTS,
      maskTextFn: (text: string, el: HTMLElement | null) =>
        el?.closest('.strict') ? text.replace(/\S/g, '#') : text,
      sliceSnapshot: { budgetMs: 0 },
    });
    await untilSerialized();
    s0.classList.add('mk', 'strict');
    await untilSnapshot();
    expect(armed).toBe(false);
    const text = JSON.stringify(full()[0]);
    for (const t of tokens) expect(text).not.toContain(t);
  });

  it('keeps an attribute redaction made by the first revalidation from an element-aware rule asked again', async () => {
    page(4, 50);
    events = [];
    let armed = true;
    const s0 = document.getElementById('s0')!;
    s0.setAttribute('title', 'TITLE_SECRET');
    stop = record({
      emit: (e) => {
        if (e.type === EventType.Meta && armed) {
          armed = false;
          s0.classList.remove('strict');
        }
        events.push(e);
      },
      ...OPTS,
      // element-aware: it reads the live attribute, not its argument
      maskAttributeFn: (key: string, value: string, el: HTMLElement) =>
        key !== 'title'
          ? value
          : el.closest('.strict')
          ? '***'
          : el.getAttribute(key) ?? value,
      sliceSnapshot: { budgetMs: 0 },
    });
    await untilSerialized();
    s0.classList.add('strict');
    await untilSnapshot();
    expect(armed).toBe(false);
    expect(JSON.stringify(full()[0])).not.toContain('TITLE_SECRET');
  });

  it('emits a batch declared a storm at the unlock of a pass when the sink stops the recording right after', async () => {
    const opts = {
      ...OPTS,
      mutationStorm: { snapshot: { minNodes: 50, ratio: 0.1 } },
    };
    page(4, 50);
    events = [];
    stop = record({
      emit: (e) => {
        events.push(e);
        // a custom event held by the pass is released after its buffers were unlocked (the batch found a storm)
        if (e.type === EventType.Custom) {
          stop!();
          stop = undefined;
        }
      },
      ...opts,
      sliceSnapshot: { budgetMs: 0 },
    });
    await untilSerialized();
    const added: string[] = [];
    const rows: string[] = [];
    for (let i = 0; i < 100; i++) {
      const t = tok();
      added.push(t);
      rows.push(`<p><span>${t}</span></p>`);
    }
    document
      .getElementById('s0')!
      .insertAdjacentHTML('beforeend', rows.join(''));
    record.addCustomEvent('mark', {});
    for (let i = 0; i < 2000 && full().length === 0; i++) await tick();
    expect(full()).toHaveLength(1);
    expect(stop).toBeUndefined(); // the sink stopped it
    const text = JSON.stringify(events);
    for (const t of added) expect(text).toContain(t);
  });
});
