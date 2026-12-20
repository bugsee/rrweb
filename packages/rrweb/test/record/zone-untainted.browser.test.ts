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

// Real Chromium. Bugsee P22: (1) with a Zone.js-like patch on the page, no recorder task goes through the patched
// functions during a sliced snapshot and a sliced mutation batch; (2) a page that replaced `window.Proxy` does not
// break the stylesheet and style declaration hooks.

interface IWindow extends Window {
  rrweb: {
    record: (
      options: recordOptions<eventWithTime>,
    ) => listenerHandler | undefined;
  };
  __ev: eventWithTime[];
  __zone: { hits: string[] };
}

const ZONE = `
(() => {
  // a newer Chrome has scheduler.yield (the recorder prefers it); this exercises the MessageChannel path of older ones
  try { delete Scheduler.prototype.yield; } catch (e) {}
  const hits = [];
  window.__zone = { hits };
  window.Zone = { __symbol__: (n) => '__zone_symbol__' + n };
  for (const name of ['setTimeout', 'requestAnimationFrame', 'queueMicrotask']) {
    const orig = window[name];
    window['__zone_symbol__' + name] = orig;
    window[name] = function (cb, ...r) { hits.push(name); return orig.call(window, cb, ...r); };
  }
  // zone.js patches event target listeners, and the on<event> properties of message ports
  const origAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype['__zone_symbol__addEventListener'] = origAdd;
  EventTarget.prototype.addEventListener = function (type, ...r) {
    if (this instanceof MessagePort) hits.push('port.addEventListener:' + type);
    return origAdd.call(this, type, ...r);
  };
  const d = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  Object.defineProperty(MessagePort.prototype, 'onmessage', {
    configurable: true,
    get: d.get,
    set(v) { hits.push('port.onmessage'); d.set.call(this, v); },
  });
})();
`;

// poll with evaluate (puppeteer's waitForFunction polls with rAF, which this page patches)
async function waitFor(page: puppeteer.Page, fn: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (await page.evaluate(fn)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out');
}

const rows = (n: number, tag: string) =>
  Array.from({ length: n }, (_, i) => `<p>${tag}${i}</p>`).join('');

describe('P22 (real browser)', function () {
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

  async function open(before: string) {
    const page = await browser.newPage();
    await page.goto('about:blank');
    await page.evaluate(before); // the page's own patches, in place before the recorder is loaded
    await page.setContent(
      `<!DOCTYPE html><html><head><style id="s"></style></head><body><div id="list">${rows(
        600,
        'snap',
      )}</div></body></html>`,
    );
    await page.evaluate(code);
    return page;
  }

  it('no recorder task goes through Zone-patched functions (sliced snapshot and sliced mutation batch)', async () => {
    for (const withOriginals of [true, false]) {
      const page = await open(
        withOriginals
          ? ZONE
          : ZONE.replace(
              "window['__zone_symbol__' + name] = orig;",
              '',
            ).replace(
              "EventTarget.prototype['__zone_symbol__addEventListener'] = origAdd;",
              '',
            ),
      );
      try {
        await page.evaluate(() => {
          const w = window as unknown as IWindow;
          w.__ev = [];
          w.rrweb.record({
            emit: (e) => w.__ev.push(e),
            sliceSnapshot: { budgetMs: 0 },
            sliceMutations: { budgetMs: 0 },
          });
        });
        await waitFor(page, () =>
          (window as unknown as IWindow).__ev.some((e) => e.type === 2),
        );
        await page.evaluate(() => {
          document
            .getElementById('list')!
            .insertAdjacentHTML(
              'beforeend',
              Array.from({ length: 600 }, (_, i) => `<p>mut${i}</p>`).join(''),
            );
        });
        await waitFor(page, () =>
          JSON.stringify(
            (window as unknown as IWindow).__ev.filter(
              (e) => e.type === 3 && e.data.source === 0,
            ),
          ).includes('mut599'),
        );
        const hits = await page.evaluate(
          () => (window as unknown as IWindow).__zone.hits,
        );
        if (withOriginals) expect(hits).toEqual([]);
        // control: the harness does see recorder tasks when no originals are exposed
        else expect(hits.length).toBeGreaterThan(0);
      } finally {
        await page.close();
      }
    }
  });

  it('stylesheet and style declaration hooks work when the page replaced window.Proxy', async () => {
    const page = await open(`window.Proxy = function Proxy() { return {}; };`);
    try {
      const r = await page.evaluate(() => {
        const w = window as unknown as IWindow;
        w.__ev = [];
        w.rrweb.record({ emit: (e) => w.__ev.push(e) });
        const sheet = (document.getElementById('s') as HTMLStyleElement)
          .sheet as CSSStyleSheet;
        const idx = sheet.insertRule('.a { color: red }', 0);
        (sheet.cssRules[0] as CSSStyleRule).style.setProperty('color', 'blue');
        sheet.deleteRule(0);
        return {
          idx,
          proxyBroken: String(window.Proxy).includes('return {}'),
        };
      });
      expect(r).toEqual({ idx: 0, proxyBroken: true });
      await waitFor(page, () =>
        (window as unknown as IWindow).__ev.some(
          (e) => e.type === 3 && e.data.source === 13,
        ),
      );
      const sources = await page.evaluate(() =>
        (window as unknown as IWindow).__ev.map(
          (e) => (e.data as { source?: number }).source,
        ),
      );
      expect(sources).toContain(IncrementalSource.StyleSheetRule);
      expect(sources).toContain(IncrementalSource.StyleDeclaration);
      expect(
        await page.evaluate(() => document.querySelectorAll('iframe').length),
      ).toBe(0);
    } finally {
      await page.close();
    }
  });
});
