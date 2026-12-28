/**
 * RP7: a jump over several scrolls must not lose a scroll position. WebKit
 * loses the one of a short page when other elements scroll and change after it.
 *
 * Run with:  BROWSER=webkit yarn test:webkit  (in packages/rrweb)
 * BROWSER=firefox shows the problem of a frame that loads another page; there
 * is no CI job for it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { chromium, firefox, webkit, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const browserType =
  { webkit, firefox }[process.env.BROWSER as string] ?? chromium;

describe('a jump keeps the scroll position of a short page', () => {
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
      var el = (id, tagName, style, childNodes, more) => Object.assign({ type: 2, id, tagName, attributes: { style }, childNodes: childNodes || [] }, more);
      // a document 400px high; the block of the height given makes it a little longer
      var doc = (id, block, where) => {
        const box = el(id + 10, 'div', 'height:150px;width:200px;overflow:auto', [el(id + 11, 'div', 'height:3900px;width:900px')], where === 'shadow' ? { isShadow: true } : {});
        const first = where === 'shadow' ? el(id + 9, 'div', '', [box], { isShadowHost: true }) : box;
        return { type: 0, id, childNodes: [el(id + 1, 'html', '', [el(id + 2, 'head', ''), el(id + 3, 'body', '', [first, el(id + 12, 'div', 'height:' + block + 'px')])])] };
      };
      // the page scrolls, a box scrolls, a block is added, the box scrolls again, the block changes
      var recording = (block, top, how, where, gap) => {
        const inFrame = where === 'frame';
        const id = inFrame ? 100 : 1;
        const inner = doc(id, block, where);
        const outer = inFrame ? { type: 0, id: 1, childNodes: [el(2, 'html', '', [el(3, 'head', ''), el(4, 'body', 'margin:0', [el(5, 'iframe', 'border:0;width:1280px;height:400px')])])] } : inner;
        const events = [
          { type: 4, timestamp: T, data: { href: 'http://localhost', width: 1280, height: 400 } },
          { type: 2, timestamp: T, data: { initialOffset: { left: 0, top: how === 'snapshot' ? top : 0 }, node: outer } },
        ];
        let t = T;
        const add = (data) => events.push({ type: 3, timestamp: (t += 50), data });
        const mut = (d) => add(Object.assign({ source: 0, texts: [], attributes: [], removes: [], adds: [] }, d));
        if (inFrame) mut({ isAttachIframe: true, adds: [{ parentId: 5, nextId: null, node: inner }] });
        if (how === 'scroll') add({ source: 3, id, x: 0, y: top });
        const scrolled = t - T;
        t += gap || 0;
        add({ source: 3, id: id + 10, x: 157, y: 2597 });
        mut({ adds: [
          { parentId: id + 3, nextId: null, node: el(id + 20, 'div', 'height:100px;overflow:auto') },
          { parentId: id + 20, nextId: null, node: el(id + 21, 'div', 'height:2000px') },
        ] });
        add({ source: 3, id: id + 10, x: 192, y: 3437 });
        mut({ attributes: [{ id: id + 21, attributes: { style: 'height:5050px;width:900px' } }] });
        const end = t - T + 1;
        events.push({ type: 5, timestamp: t + 500, data: { tag: 'end', payload: {} } });
        return { events, scrolled: scrolled + 1, end };
      };
      var tops = async (useVirtualDom, block, top, how, where, jumps) => {
        const { events, scrolled, end } = recording(block, top, how, where);
        const root = document.body.appendChild(document.createElement('div'));
        const r = new rrweb.Replayer(events, { root, useVirtualDom, showWarning: false });
        await new Promise((resolve) => setTimeout(resolve, 40));
        for (const to of jumps) {
          r.pause({ start: 0, scrolled, end }[to]);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const top0 = r.iframe.contentDocument;
        const d = where === 'frame' ? top0.querySelector('iframe').contentDocument : top0;
        const box = (where === 'shadow' ? d.querySelector('body > div').shadowRoot : d.body).firstElementChild;
        const result = { page: d.defaultView.scrollY, box: box.scrollTop };
        r.destroy();
        root.remove();
        return result;
      };
    `);
  });

  for (const useVirtualDom of [false, true]) {
    it(`a jump over a later full snapshot (virtual DOM: ${useVirtualDom})`, async () => {
      const at = await page.evaluate(`(async () => {
      const first = recording(310, 0, 'snapshot', 'page').events.slice(0, 2);
      const { events, end } = recording(310, 45, 'snapshot', 'page');
      events.forEach((e) => { e.timestamp += 1000; });
      const root = document.body.appendChild(document.createElement('div'));
      const r = new rrweb.Replayer([...first, ...events], { root, useVirtualDom: ${useVirtualDom}, showWarning: false });
      await new Promise((resolve) => setTimeout(resolve, 40));
      r.pause(1000 + end);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const at = r.iframe.contentWindow.scrollY;
      r.destroy();
      root.remove();
      return at;
    })()`);
      expect(at).toBe(45);
    });

    for (const [top, expected] of [
      [45, 45],
      [90, 76], // further than the page can scroll at that time
    ])
      it(`a page that live playback scrolled to ${top} before the jump (virtual DOM: ${useVirtualDom})`, async () => {
        const at = await page.evaluate(`(async () => {
        const { events, end } = recording(310, ${top}, 'scroll', 'page', 3000);
        const root = document.body.appendChild(document.createElement('div'));
        const r = new rrweb.Replayer(events, { root, useVirtualDom: ${useVirtualDom}, showWarning: false });
        await new Promise((resolve) => setTimeout(resolve, 40));
        r.play();
        const { contentWindow } = r.iframe;
        for (let i = 0, last = -1; i < 100 && (last <= 0 || last !== contentWindow.scrollY); i++) {
          last = contentWindow.scrollY;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const played = contentWindow.scrollY;
        r.pause(end);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const jumped = contentWindow.scrollY;
        r.destroy();
        root.remove();
        return { played, jumped };
      })()`);
        expect(at).toEqual({ played: expected, jumped: expected });
      });
  }

  for (const useVirtualDom of [false, true])
    it(`a frame scrolled while it is hidden during a jump (virtual DOM: ${useVirtualDom})`, async () => {
      const at = (await page.evaluate(`(async () => {
        const { events } = recording(310, 45, 'scroll', 'frame');
        const add = (t, data) => ({ type: 3, timestamp: T + t, data });
        const style = (t, s) => add(t, { source: 0, texts: [], removes: [], adds: [], attributes: [{ id: 5, attributes: { style: 'border:0;width:1280px;height:400px;' + s } }] });
        const list = [
          ...events.slice(0, 4), // the frame is there and scrolled to 45
          add(300, { source: 3, id: 110, x: 0, y: 50 }),
          style(310, 'display:none'),
          add(320, { source: 3, id: 100, x: 0, y: 70 }),
          add(330, { source: 3, id: 110, x: 0, y: 80 }),
          style(340, ''),
          { type: 5, timestamp: T + 900, data: { tag: 'end', payload: {} } },
        ];
        const twoJumps = async (events) => {
          const root = document.body.appendChild(document.createElement('div'));
          const r = new rrweb.Replayer(events, { root, useVirtualDom: ${useVirtualDom}, showWarning: false });
          await new Promise((resolve) => setTimeout(resolve, 40));
          r.pause(200);
          await new Promise((resolve) => setTimeout(resolve, 40));
          r.pause(500);
          await new Promise((resolve) => setTimeout(resolve, 40));
          const doc = r.iframe.contentDocument.querySelector('iframe').contentDocument;
          const at = [doc.defaultView.scrollY, doc.body.firstElementChild.scrollTop];
          r.destroy();
          root.remove();
          return at;
        };
        // the second time without a scroll to skip: what the browser does itself
        return [await twoJumps(list), await twoJumps(list.filter((e) => e.timestamp !== T + 300))];
      })()`)) as number[][];
      expect(at[0]).toEqual(at[1]);
    });

  for (const useVirtualDom of [false, true])
    it(`a frame that loads another page is not put back to where the old page was (virtual DOM: ${useVirtualDom})`, async () => {
      const at = (await page.evaluate(`(async () => {
        const add = (t, data) => ({ type: 3, timestamp: T + t, data });
        const list = [
          // the frame is there and scrolled to 300
          ...recording(3000, 300, 'scroll', 'frame').events.slice(0, 4),
          add(300, { source: 3, id: 110, x: 0, y: 50 }),
          add(310, { source: 3, id: 110, x: 0, y: 80 }),
          add(320, { source: 0, texts: [], removes: [], attributes: [], isAttachIframe: true, adds: [{ parentId: 5, nextId: null, node: doc(200, 3000) }] }),
          { type: 5, timestamp: T + 900, data: { tag: 'end', payload: {} } },
        ];
        const at = async (events, jumps) => {
          const root = document.body.appendChild(document.createElement('div'));
          const r = new rrweb.Replayer(events, { root, useVirtualDom: ${useVirtualDom}, showWarning: false });
          for (const to of [null, ...jumps]) {
            if (to) r.pause(to);
            await new Promise((resolve) => setTimeout(resolve, 40));
          }
          const y = r.iframe.contentDocument.querySelector('iframe').contentWindow.scrollY;
          r.destroy();
          root.remove();
          return y;
        };
        const out = [];
        // the second time without a scroll to skip: what the browser does itself
        for (const jumps of [[500], [200, 500]])
          out.push([await at(list, jumps), await at(list.filter((e) => e.timestamp !== T + 300), jumps)]);
        return out;
      })()`)) as number[][];
      for (const [jumped, reference] of at) expect(jumped).toBe(reference);
      if (process.env.BROWSER === 'firefox')
        expect(at.map(([jumped]) => jumped)).toEqual([0, 0]);
    });

  afterAll(async () => {
    await browser.close();
  });

  for (const useVirtualDom of [false, true])
    for (const where of ['page', 'frame', 'shadow'])
      for (const [block, top] of [
        [310, 45], // 476px high in Safari's engine
        [335, 101], // 501px
        [3000, 1000],
      ])
        for (const how of ['snapshot', 'scroll'])
          for (const jumps of [
            ['end'],
            ['start', 'end'],
            ['scrolled', 'end'],
            ['end', 'start', 'end'],
          ]) {
            if (where === 'frame' && how === 'snapshot') continue;
            it(`${
              useVirtualDom ? 'virtual DOM, ' : ''
            }${where}, block ${block}, scrolled to ${top} by the ${how}: ${jumps.join(
              ' > ',
            )}`, async () => {
              expect(
                await page.evaluate(
                  `tops(${useVirtualDom}, ${block}, ${top}, '${how}', '${where}', ${JSON.stringify(
                    jumps,
                  )})`,
                ),
              ).toEqual({ page: top, box: 3437 });
            });
          }
});
