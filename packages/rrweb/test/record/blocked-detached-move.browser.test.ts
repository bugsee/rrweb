import * as fs from 'fs';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import type { recordOptions } from '../../src/types';
import type { eventWithTime, listenerHandler } from '@rrweb/types';
import { launchPuppeteer } from '../utils';

// Real Chromium (the jsdom suite is unblock-record.test.ts), Bugsee P10: content built in a container, moved into a
// blocked element and the container removed, all in one task, is not recorded. The record's target is detached when
// the observer callback runs, so only the emit-time check against the live DOM can see the blocked ancestor.

interface IWindow extends Window {
  rrweb: {
    record: (
      options: recordOptions<eventWithTime>,
    ) => listenerHandler | undefined;
  };
  emit: (e: eventWithTime) => undefined;
}

const SECRET = 'BROWSER-DETACHED-SECRET';
const CONTROL = 'BROWSER-DETACHED-CONTROL';

describe('content moved into a blocked element through a detached container (real browser)', function () {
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

  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['blockClass', {}, 'rr-block'],
    ['blockSelector', { blockSelector: '.blk' }, 'blk'],
    [
      'blockSelector + unblockSelector',
      { blockSelector: '.blk', unblockSelector: '.ub' },
      'blk',
    ],
  ];

  for (const [name, options, cls] of cases) {
    it(name, async () => {
      const page = await browser.newPage();
      await page.goto('about:blank');
      await page.setContent(
        `<!DOCTYPE html><html><body><div id="b" class="${cls}"></div><main id="app"></main></body></html>`,
      );
      await page.evaluate(code);
      const events: eventWithTime[] = [];
      await page.exposeFunction('emit', (e: eventWithTime) => {
        events.push(e);
      });
      await page.evaluate((opts) => {
        (window as unknown as IWindow).rrweb.record({
          emit: (e) => (window as unknown as IWindow).emit(e),
          ...opts,
        });
      }, options);
      await page.evaluate(
        (secret, control) => {
          const move = (into: Element, markup: string) => {
            const tmp = document.createElement('div');
            into.appendChild(tmp);
            tmp.innerHTML = markup;
            into.appendChild(tmp.firstChild!);
            tmp.remove();
          };
          move(
            document.getElementById('b')!,
            `<span>${secret}<b>${secret}</b></span>`,
          );
          move(document.getElementById('app')!, `<span>${control}</span>`);
        },
        SECRET,
        CONTROL,
      );
      await new Promise((r) => setTimeout(r, 200));
      const text = JSON.stringify(events);
      expect(text).toContain(CONTROL); // the same pattern into a visible element is recorded
      expect(text).not.toContain(SECRET);
      await page.close();
    });
  }
});
