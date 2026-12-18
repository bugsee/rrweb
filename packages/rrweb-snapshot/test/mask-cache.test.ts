/**
 * @vitest-environment jsdom
 */
// bugsee-javascript#473: the per-pass mask cache, the reordered block check and the serializer changes must give
// EXACTLY the answers of the code they replace. These are property tests over random trees (seeded, so a failure
// reproduces), against the uncached `needMaskingText` and a verbatim copy of the previous `_isBlockedElement`.
import { afterEach, describe, expect, it } from 'vitest';

import snapshot, {
  _isBlockedElement,
  createMaskCache,
  needMaskingText,
  needMaskingTextCached,
  serializeNodeWithId,
} from '../src/snapshot';
import { Mirror } from '../src/utils';

/** mulberry32: small seeded PRNG */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T,
  };
}

// mk / um: the mask and unmask CLASSES; sm / su: classes the mask and unmask SELECTORS match
const CLASSES = [
  'mk',
  'um',
  'sm',
  'su',
  'plain',
  'plain',
  'plain',
  '',
] as const;
const TAGS = ['div', 'span', 'p', 'section', 'x-widget'] as const;

/** A random tree under `parent`: elements with random marks, text nodes, open shadow roots (some with text directly inside). */
function grow(
  r: ReturnType<typeof rng>,
  parent: Node,
  depth: number,
  texts: Text[],
): void {
  const children = depth <= 0 ? 0 : 1 + r.int(3);
  for (let i = 0; i < children; i++) {
    if (r.next() < 0.3) {
      const t = document.createTextNode(`secret ${texts.length}`);
      parent.appendChild(t);
      texts.push(t);
      continue;
    }
    const el = document.createElement(r.pick(TAGS));
    const cls = [r.pick(CLASSES), r.next() < 0.2 ? r.pick(CLASSES) : '']
      .filter(Boolean)
      .join(' ');
    if (cls) el.className = cls;
    parent.appendChild(el);
    if (r.next() < 0.1 && el.tagName !== 'X-WIDGET') {
      const root = el.attachShadow({ mode: 'open' });
      if (r.next() < 0.5) {
        const t = document.createTextNode('shadow direct');
        root.appendChild(t);
        texts.push(t);
      }
      grow(r, root, depth - 1, texts);
    }
    grow(r, el, depth - 1, texts);
  }
}

interface MaskConfig {
  maskClass: string | RegExp;
  maskSel: string | null;
  unmaskClass: string | RegExp | null;
  unmaskSel: string | null;
  maskAll: boolean;
}

const CONFIGS: MaskConfig[] = [];
for (const maskAll of [true, false])
  for (const maskClass of ['mk', /^mk$/] as const)
    for (const maskSel of [null, '.sm', '.sm, .sm span', ':::invalid'])
      for (const unmaskClass of [null, 'um', /^um$/] as const)
        for (const unmaskSel of [null, '.su', '.su > *', ':::invalid'])
          CONFIGS.push({ maskClass, maskSel, unmaskClass, unmaskSel, maskAll });

afterEach(() => {
  document.body.innerHTML = '';
});

describe('needMaskingTextCached == needMaskingText', () => {
  it('agrees on every text node of random trees, for every config, with one cache shared by the whole pass', () => {
    let checked = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed);
      document.body.innerHTML = '';
      const texts: Text[] = [];
      grow(r, document.body, 6, texts);
      // visit order matters for a cache: shuffle it
      const order = [...texts].sort(() => r.next() - 0.5);
      for (const c of CONFIGS) {
        const cache = createMaskCache();
        for (const t of order) {
          const expected = needMaskingText(
            t,
            c.maskClass,
            c.maskSel,
            c.unmaskClass,
            c.unmaskSel,
            c.maskAll,
          );
          const actual = needMaskingTextCached(
            t,
            c.maskClass,
            c.maskSel,
            c.unmaskClass,
            c.unmaskSel,
            c.maskAll,
            cache,
          );
          if (actual !== expected) {
            throw new Error(
              `seed ${seed}, config ${JSON.stringify({
                ...c,
                maskClass: String(c.maskClass),
                unmaskClass: String(c.unmaskClass),
              })}: text under ${
                (t.parentNode as Element | ShadowRoot | null)?.nodeName
              } expected ${expected}, got ${actual}`,
            );
          }
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(10_000);
  });

  it('a text node directly in a shadow root, or under a non-element parent, takes the full walk', () => {
    const host = document.createElement('div');
    host.className = 'mk';
    document.body.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });
    const direct = root.appendChild(document.createTextNode('x'));
    const frag = document.createDocumentFragment();
    const loose = frag.appendChild(document.createTextNode('y'));
    const cache = createMaskCache();
    for (const n of [direct, loose])
      for (const maskAll of [true, false])
        expect(
          needMaskingTextCached(n, 'mk', null, 'um', null, maskAll, cache),
        ).toBe(needMaskingText(n, 'mk', null, 'um', null, maskAll));
  });
});

