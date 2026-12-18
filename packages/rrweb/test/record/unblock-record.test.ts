/**
 * @vitest-environment jsdom
 */
// Bugsee P10 (bugsee-javascript#483): the recorder decides "blocked" the way the serializer does. An element matching
// both the block selector and `unblockSelector` is recorded WITH its content, whether it is in the snapshot or added
// later, and what happens inside it is observed; an ancestor's block is never lifted; an invalid `unblockSelector`
// blocks everything. The replay oracle compares the recorded events with an independent snapshot of the live page.
import { afterEach, describe, expect, it } from 'vitest';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';
import { record } from '../../src';
import { expected as expectedFor, replay } from './replay-oracle';

const SECRET = 'TOPSECRET';
const BLOCK = { blockSelector: '.blk', unblockSelector: '.ub' };
const expected = () => expectedFor(BLOCK);
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

let events: eventWithTime[] = [];
let stop: (() => void) | undefined;

function start(options: { blockSelector: string; unblockSelector: string }) {
  events = [];
  stop = record({ emit: (e) => events.push(e), ...options });
}

afterEach(() => {
  stop?.();
  stop = undefined;
  document.body.innerHTML = '';
});

const html = (markup: string) => {
  const t = document.createElement('template');
  t.innerHTML = markup;
  return t.content;
};

const inputEvents = () =>
  events.filter(
    (e) =>
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.Input,
  );

