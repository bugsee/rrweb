/**
 * @vitest-environment jsdom
 */
// bugsee-javascript#473: a mutation emit answers its text-mask decisions from one cache per emit. Every added text
// node must be masked exactly as the uncached nearest-ancestor-wins walk says, and a mark changed between two emits
// must be honoured by the second (no cache outlives its emit).
import { describe, expect, it, vi } from 'vitest';
import { Mirror, needMaskingText, snapshot } from 'rrweb-snapshot';
import MutationBuffer from '../../src/record/mutation';
import type { MutationBufferParam } from '../../src/types';

interface MaskOptions {
  maskAllText: boolean;
  maskTextClass: string;
  maskTextSelector: string | null;
  unmaskTextClass: string | null;
  unmaskTextSelector: string | null;
}

const OPTS: MaskOptions = {
  maskAllText: true,
  maskTextClass: 'mk',
  maskTextSelector: '.sm',
  unmaskTextClass: 'um',
  unmaskTextSelector: '.su',
};

function createBuffer(
  mirror: Mirror,
  opts: MaskOptions,
  mutationCb: (p: unknown) => void,
): MutationBuffer {
  const buffer = new MutationBuffer();
  buffer.init({
    mutationCb: mutationCb as never,
    blockClass: 'rr-block',
    blockSelector: null,
    unblockSelector: null,
    ...opts,
    inlineStylesheet: true,
    maskInputOptions: {},
    maskAttributeFn: undefined,
    maskTextFn: undefined,
    maskInputFn: undefined,
    keepIframeSrcFn: () => false,
    recordCanvas: false,
    inlineImages: false,
    slimDOMOptions: {},
    dataURLOptions: {},
    doc: document,
    mirror,
    iframeManager: { addIframe: vi.fn(), attachIframe: vi.fn() },
    stylesheetManager: {
      trackLinkElement: vi.fn(),
      attachLinkElement: vi.fn(),
    },
    shadowDomManager: {
      addShadowRoot: vi.fn(),
      removeShadowRootsIn: vi.fn(),
      reset: vi.fn(),
    },
    canvasManager: {
      addWindow: vi.fn(),
      freeze: vi.fn(),
      unfreeze: vi.fn(),
      lock: vi.fn(),
      unlock: vi.fn(),
      reset: vi.fn(),
      addShadowRoot: vi.fn(),
      resetShadowRoots: vi.fn(),
    },
    processedNodeManager: { inOtherBuffer: () => false, add: () => undefined },
    ignoreCSSAttributes: new Set<string>(),
  } as unknown as MutationBufferParam);
  return buffer;
}

function added(target: Node, nodes: Node[]): MutationRecord {
  return {
    type: 'childList',
    target,
    addedNodes: nodes as unknown as NodeList,
    removedNodes: [] as unknown as NodeList,
    previousSibling: null,
    nextSibling: null,
    attributeName: null,
    attributeNamespace: null,
    oldValue: null,
  };
}

type Payload = {
  adds: Array<{ node: { id: number; type: number; textContent?: string } }>;
};

/** seeded markup: nested elements with mask / unmask marks (classes and selector classes) and text everywhere */
function markup(seed: number): string {
  let a = seed >>> 0;
  const next = () => {
    a = (Math.imul(a ^ (a >>> 15), 2246822507) + 0x6d2b79f5) >>> 0;
    return a / 4294967296;
  };
  const cls = ['mk', 'um', 'sm', 'su', '', '', ''];
  const grow = (depth: number): string => {
    let out = '';
    const n = depth <= 0 ? 0 : 1 + Math.floor(next() * 3);
    for (let i = 0; i < n; i++) {
      if (next() < 0.35) {
        out += `secret${seed}-${depth}-${i}`;
        continue;
      }
      // one or two marks: an element carrying both a mask and an unmask mark is the tie case (mask wins)
      const c = [
        cls[Math.floor(next() * cls.length)],
        next() < 0.3 ? cls[Math.floor(next() * cls.length)] : '',
      ]
        .filter(Boolean)
        .join(' ');
      out += `<div${c ? ` class="${c}"` : ''}>${grow(depth - 1)}</div>`;
    }
    return out;
  };
  return grow(6);
}

describe('mutation emit masks added text exactly as the uncached walk', () => {
  for (const maskAllText of [true, false]) {
    it(`maskAllText=${maskAllText}: every added text node, random subtrees under marked ancestors`, () => {
      const opts = { ...OPTS, maskAllText };
      let checked = 0;
      for (let seed = 1; seed <= 25; seed++) {
        document.body.innerHTML = `<section class="${
          ['um', 'mk', 'plain'][seed % 3]
        }"><article id="host"></article></section>`;
        const mirror = new Mirror();
        snapshot(document, { mirror });
        const payloads: Payload[] = [];
        const buffer = createBuffer(mirror, opts, (p) =>
          payloads.push(p as Payload),
        );
        const host = document.getElementById('host') as HTMLElement;
        const wrap = document.createElement('div');
        wrap.innerHTML = markup(seed);
        const subtree = Array.from(wrap.childNodes);
        for (const n of subtree) host.appendChild(n);
        buffer.processMutations([added(host, subtree)]);

        const byId = new Map(
          payloads.flatMap((p) => p.adds).map((a) => [a.node.id, a.node]),
        );
        const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        for (let t = walker.nextNode(); t; t = walker.nextNode()) {
          const sn = byId.get(mirror.getId(t));
          expect(sn, 'every added text node is emitted').toBeDefined();
          const masked = needMaskingText(
            t,
            opts.maskTextClass,
            opts.maskTextSelector,
            opts.unmaskTextClass,
            opts.unmaskTextSelector,
            maskAllText,
          );
          expect(sn?.textContent).toBe(
            masked ? t.textContent?.replace(/\S/g, '*') : t.textContent,
          );
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(100);
    });
  }

  it('a mark changed between two emits is honoured by the second', () => {
    document.body.innerHTML = '<section id="s"><div id="host"></div></section>';
    const mirror = new Mirror();
    snapshot(document, { mirror });
    const payloads: Payload[] = [];
    const buffer = createBuffer(mirror, OPTS, (p) =>
      payloads.push(p as Payload),
    );
    const host = document.getElementById('host') as HTMLElement;

    const first = document.createElement('p');
    first.textContent = 'one';
    host.appendChild(first);
    buffer.processMutations([added(host, [first])]);

    // unmask the ancestor, then add a sibling: the second emit must see the new mark
    (document.getElementById('s') as HTMLElement).className = 'um';
    const second = document.createElement('p');
    second.textContent = 'two';
    host.appendChild(second);
    buffer.processMutations([added(host, [second])]);

    const text = (n: Node) =>
      payloads
        .flatMap((p) => p.adds)
        .find((a) => a.node.id === mirror.getId(n.firstChild as Node))?.node
        .textContent;
    expect(text(first)).toBe('***');
    expect(text(second)).toBe('two');
  });
});
