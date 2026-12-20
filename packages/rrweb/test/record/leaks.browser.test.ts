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

// Real Chromium. Bugsee P21: nothing piles up across checkouts and restarts. Listeners (counted by wrapping
// addEventListener/removeEventListener), timers, frame requests and workers stay flat, and one navigation of an
// iframe after K checkouts is one attach event.

interface Probe {
  load: () => number;
  timers: () => number;
  frames: () => number;
  workers: () => number;
}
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
  __probe: Probe;
  __start: (canvas?: number | 'all') => void;
}

const PAGE = `<!DOCTYPE html><html><head>
<link rel="preload" as="style" href="/a.css">
</head><body>
<iframe id="f" src="/frame.html"></iframe>
<canvas id="c" width="20" height="20"></canvas>
</body></html>`;

// installed before rrweb: what is alive right now
const PROBE = `
(() => {
  const live = new Map(); // target -> Set of 'load' listeners
  const add = EventTarget.prototype.addEventListener;
  const rem = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (t, l, o) {
    if (t === 'load' && l && this.nodeName && /^(IFRAME|LINK)$/.test(this.nodeName)) {
      if (!live.has(this)) live.set(this, new Set());
      live.get(this).add(l);
    }
    return add.call(this, t, l, o);
  };
  EventTarget.prototype.removeEventListener = function (t, l, o) {
    if (t === 'load' && live.has(this)) live.get(this).delete(l);
    return rem.call(this, t, l, o);
  };
  const timers = new Set();
  const st = window.setTimeout, ct = window.clearTimeout;
  window.setTimeout = function (f, ms, ...a) {
    const id = st.call(window, (...x) => { timers.delete(id); return typeof f === 'function' ? f(...x) : undefined; }, ms, ...a);
    timers.add(id);
    return id;
  };
  window.clearTimeout = function (id) { timers.delete(id); return ct.call(window, id); };
  const frames = new Set();
  const raf = window.requestAnimationFrame, caf = window.cancelAnimationFrame;
  window.requestAnimationFrame = function (cb) {
    const id = raf.call(window, (t) => { frames.delete(id); cb(t); });
    frames.add(id);
    return id;
  };
  window.cancelAnimationFrame = function (id) { frames.delete(id); return caf.call(window, id); };
  let workers = 0;
  const W = window.Worker;
  window.Worker = class extends W {
    constructor(...a) { super(...a); workers++; }
    terminate() { workers--; return super.terminate(); }
  };
  window.__probe = {
    load: () => [...live.values()].reduce((n, s) => n + s.size, 0),
    timers: () => timers.size,
    frames: () => frames.size,
    workers: () => workers,
  };
})();`;

