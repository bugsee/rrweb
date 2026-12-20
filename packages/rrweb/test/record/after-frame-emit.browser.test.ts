import * as fs from 'fs';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import type { recordOptions } from '../../src/types';
import {
  EventType,
  IncrementalSource,
  type eventWithTime,
  type listenerHandler,
} from '@rrweb/types';
import { launchPuppeteer } from '../utils';

// Real Chromium (frames). Bugsee P15, `sliceMutations.afterFrameMinNodes`: a large batch is serialized after the next
// frame, and the batches of later callbacks before it join it.

interface IWindow extends Window {
  rrweb: {
    record: ((
      options: recordOptions<eventWithTime>,
    ) => listenerHandler | undefined) & {
      takeFullSnapshot: (isCheckout?: boolean) => void;
    };
  };
  __ev: eventWithTime[];
  __stop?: listenerHandler;
}

const rows = (n: number, tag = 'row') =>
  Array.from({ length: n }, (_, i) => `<p>${tag} ${i}</p>`).join('');

describe('after-frame mutation emit (real browser)', function () {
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

  async function open(options: Record<string, unknown> = {}) {
    const page = await browser.newPage();
    await page.goto('about:blank');
    await page.setContent(
      `<!DOCTYPE html><html><body><div id="list"></div></body></html>`,
    );
    await page.evaluate(code);
    await page.evaluate((opts) => {
      const w = window as unknown as IWindow;
      w.__ev = [];
      w.__stop = w.rrweb.record({
        emit: (e) => {
          w.__ev.push(e);
        },
        sliceMutations: { budgetMs: 30, afterFrameMinNodes: 20 },
        maskTextSelector: '.mask',
        ...opts,
      });
    }, options);
    return page;
  }

  const mutations = (events: eventWithTime[]) =>
    events.filter(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Mutation,
    );
  const added = (events: eventWithTime[]) =>
    mutations(events).flatMap((e) =>
      (e.data as { adds: Array<{ node: { id: number } }> }).adds.map(
        (a) => a.node.id,
      ),
    );

  it('emits a large batch after the next frame, not in the task that made it', async () => {
    const page = await open();
    const r = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const before = w.__ev.length;
      document.getElementById('list')!.insertAdjacentHTML('beforeend', html);
      await Promise.resolve(); // the observer callback ran
      const inTask = w.__ev.length - before;
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      await new Promise((r) => setTimeout(r, 0));
      return { inTask, after: w.__ev.slice(before) };
    }, rows(30));
    expect(r.inTask).toBe(0);
    expect(mutations(r.after)).toHaveLength(1);
    expect(added(r.after)).toHaveLength(60); // 30 <p> and their texts
    await page.close();
  });

  it('waits for the frame with a batch whose walk is over the budget too', async () => {
    const page = await open({
      sliceMutations: { budgetMs: 0, afterFrameMinNodes: 20 },
    });
    const r = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const before = w.__ev.length;
      let framed = false;
      requestAnimationFrame(() => (framed = true));
      let emittedBeforeFrame = false;
      const watch = setInterval(() => {
        if (!framed && w.__ev.length > before) emittedBeforeFrame = true;
      }, 0);
      document.getElementById('list')!.insertAdjacentHTML('beforeend', html);
      await Promise.resolve();
      const yieldTask = () =>
        new Promise<void>((res) => {
          const c = new MessageChannel();
          c.port1.onmessage = () => {
            c.port1.close();
            res();
          };
          c.port2.postMessage(0);
        });
      // tasks before the frame: an ordinary sliced continuation would emit in one of them
      for (let k = 0; k < 5 && !framed; k++) {
        await yieldTask();
        if (!framed && w.__ev.length > before) emittedBeforeFrame = true;
      }
      // budget 0: the batch is emitted in parts, all after the frame
      const addsSoFar = () =>
        w.__ev
          .slice(before)
          .reduce(
            (k, e) => k + ((e.data as { adds?: unknown[] }).adds?.length ?? 0),
            0,
          );
      for (let k = 0; k < 400 && addsSoFar() < 400; k++)
        await new Promise((res) => setTimeout(res, 5));
      clearInterval(watch);
      return { emittedBeforeFrame, after: w.__ev.slice(before) };
    }, rows(200));
    expect(r.emittedBeforeFrame).toBe(false);
    expect(added(r.after)).toHaveLength(400);
    await page.close();
  });

  it('does not hold a small batch after the large one it waited with was dropped for a checkout', async () => {
    const page = await open();
    const inTask = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const list = document.getElementById('list')!;
      list.insertAdjacentHTML('beforeend', html);
      await Promise.resolve(); // deferred to the frame
      w.rrweb.record.takeFullSnapshot(true); // a synchronous checkout drops it
      const before = w.__ev.length;
      list.insertAdjacentHTML('beforeend', '<p>small</p>');
      await Promise.resolve();
      return w.__ev.length - before;
    }, rows(30));
    expect(inTask).toBe(1);
    await page.close();
  });

  it('keeps a child added to the shadow root of a host the deferred batch holds', async () => {
    const page = await open();
    const r = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const list = document.getElementById('list')!;
      const host = document.createElement('div');
      host.id = 'host';
      list.appendChild(host);
      list.insertAdjacentHTML('beforeend', html);
      const root = host.attachShadow({ mode: 'open' }); // connected: observed at once
      await Promise.resolve(); // the document's batch is deferred to the frame
      const child = document.createElement('span');
      child.textContent = 'in shadow';
      root.appendChild(child);
      await Promise.resolve(); // the shadow root's batch is emitted (small)
      await new Promise((res) =>
        requestAnimationFrame(() => setTimeout(res, 0)),
      );
      await new Promise((res) => setTimeout(res, 0));
      return w.__ev;
    }, rows(30));
    const adds = mutations(r).flatMap(
      (e) =>
        (
          e.data as {
            adds: Array<{
              parentId: number;
              node: {
                id: number;
                tagName?: string;
                textContent?: string;
                attributes?: Record<string, string>;
              };
            }>;
          }
        ).adds,
    );
    const host = adds.find((a) => a.node.attributes?.id === 'host');
    expect(host).toBeDefined();
    const span = adds.find((a) => a.node.tagName === 'span');
    expect(span).toBeDefined();
    expect(span!.parentId).toBe(host!.node.id);
    expect(
      adds.find((a) => a.parentId === span!.node.id)?.node.textContent,
    ).toBe('in shadow');
    await page.close();
  });

  it('holds a click and a selection on nodes the waiting batch adds until it is sent, in order', async () => {
    const page = await open();
    const r = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const before = w.__ev.length;
      const list = document.getElementById('list')!;
      list.insertAdjacentHTML('beforeend', html);
      list.insertAdjacentHTML('beforeend', '<button id="btn">go</button>');
      await Promise.resolve(); // deferred to the frame
      const btn = document.getElementById('btn')!;
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      const range = document.createRange();
      range.selectNodeContents(btn);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
      await new Promise((res) => setTimeout(res, 0)); // selectionchange
      // a click on a node that has an id, after the held one: it stays after it
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      const inTask = w.__ev.length - before;
      await new Promise((res) =>
        requestAnimationFrame(() => setTimeout(res, 0)),
      );
      await new Promise((res) => setTimeout(res, 50));
      return { inTask, after: w.__ev.slice(before) };
    }, rows(30));
    expect(r.inTask).toBe(0);
    const kinds = r.after
      .filter((e) => e.type === EventType.IncrementalSnapshot)
      .map((e) => (e.data as { source: number }).source);
    const mutationAt = kinds.indexOf(IncrementalSource.Mutation);
    const clicks = r.after.filter(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.MouseInteraction,
    );
    expect(clicks).toHaveLength(2);
    expect(mutationAt).toBe(0);
    const adds = (
      mutations(r.after)[0].data as {
        adds: Array<{ node: { id: number; attributes?: { id?: string } } }>;
      }
    ).adds;
    const btnId = adds.find((a) => a.node.attributes?.id === 'btn')!.node.id;
    expect((clicks[0].data as { id: number }).id).toBe(btnId);
    expect((clicks[1].data as { id: number }).id).not.toBe(-1);
    expect(clicks[0].timestamp).toBeLessThanOrEqual(clicks[1].timestamp);
    const selection = r.after.find(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Selection,
    )!;
    expect(
      (selection.data as { ranges: Array<{ start: number }> }).ranges[0].start,
    ).toBe(btnId);
    // in order: the held click, then the selection, then the later click
    const order = r.after
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          (e.data.source === IncrementalSource.MouseInteraction ||
            e.data.source === IncrementalSource.Selection),
      )
      .map((e) => (e.data as { source: number }).source);
    expect(order).toEqual([
      IncrementalSource.MouseInteraction,
      IncrementalSource.Selection,
      IncrementalSource.MouseInteraction,
    ]);
    await page.close();
  });

  it('emits a held click a second after it came, while the parts of a long batch keep coming (P17)', async () => {
    const page = await open({ sliceMutations: { budgetMs: 0 } });
    // each part of the sliced emit runs when the test lets it
    await page.evaluate(() => {
      const w = window as unknown as IWindow & { __slices: Array<() => void> };
      w.__slices = [];
      Object.defineProperty(window, 'scheduler', {
        configurable: true,
        value: {
          yield: () => new Promise<void>((r) => w.__slices.push(r)),
        },
      });
    });
    const part = () =>
      page.evaluate(async () => {
        const next = (
          window as unknown as { __slices: Array<() => void> }
        ).__slices.shift();
        next?.();
        await new Promise((r) => setTimeout(r, 0));
        return !!next;
      });
    const before = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const before = w.__ev.length;
      document.getElementById('list')!.insertAdjacentHTML('beforeend', html);
      return before;
    }, rows(3000));
    const count = () =>
      page.evaluate(
        (from) => (window as unknown as IWindow).__ev.length - from,
        before,
      );
    // the walk first, then the parts: up to the first part
    for (let i = 0; i < 5000 && (await count()) === 0; i++) await part();
    expect(await count()).toBe(1);
    await page.evaluate(() => {
      const btn = document.createElement('button');
      document.getElementById('list')!.appendChild(btn);
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      btn.remove(); // never sent: the click never gets an id
    });
    const clickedAt = Date.now();
    // a part every 100 ms for two seconds: each emits a mutation, and the batch is still held at the end
    while (Date.now() - clickedAt < 2000) {
      await new Promise((r) => setTimeout(r, 100));
      expect(await part()).toBe(true);
    }
    const after = await page.evaluate(
      (from) => (window as unknown as IWindow).__ev.slice(from),
      before,
    );
    const clickAt = after.findIndex(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.MouseInteraction,
    );
    expect(mutations(after.slice(0, clickAt)).length).toBeGreaterThan(5); // parts came before it
    expect(clickAt).toBeGreaterThan(-1); // a second after it came, while the parts still come
    expect(mutations(after.slice(clickAt + 1)).length).toBeGreaterThan(3);
    await page.close();
  });

  it('emits a small batch in its own task, as before', async () => {
    const page = await open();
    const inTask = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const before = w.__ev.length;
      document.getElementById('list')!.insertAdjacentHTML('beforeend', html);
      await Promise.resolve();
      return w.__ev.length - before;
    }, rows(5));
    expect(inTask).toBe(1);
    await page.close();
  });

  it('joins the batches of several tasks in one frame into one emit', async () => {
    const page = await open();
    const after = await page.evaluate(async () => {
      const w = window as unknown as IWindow;
      const before = w.__ev.length;
      const list = document.getElementById('list')!;
      const task = () =>
        new Promise<void>((r) => {
          const c = new MessageChannel();
          c.port1.onmessage = () => {
            c.port1.close();
            r();
          };
          c.port2.postMessage(0);
        });
      await new Promise((r) => requestAnimationFrame(r)); // start right after a frame: all tasks before the next one
      for (let k = 0; k < 5; k++) {
        list.insertAdjacentHTML(
          'beforeend',
          Array.from({ length: 25 }, (_, i) => `<p>c${k} ${i}</p>`).join(''),
        );
        await task();
      }
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      await new Promise((r) => setTimeout(r, 0));
      return w.__ev.slice(before);
    });
    expect(mutations(after)).toHaveLength(1);
    expect(added(after)).toHaveLength(250);
    await page.close();
  });

  it('masks text that a rule covers by the time the batch is emitted', async () => {
    const page = await open();
    const after = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const before = w.__ev.length;
      const list = document.getElementById('list')!;
      list.insertAdjacentHTML('beforeend', html);
      await Promise.resolve(); // captured in the clear
      list.classList.add('mask'); // masked before the frame
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      await new Promise((r) => setTimeout(r, 0));
      return w.__ev.slice(before);
    }, rows(30, 'SECRET'));
    expect(JSON.stringify(after)).not.toContain('SECRET');
    expect(added(after)).toHaveLength(60);
    await page.close();
  });

  it('masks a text change held with the batch when a rule covers it by the emit', async () => {
    const page = await open();
    const after = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const note = document.createElement('span');
      note.textContent = 'plain';
      document.body.appendChild(note);
      await new Promise((r) => setTimeout(r, 0)); // emitted (small)
      const before = w.__ev.length;
      document.getElementById('list')!.insertAdjacentHTML('beforeend', html);
      (note.firstChild as Text).data = 'HELD-SECRET';
      await Promise.resolve(); // captured in the clear, held with the large batch
      note.classList.add('mask');
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      await new Promise((r) => setTimeout(r, 0));
      return w.__ev.slice(before);
    }, rows(30));
    expect(JSON.stringify(after)).not.toContain('HELD-SECRET');
    expect(added(after)).toHaveLength(60);
    await page.close();
  });

  it('emits a deferred batch when recording stops before the frame', async () => {
    const page = await open();
    const after = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const before = w.__ev.length;
      document.getElementById('list')!.insertAdjacentHTML('beforeend', html);
      await Promise.resolve();
      w.__stop!();
      return w.__ev.slice(before);
    }, rows(30));
    expect(added(after)).toHaveLength(60);
    await page.close();
  });

  it('a checkout before the frame covers the batch: no add repeats a node the snapshot has', async () => {
    const page = await open();
    const after = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const before = w.__ev.length;
      document.getElementById('list')!.insertAdjacentHTML('beforeend', html);
      await Promise.resolve();
      w.rrweb.record.takeFullSnapshot(true);
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      await new Promise((r) => setTimeout(r, 0));
      return w.__ev.slice(before);
    }, rows(30));
    expect(after.filter((e) => e.type === EventType.FullSnapshot)).toHaveLength(
      1,
    );
    expect(JSON.stringify(after)).toContain('row 29');
    expect(added(after)).toEqual([]);
    await page.close();
  });

  it('emits within about 100 ms when no frame comes', async () => {
    const page = await open();
    const r = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      window.requestAnimationFrame = () => 0; // frames never come
      const before = w.__ev.length;
      const t0 = performance.now();
      document.getElementById('list')!.insertAdjacentHTML('beforeend', html);
      while (w.__ev.length === before && performance.now() - t0 < 2000)
        await new Promise((r) => setTimeout(r, 5));
      return { ms: performance.now() - t0, n: w.__ev.length - before };
    }, rows(30));
    expect(r.n).toBe(1);
    expect(r.ms).toBeGreaterThanOrEqual(90);
    expect(r.ms).toBeLessThan(1000);
    await page.close();
  });

  it('is off without `afterFrameMinNodes`', async () => {
    const page = await open({ sliceMutations: { budgetMs: 30 } });
    const inTask = await page.evaluate(async (html) => {
      const w = window as unknown as IWindow;
      const before = w.__ev.length;
      document.getElementById('list')!.insertAdjacentHTML('beforeend', html);
      await Promise.resolve();
      return w.__ev.length - before;
    }, rows(30));
    expect(inTask).toBe(1);
    await page.close();
  });
});
