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

// Real Chromium. Bugsee P20: sampling a canvas (`recordCanvas` with `sampling.canvas`) never breaks the host page: a
// sample that fails (tainted canvas, ...) is no unhandled rejection and does not stop the canvas from being sampled
// again, and the page's live WebGL canvas is read, never cleared.

interface IWindow extends Window {
  rrweb: {
    record: (
      options: recordOptions<eventWithTime>,
    ) => listenerHandler | undefined;
  };
  __ev: eventWithTime[];
  __stop?: listenerHandler;
  __clears: number;
}

describe('canvas sampling (real browser)', function () {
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

  async function open(setup: string, canvas: number | 'all' = 30) {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto('about:blank');
    await page.setContent(`<!DOCTYPE html><html><body></body></html>`);
    await page.evaluate(setup);
    await page.evaluate(code);
    await page.evaluate((c) => {
      const w = window as unknown as IWindow;
      w.__ev = [];
      w.__stop = w.rrweb.record({
        emit: (e) => w.__ev.push(e),
        recordCanvas: true,
        sampling: { canvas: c },
      });
    }, canvas);
    return { page, errors };
  }
  const sampled = (page: puppeteer.Page) =>
    page.evaluate(
      (src) =>
        (window as unknown as IWindow).__ev.filter(
          (e) =>
            e.type === src.inc &&
            (e.data as { source: number }).source === src.canvas,
        ).length,
      {
        inc: EventType.IncrementalSnapshot,
        canvas: IncrementalSource.CanvasMutation,
      },
    );
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('a failed sample is no unhandled rejection, and the canvas is sampled again', async () => {
    const { page, errors } = await open(`
      const real = window.createImageBitmap.bind(window);
      let calls = 0;
      window.createImageBitmap = (...a) =>
        ++calls <= 2
          ? Promise.reject(new DOMException('tainted', 'InvalidStateError'))
          : real(...a);
    `);
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 20;
      c.height = 20;
      c.getContext('2d')!.fillRect(0, 0, 10, 10);
      document.body.appendChild(c);
    });
    await wait(1500);
    expect(errors).toEqual([]);
    expect(await sampled(page)).toBeGreaterThan(0);
    await page.close();
  });

  it('a canvas that is unreadable (SecurityError) is not sampled again', async () => {
    const { page, errors } = await open(`
      window.__bitmapCalls = 0;
      window.createImageBitmap = () => {
        window.__bitmapCalls++;
        return Promise.reject(new DOMException('tainted', 'SecurityError'));
      };
    `);
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 20;
      c.height = 20;
      document.body.appendChild(c);
    });
    await wait(1000);
    expect(errors).toEqual([]);
    expect(
      await page.evaluate(
        () => (window as unknown as { __bitmapCalls: number }).__bitmapCalls,
      ),
    ).toBe(1);
    await page.close();
  });

  it('never clears the page’s WebGL canvas', async () => {
    const { page, errors } = await open(`
      window.__clears = 0;
      // a canvas that keeps no drawing buffer (the recorder cannot always force one)
      WebGLRenderingContext.prototype.getContextAttributes = () => ({ preserveDrawingBuffer: false });
      const clear = WebGLRenderingContext.prototype.clear;
      WebGLRenderingContext.prototype.clear = function (...a) {
        window.__clears++;
        return clear.apply(this, a);
      };
    `);
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 20;
      c.height = 20;
      document.body.appendChild(c);
      const gl = c.getContext('webgl', { preserveDrawingBuffer: false });
      if (!gl) throw new Error('no webgl');
    });
    await wait(800);
    expect(errors).toEqual([]);
    expect(
      await page.evaluate(() => (window as unknown as IWindow).__clears),
    ).toBe(0);
    await page.close();
  });

  it('drawImage of a tainted canvas (sampling "all") throws nothing into the page', async () => {
    const { page, errors } = await open('', 'all');
    await page.evaluate(() => {
      const src = document.createElement('canvas');
      src.width = 10;
      src.height = 10;
      src.toDataURL = () => {
        throw new DOMException(
          'Tainted canvases may not be exported.',
          'SecurityError',
        );
      };
      const dst = document.createElement('canvas');
      dst.width = 10;
      dst.height = 10;
      document.body.append(src, dst);
      dst.getContext('2d')!.drawImage(src, 0, 0);
    });
    await wait(300);
    expect(errors).toEqual([]);
    expect(await sampled(page)).toBeGreaterThan(0); // recorded, with an empty image
    await page.close();
  });

  it('a really tainted canvas (its bitmap cannot reach the worker): no page error, not sampled again until it is resized', async () => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.url().startsWith('https://other.example/'))
        void req.respond({
          status: 200,
          contentType: 'image/png',
          body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
            'base64',
          ),
        });
      else void req.continue();
    });
    await page.goto('about:blank');
    await page.setContent('<!DOCTYPE html><html><body></body></html>');
    await page.evaluate(`
      window.__loads = 0;
      const real = window.createImageBitmap.bind(window);
      window.createImageBitmap = (...a) => { window.__loads++; return real(...a); };
    `);
    await page.evaluate(code);
    await page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__ev = [];
      w.__stop = w.rrweb.record({
        emit: (e) => w.__ev.push(e),
        recordCanvas: true,
        sampling: { canvas: 30 },
      });
    });
    await page.evaluate(async () => {
      const img = new Image();
      img.src = 'https://other.example/x.png';
      await img.decode();
      const c = document.createElement('canvas');
      c.id = 'c';
      c.width = 20;
      c.height = 20;
      document.body.appendChild(c);
      c.getContext('2d')!.drawImage(img, 0, 0); // tainted
    });
    const loads = () =>
      page.evaluate(() => (window as unknown as { __loads: number }).__loads);
    await wait(1000);
    const settled = await loads();
    await wait(500);
    expect(await loads()).toBe(settled); // given up on
    expect(settled).toBeLessThan(5);
    await page.evaluate(() => {
      (document.getElementById('c') as HTMLCanvasElement).width = 21; // resets the bitmap, and the taint
    });
    await wait(500);
    expect(await loads()).toBeGreaterThan(settled);
    expect(errors).toEqual([]);
    await page.close();
  });

  it('a resize while a sample of a tainted canvas is in flight does not hide the canvas for good', async () => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.url().startsWith('https://other.example/'))
        void req.respond({
          status: 200,
          contentType: 'image/png',
          body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
            'base64',
          ),
        });
      else void req.continue();
    });
    await page.goto('about:blank');
    await page.setContent('<!DOCTYPE html><html><body></body></html>');
    // the first sample is resized right after its bitmap was taken (the taint is cleared by the resize)
    await page.evaluate(`
      window.__loads = 0;
      const real = window.createImageBitmap.bind(window);
      window.createImageBitmap = async (c, ...a) => {
        const bmp = await real(c, ...a);
        if (++window.__loads === 1) c.width = 40;
        return bmp;
      };
    `);
    await page.evaluate(code);
    await page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__ev = [];
      w.__stop = w.rrweb.record({
        emit: (e) => w.__ev.push(e),
        recordCanvas: true,
        sampling: { canvas: 30 },
      });
    });
    await page.evaluate(async () => {
      const img = new Image();
      img.src = 'https://other.example/x.png';
      await img.decode();
      const c = document.createElement('canvas');
      c.width = 20;
      c.height = 20;
      document.body.appendChild(c);
      c.getContext('2d')!.drawImage(img, 0, 0); // tainted
    });
    await wait(1000);
    // the canvas was resized (untainted, blank) during the first sample: it is sampled again
    expect(
      await page.evaluate(
        () => (window as unknown as { __loads: number }).__loads,
      ),
    ).toBeGreaterThan(3);
    expect(errors).toEqual([]);
    await page.close();
  });

  it('a canvas that failed at a size and is back at it, clean, is sampled again', async () => {
    const { page, errors } = await open(`
      window.__loads = 0;
      window.__fail = true;
      const real = window.createImageBitmap.bind(window);
      window.createImageBitmap = (...a) => {
        window.__loads++;
        return window.__fail
          ? Promise.reject(new DOMException('tainted', 'SecurityError'))
          : real(...a);
      };
    `);
    const loads = () =>
      page.evaluate(() => (window as unknown as { __loads: number }).__loads);
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.id = 'c';
      c.width = 20;
      c.height = 20;
      document.body.appendChild(c);
    });
    await wait(400);
    expect(await loads()).toBe(1); // failed at 20x20, given up on
    await page.evaluate(() => {
      (window as unknown as { __fail: boolean }).__fail = false;
      (document.getElementById('c') as HTMLCanvasElement).width = 21;
    });
    await wait(400);
    const sampledAt21 = await loads();
    expect(sampledAt21).toBeGreaterThan(1);
    await page.evaluate(() => {
      (document.getElementById('c') as HTMLCanvasElement).width = 20; // back at the size it failed at
    });
    await wait(400);
    expect(await loads()).toBeGreaterThan(sampledAt21 + 3);
    expect(errors).toEqual([]);
    await page.close();
  });
});
