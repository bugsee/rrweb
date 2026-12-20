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

// Real Chromium. Bugsee P27: a canvas moved between a blocked ancestor and the page within the tick that a canvas
// setter is deferred by. Everything recorded for a canvas is searched for what was done to it while it was blocked.

interface IWindow extends Window {
  rrweb: {
    record: (
      options: recordOptions<eventWithTime>,
    ) => listenerHandler | undefined;
  };
  __ev: eventWithTime[];
}

describe('blocked canvas, moved within a tick (real browser)', function () {
  vi.setConfig({ testTimeout: 60_000 });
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

  async function run(
    body: string,
    act: string,
    sampling: number | 'all' = 'all',
    opts: { blockSelector?: string; pre?: string } = {},
  ) {
    const page = await browser.newPage();
    await page.goto('about:blank');
    await page.setContent(`<!DOCTYPE html><html><body>${body}</body></html>`);
    await page.evaluate(code);
    if (opts.pre) await page.evaluate(opts.pre);
    await page.evaluate(
      (c, sel) => {
        const w = window as unknown as IWindow;
        w.__ev = [];
        w.rrweb.record({
          emit: (e) => w.__ev.push(e),
          recordCanvas: true,
          blockSelector: sel,
          sampling: { canvas: c },
        });
      },
      sampling as never,
      opts.blockSelector ?? '.blk',
    );
    await page.evaluate(act); // one synchronous task
    await new Promise((r) => setTimeout(r, 600));
    const text = await page.evaluate(() =>
      JSON.stringify((window as unknown as IWindow).__ev),
    );
    const canvasEvents = await page.evaluate(
      (src) =>
        JSON.stringify(
          (window as unknown as IWindow).__ev.filter(
            (e) =>
              e.type === src.inc &&
              (e.data as { source: number }).source === src.canvas,
          ),
        ),
      {
        inc: EventType.IncrementalSnapshot,
        canvas: IncrementalSource.CanvasMutation,
      },
    );
    await page.close();
    return { text, canvasEvents };
  }

  const move = `document.body.appendChild(document.getElementById('c'));`;

  describe('2D setters', () => {
    const body = `<div class="blk" id="b"><canvas id="c" width="50" height="50"></canvas></div>`;
    it('set while blocked, moved out in the same task: not recorded', async () => {
      const { canvasEvents } = await run(
        body,
        `const c = document.getElementById('c'); const ctx = c.getContext('2d');
         ctx.font = '12px BLOCKEDFONT'; ${move}`,
      );
      expect(canvasEvents).not.toContain('BLOCKEDFONT');
    });
    it('set while unblocked, moved into a blocked ancestor in the same task: not recorded', async () => {
      const { canvasEvents } = await run(
        `<div class="blk" id="b"></div><canvas id="c" width="50" height="50"></canvas>`,
        `const c = document.getElementById('c'); const ctx = c.getContext('2d');
         ctx.font = '12px MOVEDINFONT'; document.getElementById('b').appendChild(c);`,
      );
      expect(canvasEvents).not.toContain('MOVEDINFONT');
    });
    it('control: set on an unblocked canvas is recorded', async () => {
      const { canvasEvents } = await run(
        `<canvas id="c" width="50" height="50"></canvas>`,
        `document.getElementById('c').getContext('2d').font = '12px OPENFONT'`,
      );
      expect(canvasEvents).toContain('OPENFONT');
    });
    it('a method called while blocked is not recorded after a move out (checked when called)', async () => {
      const { canvasEvents } = await run(
        body,
        `const c = document.getElementById('c'); const ctx = c.getContext('2d');
         ctx.fillText('BLOCKEDTEXT', 1, 10); ${move}`,
      );
      expect(canvasEvents).not.toContain('BLOCKEDTEXT');
    });
  });

  describe('hardening', () => {
    it('an invalid blockSelector never throws into the page from a setter: the value is set, nothing recorded', async () => {
      const { text, canvasEvents } = await run(
        `<canvas id="c" width="50" height="50"></canvas>`,
        `window.__r = (() => { try { const ctx = window.__ctx; ctx.font = '12px INVALIDSELFONT'; return ctx.font; } catch (e) { return 'THREW ' + e.name; } })();
         document.title = window.__r;`,
        'all',
        {
          blockSelector: '[',
          pre: `window.__ctx = document.getElementById('c').getContext('2d');`,
        },
      );
      expect(text).not.toContain('THREW');
      expect(canvasEvents).not.toContain('INVALIDSELFONT');
    });
    it('the page value is set with an invalid blockSelector', async () => {
      const page = await browser.newPage();
      await page.goto('about:blank');
      await page.setContent('<canvas id="c"></canvas>');
      await page.evaluate(code);
      const font = await page.evaluate(() => {
        const ctx = (
          document.getElementById('c') as HTMLCanvasElement
        ).getContext('2d')!;
        const w = window as unknown as IWindow;
        w.__ev = [];
        w.rrweb.record({
          emit: (e) => w.__ev.push(e),
          recordCanvas: true,
          blockSelector: '[',
        });
        ctx.font = '12px serif';
        return ctx.font;
      });
      expect(font).toBe('12px serif');
      await page.close();
    });
    it('commands queued while visible are dropped when the canvas is blocked by the flush', async () => {
      const { canvasEvents } = await run(
        `<div class="blk" id="b"></div><canvas id="c" width="50" height="50"></canvas>`,
        `const c = document.getElementById('c'); const ctx = c.getContext('2d');
         ctx.fillText('MOVEDINTEXT', 1, 10); document.getElementById('b').appendChild(c);`,
      );
      expect(canvasEvents).not.toContain('MOVEDINTEXT');
    });
    it('WebGL: a blocked flush keeps the object-making commands (identity) and drops the rest', async () => {
      const { canvasEvents } = await run(
        `<div class="blk" id="b"></div><canvas id="c" width="50" height="50"></canvas>`,
        `const c = document.getElementById('c'); const gl = c.getContext('webgl');
         const sh = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(sh, 'SHADERSECRETSRC');
         document.getElementById('b').appendChild(c);`,
      );
      expect(canvasEvents).toContain('createShader');
      expect(canvasEvents).not.toContain('shaderSource');
      expect(canvasEvents).not.toContain('SHADERSECRETSRC');
    });
    it('control: queued commands of a canvas that stays visible are flushed', async () => {
      const { canvasEvents } = await run(
        `<canvas id="c" width="50" height="50"></canvas>`,
        `document.getElementById('c').getContext('2d').fillText('STAYSTEXT', 1, 10);`,
      );
      expect(canvasEvents).toContain('STAYSTEXT');
    });
  });

  describe('WebGL setters', () => {
    const body = `<div class="blk" id="b"><canvas id="c" width="50" height="50"></canvas></div>`;
    for (const ctxName of ['webgl', 'webgl2']) {
      it(`${ctxName}: set while blocked, moved out in the same task: not recorded`, async () => {
        const { canvasEvents } = await run(
          body,
          `const c = document.getElementById('c'); const gl = c.getContext('${ctxName}');
           if (!('drawingBufferColorSpace' in gl)) throw new Error('no accessor');
           gl.drawingBufferColorSpace = 'display-p3'; ${move}`,
        );
        expect(canvasEvents).not.toContain('display-p3');
      });
      it(`${ctxName}: control, unblocked`, async () => {
        const { canvasEvents } = await run(
          `<canvas id="c" width="50" height="50"></canvas>`,
          `const gl = document.getElementById('c').getContext('${ctxName}');
           gl.drawingBufferColorSpace = 'display-p3';`,
        );
        expect(canvasEvents).toContain('display-p3');
      });
    }
  });

  describe('sampling (FPS mode)', () => {
    it('a blocked canvas is never sampled, and one moved out is sampled as it is then', async () => {
      const blockedOnly = await run(
        `<div class="blk"><canvas id="c" width="50" height="50"></canvas></div>`,
        `const ctx = document.getElementById('c').getContext('2d'); ctx.fillStyle = '#ff0000'; ctx.fillRect(0,0,50,50);`,
        30,
      );
      expect(blockedOnly.canvasEvents).not.toContain('ImageBitmap');
      const movedOut = await run(
        `<div class="blk"><canvas id="c" width="50" height="50"></canvas></div>`,
        `const c = document.getElementById('c'); const ctx = c.getContext('2d'); ctx.fillStyle = '#ff0000'; ctx.fillRect(0,0,50,50); document.body.appendChild(c);`,
        30,
      );
      expect(movedOut.canvasEvents).toContain('ImageBitmap'); // unblocked now: recorded like any visible canvas
    });
  });
});