describe('the snapshot uses one cache per pass', () => {
  const opts = {
    maskTextClass: 'mk',
    maskTextSelector: '.sm',
    unmaskTextClass: 'um',
    unmaskTextSelector: '.su',
  };

  it('masks exactly the text nodes needMaskingText masks', () => {
    for (let seed = 100; seed < 120; seed++) {
      const r = rng(seed);
      document.body.innerHTML = '';
      const texts: Text[] = [];
      grow(r, document.body, 6, texts);
      for (const maskAll of [true, false]) {
        const mirror = new Mirror();
        snapshot(document, { mirror, ...opts, maskAllText: maskAll });
        for (const t of texts) {
          const meta = mirror.getMeta(t) as { textContent?: string } | null;
          if (!meta) continue; // under a shadow root the snapshot does not reach in jsdom
          const masked = needMaskingText(t, 'mk', '.sm', 'um', '.su', maskAll);
          expect(meta.textContent).toBe(
            masked ? t.textContent?.replace(/\S/g, '*') : t.textContent,
          );
        }
      }
    }
  });

  it('a mark changed between two passes is honoured by the second (no cache outlives its pass)', () => {
    document.body.innerHTML =
      '<div id="w"><section><p id="p">secret</p></section></div>';
    const text = (document.getElementById('p') as HTMLElement)
      .firstChild as Text;
    const first = new Mirror();
    snapshot(document, { mirror: first, ...opts, maskAllText: true });
    expect((first.getMeta(text) as { textContent: string }).textContent).toBe(
      '******',
    );
    (document.getElementById('w') as HTMLElement).className = 'um';
    const second = new Mirror();
    snapshot(document, { mirror: second, ...opts, maskAllText: true });
    expect((second.getMeta(text) as { textContent: string }).textContent).toBe(
      'secret',
    );
  });

  it('serializeNodeWithId without a cache still masks (the uncached path)', () => {
    document.body.innerHTML = '<div class="mk"><p id="p">secret</p></div>';
    const text = (document.getElementById('p') as HTMLElement).firstChild!;
    const sn = serializeNodeWithId(text, {
      doc: document,
      mirror: new Mirror(),
      blockClass: 'rr-block',
      blockSelector: null,
      maskTextClass: 'mk',
      maskTextSelector: null,
      skipChild: false,
      inlineStylesheet: true,
      maskTextFn: undefined,
      maskInputFn: undefined,
      maskAttributeFn: undefined,
      slimDOMOptions: {},
    });
    expect((sn as { textContent: string }).textContent).toBe('******');
  });
});

/** The previous `_isBlockedElement`, verbatim: the reference the reordered one must equal. */
function isBlockedReference(
  element: HTMLElement,
  blockClass: string | RegExp,
  blockSelector: string | null,
  unblockSelector: string | null = null,
): boolean {
  try {
    if (unblockSelector && element.matches(unblockSelector)) {
      return false;
    }
    if (typeof blockClass === 'string') {
      if (element.classList.contains(blockClass)) {
        return true;
      }
    } else {
      for (let eIndex = element.classList.length; eIndex--; ) {
        const className = element.classList[eIndex];
        if (blockClass.test(className)) {
          return true;
        }
      }
    }
    if (blockSelector) {
      return element.matches(blockSelector);
    }
  } catch (e) {
    return true;
  }
  return false;
}

describe('_isBlockedElement (block first, unblock only when blocked) == the previous order', () => {
  it('agrees for every element x block class x block selector x unblock selector, invalid selectors included', () => {
    const els: HTMLElement[] = [];
    for (let seed = 1; seed <= 10; seed++) {
      const wrap = document.createElement('div');
      document.body.appendChild(wrap);
      grow(rng(seed), wrap, 5, []);
      els.push(...(Array.from(wrap.querySelectorAll('*')) as HTMLElement[]));
    }
    let checked = 0;
    for (const blockClass of ['mk', /^sm$/, 'none'] as const)
      for (const blockSelector of [null, '.su', 'span', ':::bad'])
        for (const unblockSelector of [null, '.um', 'p', ':::bad2'])
          for (const el of els) {
            expect(
              _isBlockedElement(el, blockClass, blockSelector, unblockSelector),
            ).toBe(
              isBlockedReference(
                el,
                blockClass,
                blockSelector,
                unblockSelector,
              ),
            );
            checked++;
          }
    expect(checked).toBeGreaterThan(1000);
  });
});

describe('serialized element shape', () => {
  it('carries no needBlock key, and a blocked element is still a childless placeholder', () => {
    document.body.innerHTML =
      '<div class="rr-block" id="b"><p>secret</p></div><p id="ok">x</p>';
    const mirror = new Mirror();
    const json = JSON.stringify(snapshot(document, { mirror }));
    expect(json).not.toContain('needBlock');
    const blocked = mirror.getMeta(document.getElementById('b')!) as {
      childNodes: unknown[];
      attributes: Record<string, unknown>;
    };
    expect(blocked.childNodes).toEqual([]);
    expect(blocked.attributes.rr_width).toBeDefined();
  });

  it('marks a defined custom element isCustom, and neither an undefined hyphenated tag nor a plain one', () => {
    customElements.define('x-defined-473', class extends HTMLElement {});
    document.body.innerHTML =
      '<x-defined-473 id="a"></x-defined-473><x-undefined-473 id="b"></x-undefined-473><div id="c"></div>';
    const mirror = new Mirror();
    snapshot(document, { mirror });
    const custom = (id: string) =>
      (mirror.getMeta(document.getElementById(id)!) as { isCustom?: boolean })
        .isCustom;
    expect(custom('a')).toBe(true);
    expect(custom('b')).toBeUndefined();
    expect(custom('c')).toBeUndefined();
  });
});
