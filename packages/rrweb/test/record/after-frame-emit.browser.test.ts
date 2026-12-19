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
