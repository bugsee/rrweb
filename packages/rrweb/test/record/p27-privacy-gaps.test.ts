/**
 * @vitest-environment jsdom
 */
// Bugsee P27: privacy gaps. `srcdoc` is never recorded; a select's revalidation fallback is the fixed token.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventType, type eventWithTime } from '@rrweb/types';
import { record } from '../../src';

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
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 400 && resolvers.length; i++) await tick();
  await tick();
};

let events: eventWithTime[] = [];
let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  document.body.innerHTML = '';
});
const all = () => JSON.stringify(events);
const full = () => events.filter((e) => e.type === EventType.FullSnapshot);
function start(opts: Record<string, unknown> = {}) {
  events = [];
  stop = record({ emit: (e) => events.push(e), ...opts });
}
const rows = (n = 200) =>
  Array.from({ length: n }, (_, i) => `<p>row ${i}</p>`).join('');
const waitFor = async (el: Node) => {
  for (let i = 0; i < 2000 && !record.mirror.hasNode(el); i++) await tick();
  expect(record.mirror.hasNode(el)).toBe(true);
  expect(full()).toHaveLength(0);
};
const walk = (n: any, out: any[] = []) => {
  out.push(n);
  for (const c of n.childNodes ?? []) walk(c, out);
  return out;
};

describe('P27: srcdoc is never recorded', () => {
  const doc = `<p>SRCDOC-SECRET</p><input value="SRCDOC-INPUT"><div class="blk">SRCDOC-BLOCKED</div>`;

  for (const [label, opts] of [
    ['default', {}],
    [
      'maskAttributeFn passing it through',
      { maskAttributeFn: (_n: string, v: string) => v },
    ],
    ['iframe blocked', { blockSelector: 'iframe' }],
    ['sliced snapshot', { sliceSnapshot: { budgetMs: 0 } }],
  ] as Array<[string, Record<string, unknown>]>) {
    it(`snapshot: ${label}`, async () => {
      document.body.innerHTML = `<iframe id="f" srcdoc='${doc}'></iframe>${rows()}`;
      start({ maskAllInputs: true, blockSelector: '.blk', ...opts });
      await settle();
      expect(full().length).toBeGreaterThan(0);
      expect(all()).not.toContain('SRCDOC-');
      expect(all()).not.toContain('srcdoc');
    });
  }

  it('attribute mutation and an iframe added later', async () => {
    document.body.innerHTML = `<iframe id="f"></iframe>${rows(5)}`;
    start({ maskAttributeFn: (_n: string, v: string) => v });
    await settle();
    const f = document.getElementById('f') as HTMLIFrameElement;
    f.setAttribute('srcdoc', doc);
    f.setAttribute('title', 'after');
    const late = document.createElement('iframe');
    late.setAttribute('srcdoc', doc);
    document.body.appendChild(late);
    await settle();
    expect(all()).toContain('after'); // the other attribute is still recorded
    expect(all()).not.toContain('SRCDOC-');
    expect(all()).not.toContain('srcdoc');
  });

  it('a srcdoc-only change emits no attribute entry', async () => {
    document.body.innerHTML = `<iframe id="f"></iframe>${rows(5)}`;
    start();
    await settle();
    const before = events.length;
    (document.getElementById('f') as HTMLElement).setAttribute('srcdoc', doc);
    await settle();
    expect(JSON.stringify(events.slice(before))).not.toContain('"attributes"');
  });

  it('another element keeps an attribute of that name (only an iframe is covered)', async () => {
    document.body.innerHTML = `<div id="d" srcdoc="PLAIN"></div>`;
    start();
    await settle();
    expect(all()).toContain('PLAIN');
  });
});

describe('P27: a select revalidation fallback is the fixed token', () => {
  const run = async (opts: Record<string, unknown>) => {
    document.body.innerHTML = `<section id="s0"><select id="s" class="open"><option value="public" selected>public</option><option value="no">no</option></select>${rows()}</section>`;
    const sel = document.getElementById('s') as HTMLSelectElement;
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskInputOptions: { select: true },
      unmaskInputSelector: '.open',
      ...opts,
    });
    await waitFor(sel);
    sel.classList.remove('open');
    sel.value = 'no';
    await settle();
    expect(full()).toHaveLength(1);
    const node = walk((full()[0].data as any).node).find(
      (n) => n.tagName === 'select',
    );
    return node.attributes.value;
  };

  it('emits MASKED_CHOICE, not a star per character', async () => {
    expect(await run({})).toBe('***');
  });

  it('also under a maskInputFn', async () => {
    expect(
      await run({ maskInputFn: (v: string) => '#'.repeat(v.length) }),
    ).toBe('***');
  });
});
