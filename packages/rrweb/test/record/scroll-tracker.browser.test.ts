import * as fs from 'fs';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import type { recordOptions } from '../../src/types';
import {
  EventType,
  IncrementalSource,
  NodeType,
  type eventWithTime,
  type listenerHandler,
  type serializedNodeWithId,
} from '@rrweb/types';
import { launchPuppeteer } from '../utils';

// Real Chromium (jsdom has no scroll offsets). The scroll tracker (rrweb-snapshot ScrollTracker): a pass that began
// after the document's scroll events were watched reads `scrollLeft` / `scrollTop` only for elements that scrolled,
// and an element scrolled before a sliced emit reached it gets its offset in its add, not in a Scroll event without
// an id. The page's `scheduler.yield` is replaced by one the test resolves, so each `slice()` runs exactly one slice.

interface IWindow extends Window {
  rrweb: {
    record: ((
      options: recordOptions<eventWithTime>,
    ) => listenerHandler | undefined) & {
      takeFullSnapshot: (isCheckout?: boolean) => void;
    };
  };
  emit: (e: eventWithTime) => undefined;
  __slices: Array<() => void>;
  __reads: string[];
}

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => `<p>row ${i} <b>${i}</b></p>`).join('');
const scroller = (id: string) =>
  `<div id="${id}" style="height:50px;overflow:auto"><div style="height:2000px">${id}</div></div>`;

/** every element of a snapshot, by its `id` attribute */
function byId(node: serializedNodeWithId, out = new Map<string, any>()) {
  if (node.type === NodeType.Element && typeof node.attributes.id === 'string')
    out.set(node.attributes.id, node);
  if ('childNodes' in node) for (const c of node.childNodes) byId(c, out);
  return out;
}

