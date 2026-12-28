/**
 * Two recordings that a faster jump over scroll events can get wrong: one that
 * leaves out scrolls (RP4, taken back) and one that restores positions itself.
 *
 * Run with:  BROWSER=webkit yarn test:webkit  (in packages/rrweb)
 */
import * as fs from 'fs';
import * as path from 'path';
import { chromium, webkit, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const browserType = process.env.BROWSER === 'webkit' ? webkit : chromium;

describe('scroll positions after a jump', () => {
  vi.setConfig({ testTimeout: 30_000 });
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    browser = await browserType.launch({ headless: true });
    page = await browser.newPage();
    await page.goto('about:blank');
    await page.addScriptTag({
      content: fs.readFileSync(
        path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
        'utf8',
      ),
    });
    await page.evaluate(`
      var T = 1700000000000;
      var el = (id, tagName, style, childNodes) => ({ type: 2, id, tagName, attributes: { style }, childNodes: childNodes || [] });
      var doc = (id, childNodes) => ({ type: 0, id, childNodes: [el(id + 1, 'html', '', [el(id + 2, 'head', ''), el(id + 3, 'body', '', childNodes)])] });
      var box = (id) => el(id, 'div', 'height:150px;width:200px;overflow:auto', [el(id + 1, 'div', 'height:3900px;width:900px')]);
      var load = (t, node, top) => [
        { type: 4, timestamp: T + t, data: { href: 'http://localhost', width: 1280, height: 400 } },
        { type: 2, timestamp: T + t, data: { initialOffset: { left: 0, top }, node } },
      ];
      var scroll = (t, id, y) => ({ type: 3, timestamp: T + t, data: { source: 3, id, x: 0, y } });
      var change = (t, d) => ({ type: 3, timestamp: T + t, data: Object.assign({ source: 0, texts: [], attributes: [], removes: [], adds: [] }, d) });
      var end = (t) => ({ type: 5, timestamp: T + t, data: { tag: 'end', payload: {} } });
      // reads the positions after each jump
      var replay = async (events, useVirtualDom, jumps, read) => {
        const root = document.body.appendChild(document.createElement('div'));
        const r = new rrweb.Replayer(events, { root, useVirtualDom, showWarning: false });
        try {
          await new Promise((resolve) => setTimeout(resolve, 40));
          const results = [];
          for (const to of jumps) {
            r.pause(to);
            await new Promise((resolve) => setTimeout(resolve, 40));
            results.push(read(r.iframe.contentDocument));
          }
          return results;
        } finally {
          r.destroy();
          root.remove();
        }
      };
    `);
  });

  afterAll(async () => {
    await browser.close();
  });

  for (const useVirtualDom of [false, true]) {
    // WebKit loses the page's position if the first box scroll is left out
    it(`keeps the position of a short page (virtual DOM: ${useVirtualDom})`, async () => {
      const at = await page.evaluate(`replay([
        ...load(0, doc(1, [box(11), el(13, 'div', 'height:310px')]), 45),
        scroll(50, 11, 2597),
        change(100, { adds: [
          { parentId: 4, nextId: null, node: el(20, 'div', 'height:100px;overflow:auto') },
          { parentId: 20, nextId: null, node: el(21, 'div', 'height:2000px') },
        ] }),
        scroll(150, 11, 3437),
        change(200, { attributes: [{ id: 21, attributes: { style: 'height:5050px;width:900px' } }] }),
        end(700),
      ], ${useVirtualDom}, [201], (d) => ({
        page: d.defaultView.scrollY,
        box: d.body.firstElementChild.scrollTop,
      }))`);
      expect(at).toEqual([{ page: 45, box: 3437 }]);
    });

    // the ids start again after a reload, so both frames have the same ones
    it(`does not carry a frame's position over a page reload (virtual DOM: ${useVirtualDom})`, async () => {
      const at = await page.evaluate(`(() => {
        const outer = () => doc(1, [box(11), el(5, 'iframe', 'width:400px;height:200px')]);
        const frame = (t) => change(t, { isAttachIframe: true, adds: [
          { parentId: 5, nextId: null, node: doc(100, [el(110, 'div', 'height:2000px')]) },
        ] });
        return replay([
          ...load(0, outer(), 0),
          frame(50),
          scroll(100, 100, 300),
          scroll(150, 11, 100),
          scroll(200, 11, 200),
          ...load(1000, outer(), 0),
          frame(1050),
          scroll(1100, 11, 100),
          scroll(1150, 11, 200),
          end(1700),
        ], ${useVirtualDom}, [250, 1200], (d) => ({
          frame: d.querySelector('iframe').contentWindow.scrollY,
          box: d.body.firstElementChild.scrollTop,
        }));
      })()`);
      expect(at).toEqual([
        { frame: 300, box: 200 }, // before the reload
        { frame: 0, box: 200 },
      ]);
    });
  }
});