describe('P21: no leaks across checkouts and restarts (real browser)', function () {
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

  async function open(html = PAGE) {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (url.pathname === '/') {
        void req.respond({ contentType: 'text/html', body: html });
      } else if (url.pathname === '/a.css') {
        void req.respond({ contentType: 'text/css', body: 'a{color:red}' });
      } else if (url.pathname.startsWith('/pre')) {
        setTimeout(
          () =>
            void req.respond({
              contentType: 'text/css',
              body: '.p' + url.pathname.length + '{color:green}',
            }),
          300,
        );
      } else if (url.pathname === '/frame.html') {
        void req.respond({
          contentType: 'text/html',
          body: '<p>frame ' + Math.random() + '</p>',
        });
      } else {
        void req.respond({ status: 404, body: '' });
      }
    });
    await page.goto('http://rrweb.test/', { waitUntil: 'load' });
    // the probe goes in before rrweb: it must see every listener rrweb adds
    await page.evaluate(PROBE);
    await page.evaluate(code);
    await page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__ev = [];
      w.__start = (canvas) => {
        w.__stop = w.rrweb.record({
          emit: (e) => w.__ev.push(e),
          recordCanvas: canvas !== undefined,
          ...(canvas !== undefined ? { sampling: { canvas } } : {}),
        });
      };
    });
    return { page, errors };
  }

  const probe = (page: puppeteer.Page) =>
    page.evaluate(() => {
      const p = (window as unknown as IWindow).__probe;
      return {
        load: p.load(),
        timers: p.timers(),
        frames: p.frames(),
        workers: p.workers(),
      };
    });
  const settle = (page: puppeteer.Page, ms = 400) =>
    page.evaluate(
      (t) => new Promise((r) => setTimeout(r, t)),
      ms,
    ) as Promise<unknown>;
  const attaches = (page: puppeteer.Page) =>
    page.evaluate(
      (src) =>
        (window as unknown as IWindow).__ev.filter(
          (e) =>
            e.type === src.inc &&
            (e.data as { source: number }).source === src.mutation &&
            (e.data as { isAttachIframe?: boolean }).isAttachIframe,
        ).length,
      {
        inc: EventType.IncrementalSnapshot,
        mutation: IncrementalSource.Mutation,
      },
    );

  it('20 checkouts: one load listener per iframe and link, and one navigation is one attach', async () => {
    const { page, errors } = await open();
    await page.evaluate(() => (window as unknown as IWindow).__start());
    await settle(page);
    const first = await probe(page);
    for (let i = 0; i < 20; i++) {
      await page.evaluate(() =>
        (window as unknown as IWindow).rrweb.record.takeFullSnapshot(true),
      );
    }
    await settle(page);
    const after = await probe(page);
    // flat: the same number of load listeners (the iframe and the preload link) as after the first snapshot
    expect(after.load).toBe(first.load);
    expect(after.load).toBeLessThanOrEqual(2);
    expect(after.timers).toBeLessThanOrEqual(first.timers);

    const before = await attaches(page);
    await page.evaluate(() => {
      (document.getElementById('f') as HTMLIFrameElement).src =
        '/frame.html?next';
    });
    await settle(page, 800);
    expect((await attaches(page)) - before).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });

  it('a preload stylesheet link is not re-emitted by a timer after each snapshot', async () => {
    const { page } = await open();
    await page.evaluate(() => (window as unknown as IWindow).__start());
    for (let i = 0; i < 5; i++) {
      await page.evaluate(() =>
        (window as unknown as IWindow).rrweb.record.takeFullSnapshot(true),
      );
    }
    // the timeout of a stylesheet load is 5s: wait past it
    await settle(page, 5600);
    const linkEmits = await page.evaluate(
      (src) =>
        (window as unknown as IWindow).__ev.filter(
          (e) =>
            e.type === src.inc &&
            (e.data as { source: number }).source === src.mutation &&
            (e.data as { adds: unknown[] }).adds.some((a) =>
              JSON.stringify(a).includes('preload'),
            ),
        ).length,
      {
        inc: EventType.IncrementalSnapshot,
        mutation: IncrementalSource.Mutation,
      },
    );
    expect(linkEmits).toBe(0);
    expect((await probe(page)).load).toBeLessThanOrEqual(2);
    await page.close();
  });

  it('10 stop/start cycles: nothing is left behind by a stopped recording', async () => {
    const { page, errors } = await open();
    const baseline = await probe(page);
    for (let i = 0; i < 10; i++) {
      await page.evaluate(() => (window as unknown as IWindow).__start(30));
      await settle(page, 150);
      await page.evaluate(() => {
        (window as unknown as IWindow).rrweb.record.takeFullSnapshot(true);
        (window as unknown as IWindow).__stop!();
      });
      const stopped = await probe(page);
      expect(stopped.load).toBe(baseline.load);
      expect(stopped.frames).toBe(baseline.frames);
      expect(stopped.workers).toBe(baseline.workers);
    }
    await settle(page, 6000); // the timers a stopped recording had left are over
    const end = await probe(page);
    expect(end.timers).toBe(baseline.timers);

    // an iframe that loads after the stop is not recorded
    const events = await page.evaluate(
      () => (window as unknown as IWindow).__ev.length,
    );
    await page.evaluate(() => {
      (document.getElementById('f') as HTMLIFrameElement).src = '/frame.html?x';
    });
    await settle(page, 800);
    expect(
      await page.evaluate(() => (window as unknown as IWindow).__ev.length),
    ).toBe(events);
    expect(errors).toEqual([]);
    await page.close();
  });

  it('recordCanvas with sampling "all": the frame loops end at stop', async () => {
    const { page } = await open();
    const baseline = await probe(page);
    for (let i = 0; i < 5; i++) {
      await page.evaluate(() => (window as unknown as IWindow).__start('all'));
      await settle(page, 100);
      expect((await probe(page)).frames).toBeGreaterThan(baseline.frames);
      await page.evaluate(() => (window as unknown as IWindow).__stop!());
      expect((await probe(page)).frames).toBe(baseline.frames);
    }
    await page.close();
  });

  it('a removed iframe releases its attachShadow patch (its realm is not kept)', async () => {
    const { page } = await open();
    await page.evaluate(() => (window as unknown as IWindow).__start());
    await settle(page);
    const patched = await page.evaluate(async () => {
      const iframe = document.getElementById('f') as HTMLIFrameElement;
      const proto = (
        iframe.contentWindow as unknown as {
          Element: {
            prototype: { attachShadow: { __rrweb_original__?: unknown } };
          };
        }
      ).Element.prototype;
      const win = iframe.contentWindow as unknown as typeof window;
      const was = !!proto.attachShadow.__rrweb_original__;
      iframe.remove();
      await new Promise((r) => setTimeout(r, 300));
      const now = !!(
        win.Element.prototype as unknown as {
          attachShadow: { __rrweb_original__?: unknown };
        }
      ).attachShadow.__rrweb_original__;
      return { was, now };
    });
    expect(patched).toEqual({ was: true, now: false });
    await page.close();
  });

  const cssTextEmits = (page: puppeteer.Page) =>
    page.evaluate(
      () =>
        JSON.stringify((window as unknown as IWindow).__ev).split(
          '_cssText":".p',
        ).length - 1,
    );

  for (const [name, onload] of [
    ['a delayed swap', "setTimeout(()=>{this.rel='stylesheet'},800)"],
    ['the inline swap', "this.rel='stylesheet'"],
  ]) {
    it(`a preload link that becomes a stylesheet (${name}) has its CSS captured once`, async () => {
      const { page } = await open(
        `<!DOCTYPE html><html><head><link rel="preload" as="style" href="/pre.css" onload="${onload}"></head><body></body></html>`,
      );
      await page.evaluate(() => (window as unknown as IWindow).__start());
      await settle(page, 2500);
      expect(await cssTextEmits(page)).toBe(1);
      await page.close();
    });
  }
});