describe('an element matching both block and unblock', () => {
  it('added by a mutation keeps its children, as in a snapshot', async () => {
    document.body.innerHTML = '<main id="app"></main>';
    start(BLOCK);
    document
      .getElementById('app')!
      .appendChild(
        html('<div class="blk ub"><span>shown</span><p>a<b>b</b></p></div>'),
      );
    await wait();
    expect(JSON.stringify(events)).toContain('shown');
    expect(replay(events)).toBe(expected());
  });

  it('is observed after the snapshot: adds, removes, text and attributes inside it', async () => {
    document.body.innerHTML =
      '<div id="u" class="blk ub"><span id="s">one</span><i id="r">gone</i></div>';
    start(BLOCK);
    document.getElementById('s')!.firstChild!.textContent = 'two';
    document.getElementById('s')!.setAttribute('data-x', '1');
    document.getElementById('r')!.remove();
    document.getElementById('u')!.appendChild(html('<em>added</em>'));
    await wait();
    expect(replay(events)).toBe(expected());
  });

  it('records input inside it; input inside a blocked element is not recorded', async () => {
    document.body.innerHTML =
      '<div class="blk ub"><input id="a"></div><div class="blk"><input id="b"></div>';
    start(BLOCK);
    const type = (id: string, value: string) => {
      const input = document.getElementById(id) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    type('a', 'visible-value');
    type('b', SECRET);
    await wait();
    const text = JSON.stringify(inputEvents());
    expect(text).toContain('visible-value');
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });
});

describe('fail closed', () => {
  it('never lifts an ancestor block', async () => {
    document.body.innerHTML = `<div class="blk"><div id="inner" class="ub"><span id="t">${SECRET}</span></div></div><main id="app"></main>`;
    start(BLOCK);
    document.getElementById('t')!.textContent = `${SECRET} edited`;
    document
      .getElementById('inner')!
      .appendChild(html(`<b>${SECRET} added</b>`));
    document
      .getElementById('app')!
      .appendChild(
        html(
          `<div class="blk"><div class="blk ub"><span>${SECRET} new</span></div></div>`,
        ),
      );
    await wait();
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(replay(events)).toBe(expected());
  });

  it('blocks everything when unblockSelector is invalid, as the snapshot does', async () => {
    document.body.innerHTML = '<main id="app"><input id="i"></main>';
    start({ blockSelector: '.blk', unblockSelector: '[[invalid' });
    document.getElementById('app')!.appendChild(html(`<p>${SECRET}</p>`));
    const input = document.getElementById('i') as HTMLInputElement;
    input.value = SECRET;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait();
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(inputEvents()).toHaveLength(0);
  });
});

describe('content moved into a blocked element through a detached container', () => {
  // Frameworks build content in a container, move it into place and drop the container, all in one task. When the
  // observer callback runs, the record's target (the container) is detached and `closest()` cannot see the blocked
  // ancestor; the content used to be serialized under the blocked placeholder.
  const cases: Array<[string, Parameters<typeof record>[0], string]> = [
    ['blockClass', {}, 'rr-block'],
    ['blockSelector', { blockSelector: '.blk' }, 'blk'],
    ['blockSelector + unblockSelector', BLOCK, 'blk'],
  ];
  for (const [name, options, cls] of cases) {
    it(name, async () => {
      document.body.innerHTML = `<div id="b" class="${cls}"></div><main id="app"></main>`;
      events = [];
      stop = record({ emit: (e) => events.push(e), ...options });
      const blocked = document.getElementById('b')!;
      const tmp = document.createElement('div');
      blocked.appendChild(tmp);
      tmp.appendChild(html(`<span>${SECRET}<b>${SECRET}</b></span>`));
      blocked.appendChild(tmp.firstChild!);
      tmp.remove();
      // and the same into a visible element, which must be recorded
      const app = document.getElementById('app')!;
      const tmp2 = document.createElement('div');
      app.appendChild(tmp2);
      tmp2.appendChild(html('<span>visible</span>'));
      app.appendChild(tmp2.firstChild!);
      tmp2.remove();
      await wait();
      expect(JSON.stringify(events)).not.toContain(SECRET);
      expect(JSON.stringify(events)).toContain('visible');
    });
  }
});

describe('random trees and mutations', () => {
  function mulberry32(seed: number) {
    return () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const CLASSES = ['', '', 'blk', 'ub', 'blk ub'];

  // SECRET text goes only where it must never be recorded: inside an element that is blocked and not unblocked.
  const textFor = (parent: Element, n: number) =>
    parent.closest('.blk:not(.ub)') ? `${SECRET}${n}` : `t${n}`;

  function subtree(
    rand: () => number,
    parent: Element,
    depth: number,
    counter: { n: number },
  ) {
    const el = document.createElement(rand() < 0.5 ? 'div' : 'span');
    const cls = CLASSES[Math.floor(rand() * CLASSES.length)];
    if (cls) el.className = cls;
    parent.appendChild(el); // attached first so `closest` sees the real context
    el.appendChild(document.createTextNode(textFor(el, counter.n++)));
    if (depth > 0) {
      const k = 1 + Math.floor(rand() * 3);
      for (let i = 0; i < k; i++) subtree(rand, el, depth - 1, counter);
    }
    return el;
  }

  it('replay equals the page, and nothing inside a blocked element is recorded', async () => {
    for (let seed = 1; seed <= 25; seed++) {
      const rand = mulberry32(seed * 104729);
      const counter = { n: 0 };
      document.body.innerHTML = '<main id="app"></main>';
      const app = document.getElementById('app')!;
      for (let i = 0; i < 3; i++) subtree(rand, app, 3, counter);
      start(BLOCK);
      const all = () => Array.from(app.querySelectorAll('*'));
      for (let step = 0; step < 30; step++) {
        const nodes = all();
        const pick = () => nodes[Math.floor(rand() * nodes.length)] ?? app;
        const op = rand();
        if (op < 0.35) {
          // build detached, then insert: the whole subtree arrives as one added node
          const holder = pick();
          const tmp = document.createElement('div');
          holder.appendChild(tmp);
          const el = subtree(rand, tmp, 2, counter);
          holder.insertBefore(el, rand() < 0.5 ? holder.firstChild : null);
          tmp.remove();
        } else if (op < 0.5) {
          const victim = pick();
          if (victim !== app) victim.remove();
        } else if (op < 0.75) {
          const target = pick();
          const t = Array.from(target.childNodes).find((c) => c.nodeType === 3);
          if (t) t.textContent = textFor(target, counter.n++);
        } else {
          pick().setAttribute('data-x', String(counter.n++));
        }
        if (rand() < 0.5) await wait();
      }
      await wait();
      expect(JSON.stringify(events)).not.toContain(SECRET);
      expect(replay(events)).toBe(expected());
      stop?.();
      stop = undefined;
    }
  });
});