describe('scroll tracker (real browser)', function () {
  vi.setConfig({ testTimeout: 100_000 });

  let browser: puppeteer.Browser;
  let code: string;

  beforeAll(async () => {
    browser = await launchPuppeteer();
    code = fs.readFileSync(
      path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
      'utf8',
    );
  });
  afterAll(async () => {
    await browser.close();
  });

  async function open(
    body: string,
    options: Record<string, unknown> = {},
    before?: () => void,
  ) {
    const page = await browser.newPage();
    await page.goto('about:blank');
    await page.setContent(`<!DOCTYPE html><html><body>${body}</body></html>`);
    if (before) await page.evaluate(before);
    await page.evaluate(code);
    const events: eventWithTime[] = [];
    await page.exposeFunction('emit', (e: eventWithTime) => {
      events.push(e);
    });
    await page.evaluate((opts) => {
      const w = window as unknown as IWindow;
      w.__slices = [];
      Object.defineProperty(window, 'scheduler', {
        configurable: true,
        value: {
          yield: () => new Promise<void>((resolve) => w.__slices.push(resolve)),
        },
      });
      // count the scroll offset reads (the serializer reads `scrollTop` of every element it reads at all)
      const desc = Object.getOwnPropertyDescriptor(
        Element.prototype,
        'scrollTop',
      )!;
      w.__reads = [];
      Object.defineProperty(Element.prototype, 'scrollTop', {
        ...desc,
        get() {
          w.__reads.push((this as Element).id || (this as Element).tagName);
          return desc.get!.call(this);
        },
      });
      w.rrweb.record({ emit: (e) => w.emit(e), ...opts });
    }, options);
    const slice = () =>
      page.evaluate(async () => {
        (window as unknown as IWindow).__slices.shift()?.();
        await new Promise((r) => setTimeout(r, 0));
        return (window as unknown as IWindow).__slices.length;
      });
    const settle = () => new Promise((r) => setTimeout(r, 150)); // exposed emits arrive
    const finish = async () => {
      for (let i = 0; i < 5000 && (await slice()) > 0; i++);
      await settle();
    };
    // a scroll event is dispatched on the next frame
    const frame = () =>
      page.evaluate(
        () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))),
      );
    const reads = () =>
      page.evaluate(() => (window as unknown as IWindow).__reads.slice());
    return { page, events, slice, finish, settle, frame, reads };
  }

  const fullSnapshots = (events: eventWithTime[]) =>
    events.filter((e) => e.type === EventType.FullSnapshot) as Array<
      eventWithTime & { data: { node: serializedNodeWithId } }
    >;
  const scrolls = (events: eventWithTime[]) =>
    events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.Scroll,
      )
      .map((e) => e.data as { id: number; x: number; y: number });
  const adds = (events: eventWithTime[]) =>
    events.flatMap((e) =>
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.Mutation
        ? e.data.adds
        : [],
    );

  it('reads in a checkout only the elements that scrolled, with their live offsets', async () => {
    const { page, events, frame, settle, reads } = await open(
      `${scroller('before')}${scroller('after')}${scroller('back')}${scroller(
        'never',
      )}${rows(300)}`,
      {},
      () => {
        document.getElementById('before')!.scrollTop = 100;
        document.getElementById('back')!.scrollTop = 30;
      },
    );
    await settle();
    const first = fullSnapshots(events)[0];
    expect((await reads()).length).toBeGreaterThan(600); // the first snapshot reads every element
    const ids = byId(first.data.node);
    expect(ids.get('before').attributes.rr_scrollTop).toBe(100);
    expect(ids.get('back').attributes.rr_scrollTop).toBe(30);

    await page.evaluate(() => {
      document.getElementById('after')!.scrollTop = 50;
      document.getElementById('back')!.scrollTop = 0;
    });
    await frame();
    const from = (await reads()).length;
    await page.evaluate(() =>
      (window as unknown as IWindow).rrweb.record.takeFullSnapshot(true),
    );
    await settle();
    // `before` and `back` (read non-zero), `after` (scrolled); nothing else but the page's scrolling element, which
    // the window offset is read from
    const read = new Set((await reads()).slice(from));
    read.delete('HTML');
    expect([...read].sort()).toEqual(['after', 'back', 'before']);
    const checkout = byId(fullSnapshots(events)[1].data.node);
    expect(checkout.get('before').attributes.rr_scrollTop).toBe(100);
    expect(checkout.get('after').attributes.rr_scrollTop).toBe(50);
    expect(checkout.get('back').attributes.rr_scrollTop).toBeUndefined();
    expect(checkout.get('never').attributes.rr_scrollTop).toBeUndefined();
    await page.close();
  });

  it('records the page scroll in a checkout', async () => {
    const { page, events, frame, settle } = await open(
      `<div style="height:5000px">tall</div>`,
    );
    await settle();
    await page.evaluate(() => window.scrollTo(0, 700));
    await frame();
    await page.evaluate(() =>
      (window as unknown as IWindow).rrweb.record.takeFullSnapshot(true),
    );
    await settle();
    const html = (
      fullSnapshots(events)[1].data.node as { childNodes: any[] }
    ).childNodes.find((n) => n.tagName === 'html');
    expect(html.attributes.rr_scrollTop).toBe(700);
    await page.close();
  });

  it('reads every element in a sliced first snapshot, also those serialized after the observers started', async () => {
    const { page, events, slice, finish } = await open(
      `${rows(400)}${scroller('late')}${scroller('during')}`,
      { sliceSnapshot: { budgetMs: 0, maxDurationMs: 600_000 } },
      () => {
        document.getElementById('late')!.scrollTop = 120;
      },
    );
    await slice();
    await page.evaluate(() => {
      // not serialized yet, and no frame has passed: its scroll event is not seen before the pass reads it
      document.getElementById('during')!.scrollTop = 60;
    });
    await finish();
    const ids = byId(fullSnapshots(events)[0].data.node);
    expect(ids.get('late').attributes.rr_scrollTop).toBe(120);
    expect(ids.get('during').attributes.rr_scrollTop).toBe(60);
    expect(scrolls(events).every((s) => s.id !== -1)).toBe(true);
    await page.close();
  });

  it('gives an element scrolled before a sliced emit reached it its offset in its add, not a Scroll without an id', async () => {
    const { page, events, slice, frame, finish } = await open('', {
      sliceMutations: { budgetMs: 0 },
    });
    await finish();
    await page.evaluate((html) => {
      const holder = document.createElement('div');
      holder.innerHTML = html;
      document.body.appendChild(holder);
      const sc = document.createElement('div');
      sc.innerHTML = `<div id="sc" style="height:50px;overflow:auto"><div style="height:2000px">sc</div></div>`;
      document.body.appendChild(sc.firstChild!);
      document.getElementById('sc')!.scrollTop = 250;
    }, rows(300));
    await frame(); // the scroll event, while the emit waits for its next slice
    await slice();
    await frame();
    await finish();
    expect(scrolls(events).filter((s) => s.id === -1)).toEqual([]);
    const add = adds(events).find(
      (a) => a.node.type === NodeType.Element && a.node.attributes.id === 'sc',
    );
    expect(add).toBeDefined();
    expect(
      (add!.node as { attributes: Record<string, unknown> }).attributes
        .rr_scrollTop,
    ).toBe(250);
    // the replayer applies no rr_scrollTop to an added node: a Scroll event with its id follows the add
    const addAt = events.findIndex(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Mutation &&
        e.data.adds.some((a) => a.node.id === add!.node.id),
    );
    const scrollAt = events.findIndex(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Scroll &&
        e.data.id === add!.node.id,
    );
    expect(scrollAt).toBeGreaterThan(addAt);
    expect(events[scrollAt].data).toMatchObject({ y: 250 });
    await page.close();
  });

  it('reads every element in a checkout of a hidden page (it dispatches no scroll events)', async () => {
    const { page, events, frame, settle } = await open(
      `${scroller('seen')}${scroller('unseen')}${rows(50)}`,
      {},
    );
    await settle();
    await page.evaluate(() => {
      document.getElementById('seen')!.scrollTop = 40;
    });
    await frame();
    // the page is hidden: a scroll by script has no event until it renders again
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => true,
      });
      document.getElementById('unseen')!.scrollTop = 70;
      (window as unknown as IWindow).rrweb.record.takeFullSnapshot(true);
    });
    await settle();
    const checkout = byId(fullSnapshots(events)[1].data.node);
    expect(checkout.get('seen').attributes.rr_scrollTop).toBe(40);
    expect(checkout.get('unseen').attributes.rr_scrollTop).toBe(70);
    await page.close();
  });

  it('re-reads visibility in every slice: a sliced checkout reads an element scrolled after the page went hidden (P17)', async () => {
    const { page, events, frame, finish } = await open(
      `${rows(400)}${scroller('late')}`,
      { sliceSnapshot: { budgetMs: 0 } },
    );
    await finish();
    await frame();
    await page.evaluate(() => {
      // the first slice runs now, with the page visible, and has not reached the scroller at the end
      (window as unknown as IWindow).rrweb.record.takeFullSnapshot(true);
      // then the page is hidden (between tasks, in a real browser) and the scroller scrolled: no scroll event comes
      window.addEventListener(
        'scroll',
        (e) => e.stopImmediatePropagation(),
        true,
      );
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => true,
      });
      document.getElementById('late')!.scrollTop = 70;
    });
    await finish();
    const checkouts = fullSnapshots(events);
    expect(checkouts).toHaveLength(2);
    expect(
      byId(checkouts[1].data.node).get('late').attributes.rr_scrollTop,
    ).toBe(70);
    await page.close();
  });

  it('emits no Input event without an id: the add of an input changed before it was serialized holds the value', async () => {
    const { page, events, finish } = await open('', {
      sliceMutations: { budgetMs: 0 },
    });
    await finish();
    await page.evaluate((html) => {
      const holder = document.createElement('div');
      holder.innerHTML = html;
      document.body.appendChild(holder);
      const input = document.createElement('input');
      input.id = 'in';
      document.body.appendChild(input);
      input.value = 'typed';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, rows(300));
    await finish();
    const inputs = events.filter(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Input,
    );
    expect(inputs.filter((e) => (e.data as { id: number }).id === -1)).toEqual(
      [],
    );
    const add = adds(events).find(
      (a) => a.node.type === NodeType.Element && a.node.attributes.id === 'in',
    );
    expect(
      (add!.node as { attributes: Record<string, unknown> }).attributes.value,
    ).toBe('typed');
    await page.close();
  });

  it('reads the elements of a shadow root in every checkout (its events may start after it scrolled)', async () => {
    const { page, events, settle } = await open(
      `<div id="host"></div>`,
      {},
      () => {
        const root = document.getElementById('host')!.attachShadow({
          mode: 'open',
        });
        root.innerHTML = `<div id="inner" style="height:50px;overflow:auto"><div style="height:2000px">x</div></div>`;
        (root.getElementById('inner') as HTMLElement).scrollTop = 40;
      },
    );
    await settle();
    await page.evaluate(() =>
      (window as unknown as IWindow).rrweb.record.takeFullSnapshot(true),
    );
    await settle();
    for (const full of fullSnapshots(events))
      expect(byId(full.data.node).get('inner').attributes.rr_scrollTop).toBe(
        40,
      );
    await page.close();
  });
});
