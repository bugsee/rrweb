import * as fs from 'fs';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import { launchPuppeteer } from '../utils';

/**
 * RP2: what a seek shows must be what live play shows at the same time.
 * Each recording is built inside the page; the DOM after playing live to a time
 * is compared with the DOM after a seek to that time on a fresh replayer, and
 * after a seek back from the end of the recording.
 */
describe('replay fidelity on seek (RP2)', () => {
  vi.setConfig({ testTimeout: 60_000 });

  let code: string;
  let browser: puppeteer.Browser;
  let page: puppeteer.Page;

  beforeAll(async () => {
    browser = await launchPuppeteer();
    code = fs.readFileSync(
      path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
      'utf8',
    );
  });

  beforeEach(async () => {
    page = await browser.newPage();
    await page.goto('about:blank');
    await page.evaluate(code);
    await page.evaluate(`
      var T = 1700000000000;
      var meta = (t) => ({ type: 4, data: { href: 'http://localhost', width: 800, height: 600 }, timestamp: T + t });
      var el = (id, tagName, childNodes, attributes) => ({ id, type: 2, tagName, attributes: attributes || {}, childNodes: childNodes || [] });
      var txt = (id, textContent) => ({ id, type: 3, textContent });
      var snap = (t, root) => ({ type: 2, data: { node: root, initialOffset: { top: 0, left: 0 } }, timestamp: T + t });
      var page = (bodyChildren, headChildren) => ({
        id: 1, type: 0, childNodes: [
          { id: 2, type: 1, name: 'html', publicId: '', systemId: '' },
          el(3, 'html', [el(4, 'head', headChildren), el(5, 'body', bodyChildren)]),
        ],
      });
      var mut = (t, d) => ({ type: 3, data: Object.assign({ source: 0, texts: [], attributes: [], removes: [], adds: [] }, d), timestamp: T + t });
      var inc = (t, d) => ({ type: 3, data: d, timestamp: T + t });

      // A summary of what the replayed page shows: markup, the rules of every
      // style sheet, and the adopted sheets of every shadow root and document.
      var summary = (r) => {
        const d = r.iframe.contentDocument;
        // paused or playing is not part of the page
        if (d.documentElement) {
          d.documentElement.classList.remove('rrweb-paused');
          if (!d.documentElement.className) d.documentElement.removeAttribute('class');
        }
        const out = [d.documentElement ? d.documentElement.outerHTML : '(none)'];
        const rules = (sheet) => Array.from(sheet.cssRules).map((x) => x.cssText).join('|');
        d.querySelectorAll('style').forEach((s) => out.push('style:' + (s.sheet ? rules(s.sheet) : 'none')));
        d.querySelectorAll('iframe').forEach((f) => {
          const c = f.contentDocument;
          out.push('iframe:' + (c && c.body ? c.body.textContent : '(none)'));
        });
        out.push('doc-adopted:' + Array.from(d.adoptedStyleSheets || []).map(rules).join(';'));
        d.querySelectorAll('*').forEach((e) => {
          if (e.shadowRoot) out.push('shadow ' + e.id + ':' + Array.from(e.shadowRoot.adoptedStyleSheets || []).map(rules).join(';'));
        });
        return out.join('\\n');
      };
      var wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      var make = (events, options) => new rrweb.Replayer(events, Object.assign({ showWarning: false }, options));
      // Play from the start; stop once the last event at or before t has been cast.
      var liveAt = (events, t, options) => new Promise((resolve) => {
        const r = make(events, options);
        const last = events.filter((e) => e.timestamp <= events[0].timestamp + t).pop();
        let done = false;
        const stop = () => { if (done) return; done = true; r.pause(); setTimeout(() => resolve(r), 20); };
        r.on('event-cast', (e) => { if (e === last) stop(); });
        r.play();
        setTimeout(stop, 5000);
      });
      var seekAt = async (events, t, options) => {
        const r = make(events, options);
        await wait(20);
        r.pause(t);
        await wait(50);
        return r;
      };
      // Play to the end, then seek back to t.
      var seekBackAt = async (events, t, options) => {
        const r = make(events, options);
        await new Promise((resolve) => { r.on('finish', resolve); r.play(); });
        r.pause(t);
        await wait(50);
        return r;
      };
      // Play live to a, then seek forward to b.
      var forwardAt = async (events, a, b, options) => {
        const r = await liveAt(events, a, options);
        r.pause(b);
        await wait(50);
        return r;
      };
      // Seek to a, then play on and stop after the last event at or before b.
      var resumeAt = async (events, a, b, options) => {
        const r = await seekAt(events, a, options);
        await new Promise((resolve) => {
          const last = events.filter((e) => e.timestamp <= events[0].timestamp + b).pop();
          let done = false;
          const stop = () => { if (done) return; done = true; r.pause(); setTimeout(resolve, 20); };
          r.on('event-cast', (e) => { if (e === last) stop(); });
          r.play(a);
          setTimeout(stop, 5000);
        });
        return r;
      };
      // live === seek === seek back, at each time in ts
      var compare = async (events, ts, options) => {
        const results = [];
        for (const t of ts) {
          const live = summary(await liveAt(events, t, options));
          const seek = summary(await seekAt(events, t, options));
          const back = summary(await seekBackAt(events, t, options));
          results.push({ t, live, seek, back });
        }
        return results;
      };
    `);
  });

  afterEach(async () => {
    await page.close();
  });

  afterAll(async () => {
    await browser.close();
  });

  const expectSame = (
    results: { t: number; live: string; seek: string; back: string }[],
  ) => {
    for (const { t, live, seek, back } of results) {
      expect({ t, seek }).toEqual({ t, seek: live });
      expect({ t, back }).toEqual({ t, back: live });
    }
  };

  describe('seek to the first page', () => {
    // two page loads; the second runs on past the end of the first
    const PAGES = `(() => [
      meta(0), snap(0, page([txt(6, 'page one')])),
      meta(1000), snap(1000, page([txt(6, 'page two')])),
      mut(1200, { texts: [{ id: 6, value: 'page two, later' }] }),
    ])()`;

    it('shows the first page when seeking back after the end', async () => {
      const bodyText = await page.evaluate(`(async () => {
        const events = ${PAGES};
        const r = make(events);
        await new Promise((resolve) => r.on('fullsnapshot-rebuilded', resolve));
        await new Promise((resolve) => { r.on('finish', resolve); r.play(1100); });
        r.pause(500);
        await wait(50);
        return r.iframe.contentDocument.body.textContent;
      })()`);
      expect(bodyText).toBe('page one');
    });

    it('live, seek and seek back agree on each page', async () => {
      const results = await page.evaluate(`(async () => {
        return compare(${PAGES}, [150, 1100, 1300]);
      })()`);
      expectSame(results);
    });
  });

  describe('seek to the start', () => {
    // the first FullSnapshot is stamped with the Meta's time: offset 0
    const RUN = `(() => [
      meta(0), snap(0, page([txt(6, 'start')])),
      mut(100, { texts: [{ id: 6, value: 'middle' }] }),
      meta(500), snap(500, page([txt(6, 'second page')])),
      mut(600, { texts: [{ id: 6, value: 'end' }] }),
    ])()`;

    it('shows the first page after pause(0), after playing and after the end', async () => {
      const result = await page.evaluate(`(async () => {
        const events = ${RUN};
        const text = (r) => r.iframe.contentDocument.body ? r.iframe.contentDocument.body.textContent : '(blank)';
        const out = {};
        // part-way through
        let r = make(events);
        await wait(20);
        r.play(550);
        await wait(150);
        r.pause(0);
        await wait(50);
        out.playing = text(r);
        // after the end
        r = make(events);
        await new Promise((resolve) => { r.on('finish', resolve); r.play(); });
        r.pause(0);
        await wait(50);
        out.ended = text(r);
        // and play on from 0 reaches the same end
        out.fresh = text(await seekAt(events, 0));
        return out;
      })()`);
      expect(result).toEqual({
        playing: 'start',
        ended: 'start',
        fresh: 'start',
      });
    });

    it('live, seek and seek back agree around the start', async () => {
      const results = await page.evaluate(`compare(${RUN}, [0, 150, 550])`);
      expectSame(results);
    });
  });

  describe('CSS-in-JS rules (style type)', () => {
    // a style element whose rules are inserted with insertRule: no text
    const RUN = `(() => [
      meta(0),
      snap(0, page([txt(6, 'a')], [el(10, 'style', [], { type: 'text/css' })])),
      inc(100, { source: 8, id: 10, adds: [{ rule: 'p { color: red; }' }] }),
      mut(300, { texts: [{ id: 6, value: 'b' }] }),
      mut(500, { texts: [{ id: 6, value: 'c' }] }),
    ])()`;

    it('keeps the inserted rules when a seek diffs the page again', async () => {
      const result = await page.evaluate(`(async () => {
        const events = ${RUN};
        const live = summary(await liveAt(events, 400));
        const seek = summary(await seekAt(events, 400));
        const forward = summary(await forwardAt(events, 200, 400));
        const back = summary(await seekBackAt(events, 400));
        return { live, seek, forward, back };
      })()`);
      expect(result.live).toContain('style:p { color: red; }');
      expect(result.seek).toBe(result.live);
      expect(result.forward).toBe(result.live);
      expect(result.back).toBe(result.live);
    });

    it('still resets a canvas on a width or height that did not change', async () => {
      const result = await page.evaluate(`(async () => {
        const events = [
          meta(0),
          snap(0, page([el(7, 'canvas', [], { width: '50', height: '40' })])),
          mut(300, { texts: [] }),
        ];
        const r = make(events);
        await wait(20);
        r.pause(100);
        await wait(30);
        const canvas = r.iframe.contentDocument.querySelector('canvas');
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#f00';
        ctx.fillRect(0, 0, 50, 40);
        const before = ctx.getImageData(1, 1, 1, 1).data[3];
        r.pause(400);
        await wait(50);
        const after = r.iframe.contentDocument.querySelector('canvas').getContext('2d').getImageData(1, 1, 1, 1).data[3];
        return { before, after };
      })()`);
      expect(result.before).toBe(255);
      expect(result.after).toBe(0);
    });
  });

  describe('a large head that is reordered', () => {
    // one meta in front of 120 styles; the meta moves behind the styles while
    // metas are added at both ends. Style 150 holds a rule added with insertRule.
    const HEAD = `(() => {
      const styles = Array.from({ length: 120 }, (_, i) => el(100 + i, 'style', [txt(1000 + i, '.s' + i + ' { color: red; }')]));
      return [
        meta(0),
        snap(0, page([txt(6, 'a')], [el(20, 'meta', [], { name: 'moved' })].concat(styles))),
        inc(100, { source: 8, id: 150, adds: [{ rule: '.added { color: blue; }' }] }),
        mut(300, {
          removes: [{ parentId: 4, id: 20 }],
          adds: [
            { parentId: 4, nextId: 100, node: el(21, 'meta', [], { name: 'first' }) },
            { parentId: 4, nextId: null, node: el(20, 'meta', [], { name: 'moved' }) },
            { parentId: 4, nextId: null, node: el(22, 'meta', [], { name: 'last' }) },
          ],
        }),
        mut(500, { texts: [{ id: 6, value: 'b' }] }),
      ];
    })()`;

    it('keeps the inserted rules of styles it does not have to move', async () => {
      const result = await page.evaluate(`(async () => {
        const events = ${HEAD};
        const live = summary(await liveAt(events, 400));
        const seek = summary(await seekAt(events, 400));
        const forward = summary(await forwardAt(events, 200, 400));
        const back = summary(await seekBackAt(events, 400));
        return { live, seek, forward, back };
      })()`);
      expect(result.live).toContain('.added { color: blue; }');
      expect(result.live).toContain('name="first"');
      expect(result.seek).toBe(result.live);
      expect(result.forward).toBe(result.live);
      expect(result.back).toBe(result.live);
    });
  });

  describe('adopted style sheets whose first host is removed', () => {
    // host 1 adopts sheet 1 (which carries the rules) and is removed; host 2
    // adopts it by id only. The sheet gets a rule while no host has it.
    const ADOPT = `(() => {
      const host = (id, name) => [
        { parentId: 5, nextId: null, node: el(id, 'div', [], { id: name }) },
        { parentId: id, nextId: null, node: Object.assign(el(id + 1, 'span'), { isShadow: true }) },
      ];
      return [
        meta(0),
        snap(0, page([])),
        mut(100, { adds: host(30, 'host1') }),
        inc(150, { source: 15, id: 30, styleIds: [1], styles: [{ styleId: 1, rules: [{ rule: 'span { color: red; }' }] }] }),
        mut(200, { removes: [{ parentId: 5, id: 30 }] }),
        inc(250, { source: 8, styleId: 1, adds: [{ rule: 'b { color: green; }' }] }),
        mut(300, { adds: host(32, 'host2') }),
        inc(350, { source: 15, id: 32, styleIds: [1] }),
        inc(400, { source: 8, styleId: 1, adds: [{ rule: 'i { color: blue; }' }] }),
        mut(500, { texts: [] }),
      ];
    })()`;

    it('gives a later host the sheet and every rule added meanwhile', async () => {
      const result = await page.evaluate(`(async () => {
        const events = ${ADOPT};
        const live = summary(await liveAt(events, 450));
        const seek = summary(await seekAt(events, 450));
        const forward = summary(await forwardAt(events, 120, 450));
        const back = summary(await seekBackAt(events, 450));
        // a seek ends while no host has the sheet; the rest plays live
        const resumed = summary(await resumeAt(events, 220, 450));
        return { live, seek, forward, back, resumed };
      })()`);
      expect(result.resumed).toBe(result.live);
      expect(result.live).toContain(
        'shadow host2:i { color: blue; }|b { color: green; }|span { color: red; }',
      );
      expect(result.seek).toBe(result.live);
      expect(result.forward).toBe(result.live);
      expect(result.back).toBe(result.live);
    });
  });

  describe('elements moved in place (P16)', () => {
    // a real recording with moveInPlace: a list is reversed and an item moves
    // between lists, so the events add known ids without removing them
    const record = async () => {
      await page.evaluate(`(async () => {
        document.body.innerHTML = '<ul id="a">' + [1, 2, 3, 4, 5, 6].map((i) => '<li id="i' + i + '"><b>item ' + i + '</b><input value="v' + i + '"></li>').join('') + '</ul><ul id="b"><li id="j1">other</li></ul>';
        const rec = [];
        const stop = rrweb.record({ emit: (e) => rec.push(e), moveInPlace: true, checkoutEveryNms: undefined });
        await wait(50);
        const a = document.getElementById('a');
        Array.from(a.children).reverse().forEach((c) => a.appendChild(c));
        await wait(100);
        document.getElementById('b').appendChild(document.getElementById('i3'));
        await wait(100);
        document.getElementById('i5').querySelector('b').textContent = 'edited';
        await wait(100);
        stop();
        document.body.innerHTML = '';
        window.rec = rec;
      })()`);
    };

    it('records moves in place and live, seek and seek back replay the same page', async () => {
      await record();
      const info = await page.evaluate(`(() => {
        const snapshot = rec.find((e) => e.type === 2);
        const ids = new Set();
        const walk = (n) => { ids.add(n.id); (n.childNodes || []).forEach(walk); };
        walk(snapshot.data.node);
        const adds = rec.filter((e) => e.type === 3 && e.data.source === 0).flatMap((e) => e.data.adds);
        return { moved: adds.filter((a) => ids.has(a.node.id)).length };
      })()`);
      // moved items are adds of known ids (not rebuilt with new ids)
      expect(info.moved).toBeGreaterThan(0);

      const results = await page.evaluate(`(async () => {
        const span = rec[rec.length - 1].timestamp - rec[0].timestamp;
        return compare(rec, [Math.floor(span / 2), span + 1]);
      })()`);
      expectSame(results);
      // the final page has the moved and edited items where the page put them
      expect(results[results.length - 1].live).toContain('edited');
    });
  });

  describe('iframe srcdoc stays inert on every path', () => {
    const IFRAMES = `(() => [
      meta(0),
      snap(0, page([
        el(10, 'iframe', [], { id: 'a', srcdoc: '<body>raw</body>' }),
      ])),
      mut(100, { adds: [{ parentId: 5, nextId: null, node: el(11, 'iframe', [], { id: 'b' }) }] }),
      mut(150, { attributes: [{ id: 11, attributes: { srcdoc: '<body>later</body>' } }] }),
      mut(300, { texts: [{ id: 6, value: 'x' }] }),
    ])()`;

    it('no live srcdoc after live play, a seek or a seek back', async () => {
      const result = await page.evaluate(`(async () => {
        const events = ${IFRAMES};
        const out = {};
        const check = async (name, r) => {
          await wait(150);
          const d = r.iframe.contentDocument;
          out[name] = ['a', 'b'].map((id) => {
            const f = d.getElementById(id);
            return f ? [f.hasAttribute('srcdoc'), f.hasAttribute('_srcdoc')] : null;
          });
        };
        await check('live', await liveAt(events, 400));
        await check('seek', await seekAt(events, 400));
        await check('back', await seekBackAt(events, 400));
        await check('forward', await forwardAt(events, 120, 400));
        return out;
      })()`);
      for (const name of ['live', 'seek', 'back', 'forward']) {
        for (const frame of result[name]) {
          if (frame) expect(frame[0]).toBe(false);
        }
      }
    });
  });

  describe('a canvas resized after drawing (seek)', () => {
    for (const useVirtualDom of [false, true])
      it(`shows the cleared canvas, not the drawing from before the resize (virtual DOM ${useVirtualDom})`, async () => {
        const alpha = await page.evaluate(`(async () => {
        const events = [
          meta(0),
          snap(0, page([el(7, 'canvas', [], { width: '50', height: '40' })])),
          { type: 3, timestamp: T + 100, data: { source: 9, id: 7, type: 0, commands: [
            { property: 'fillStyle', args: ['#f00'], setter: true },
            { property: 'fillRect', args: [0, 0, 50, 40] },
          ] } },
          mut(200, { attributes: [{ id: 7, attributes: { width: '60' } }] }),
          mut(400, { texts: [] }),
        ];
        const r = make(events, { useVirtualDom: ${useVirtualDom}, UNSAFE_replayCanvas: true });
        await wait(20);
        r.pause(300);
        await wait(100);
        const c = r.iframe.contentDocument.querySelector('canvas');
        return [c.width, c.getContext('2d').getImageData(1, 1, 1, 1).data[3]];
      })()`);
        expect(alpha).toEqual([60, 0]);
      });
  });

  describe('events that share a FullSnapshot time (seek to the start)', () => {
    const SHARED = `(() => [
      meta(0),
      snap(0, page([txt(6, 'start')])),
      { type: 5, data: { tag: 'at-start', payload: {} }, timestamp: T },
      { type: 3, data: {}, timestamp: T },
      mut(100, { texts: [{ id: 6, value: 'later' }] }),
    ])()`;
    const casts = (action) =>
      `(async () => {
        const events = ${SHARED};
        const r = make(events);
        const tags = [];
        r.on('custom-event', (e) => tags.push(e.data.tag));
        await wait(20);
        ${action}
        return tags;
      })()`;

    it('play(0) still casts them, once', async () => {
      const tags = await page.evaluate(
        casts(
          `await new Promise((resolve) => { r.on('finish', resolve); r.play(0); });`,
        ),
      );
      expect(tags).toEqual(['at-start']);
    });

    it('play(0) still casts a Load event at the snapshot time (not applied as part of a seek)', async () => {
      const types = await page.evaluate(`(async () => {
        const r = make(${SHARED});
        const types = [];
        r.on('event-cast', (e) => types.push(e.type));
        await wait(20);
        await new Promise((resolve) => { r.on('finish', resolve); r.play(0); });
        return types;
      })()`);
      expect(types).toContain(3);
    });

    it('pause(0) shows the page without casting them, so a later play(0) casts them once', async () => {
      const result = await page.evaluate(`(async () => {
        const events = ${SHARED};
        const r = make(events);
        const tags = [];
        r.on('custom-event', (e) => tags.push(e.data.tag));
        await wait(20);
        r.play(0.5 * 100);
        await wait(30);
        r.pause(0);
        await wait(50);
        const afterPause = { text: r.iframe.contentDocument.body.textContent, tags: tags.slice() };
        await new Promise((resolve) => { r.on('finish', resolve); r.play(0); });
        return { afterPause, tags };
      })()`);
      expect(result.afterPause.text).toBe('start');
      expect(result.tags.filter((t) => t === 'at-start').length).toBe(
        result.afterPause.tags.length + 1,
      );
    });
  });

  describe('events that share a FullSnapshot time (a seek onto it, then further)', () => {
    // two pages; on each, a mutation, an adopted sheet and a custom event come
    // in the same millisecond as the page itself
    const SHARED = `(() => {
      const first = (t, name) => [
        mut(t, { attributes: [{ id: 5, attributes: { ['data-' + name]: 'yes' } }] }),
        inc(t, { source: 15, id: 1, styleIds: [t + 1], styles: [{ styleId: t + 1, rules: [{ rule: 'body { color: red; }', index: 0 }] }] }),
        { type: 5, data: { tag: name, payload: {} }, timestamp: T + t },
      ];
      const second = meta(1000);
      second.data = Object.assign({}, second.data, { width: 640 });
      return [
        meta(0), snap(0, page([txt(6, 'one')])), ...first(0, 'one'),
        mut(300, { texts: [{ id: 6, value: 'one, later' }] }),
        second, snap(1000, page([txt(6, 'two')])), ...first(1000, 'two'),
        mut(1300, { texts: [{ id: 6, value: 'two, later' }] }),
        mut(2000, { texts: [{ id: 6, value: 'end' }] }),
      ];
    })()`;

    for (const useVirtualDom of [true, false]) {
      for (const stops of [
        [0, 100],
        [0, 16, 33, 400],
        [500, 0, 400],
        [1000, 1100],
        [400, 1000, 1400],
        [1500, 1000, 1000, 1400],
      ]) {
        it(`${stops.join(
          ' > ',
        )} shows what live play shows (virtual DOM ${useVirtualDom})`, async () => {
          const result = (await page.evaluate(`(async () => {
            const events = ${SHARED};
            const options = { useVirtualDom: ${useVirtualDom} };
            const stops = ${JSON.stringify(stops)};
            const live = summary(await liveAt(events, stops[stops.length - 1], options));
            const r = make(events, options);
            await wait(20);
            for (const t of stops) { r.pause(t); await wait(30); }
            return { live, seek: summary(r) };
          })()`)) as { live: string; seek: string };
          expect(result.live).toContain('color: red');
          expect(result.live).toMatch(/data-(one|two)="yes"/);
          expect(result.seek).toEqual(result.live);
        });
      }
    }

    it('casts each of them once on the way, and sets the page size', async () => {
      const result = (await page.evaluate(`(async () => {
        const events = ${SHARED};
        const r = make(events);
        const tags = [], widths = [], casts = events.map(() => 0);
        r.on('custom-event', (e) => tags.push(e.data.tag));
        await wait(20);
        r.on('resize', (d) => widths.push(d.width));
        r.on('event-cast', (e) => { casts[events.indexOf(e)]++; });
        r.pause(0);
        r.pause(100);
        r.pause(200);
        const first = tags.slice();
        r.pause(1000);
        const width = widths[widths.length - 1];
        r.pause(1100);
        r.pause(1200);
        r.pause(1400);
        return { first, tags, width, casts };
      })()`)) as {
        first: string[];
        tags: string[];
        width: number;
        casts: number[];
      };
      expect(result.first).toEqual(['one']);
      expect(result.tags).toEqual(['one', 'two']);
      expect(result.width).toBe(640);
      // the mutation at 300 is before the second page and skipped; the last is later
      expect(result.casts).toEqual([1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 0]);
    });

    it('pause(t) and then play(t) sends the page size once', async () => {
      const casts = (await page.evaluate(`(async () => {
        const events = ${SHARED};
        const r = make(events);
        await wait(20);
        const out = [];
        for (const t of [0, 1000]) {
          let n = 0;
          const count = (e) => { if (e.type === 4 && e.timestamp === T + t) n++; };
          r.on('event-cast', count);
          r.pause(t);
          r.play(t);
          await wait(100);
          r.pause();
          r.off('event-cast', count);
          out.push(n);
        }
        return out;
      })()`)) as number[];
      expect(casts).toEqual([1, 1]);
    });

    it('playing on from before the snapshot sends the page size again', async () => {
      const widths = (await page.evaluate(`(async () => {
        const events = ${SHARED};
        const r = make(events);
        await wait(20);
        const widths = [];
        r.pause(1000);
        r.on('resize', (d) => widths.push(d.width));
        r.play(900);
        await wait(300);
        r.pause();
        return widths;
      })()`)) as number[];
      expect(widths).toEqual([800, 640]);
    });

    it('a mouse move that was played before an event of the same time is not cast again', async () => {
      const casts = (await page.evaluate(`(async () => {
        const custom = { type: 5, data: { tag: 'x', payload: {} }, timestamp: T + 100 };
        const move = inc(100, { source: 1, positions: [
          { x: 1, y: 1, id: 5, timeOffset: -40 }, { x: 2, y: 2, id: 5, timeOffset: 0 },
        ] });
        const events = [meta(0), snap(0, page([txt(6, 'one')])), custom, move, mut(1000, {})];
        const r = make(events);
        await wait(20);
        const order = [];
        r.on('event-cast', (e) => { if (e === custom) order.push('custom'); if (e === move) order.push('move'); });
        await new Promise((resolve) => { r.on('custom-event', () => setTimeout(resolve, 20)); r.play(0); });
        r.pause();
        r.pause(300);
        return order;
      })()`)) as string[];
      expect(casts).toEqual(['move', 'custom']);
    });
  });

  describe('a form with fields named like DOM properties', () => {
    // inside a form, form.<name> is the field and not the DOM property
    for (const how of ['liveAt', 'seekAt']) {
      it(`is changed, filled and removed as recorded (${how})`, async () => {
        const result = (await page.evaluate(`(async () => {
          const form = (id) => el(id, 'form', [
            el(id + 1, 'input', [], { name: 'parentNode' }),
            el(id + 2, 'input', [], { name: 'nodeType' }),
          ], { id: 'form' + id });
          const events = [
            meta(0), snap(0, page([form(10), form(20)])),
            mut(100, {
              attributes: [{ id: 10, attributes: { class: 'changed' } }],
              adds: [{ parentId: 10, nextId: null, node: el(30, 'b', []) }],
            }),
            mut(200, { removes: [{ parentId: 5, id: 20 }] }),
            mut(300, { removes: [{ parentId: 10, id: 30 }] }),
            mut(1000, {}),
          ];
          const at = async (t) => {
            const r = await ${how}(events, t, { useVirtualDom: false });
            const d = r.iframe.contentDocument;
            return {
              changed: !!d.querySelector('#form10.changed'),
              added: !!d.querySelector('#form10 b'),
              other: !!d.querySelector('#form20'),
            };
          };
          return [await at(150), await at(250), await at(350)];
        })()`)) as unknown[];
        expect(result).toEqual([
          { changed: true, added: true, other: true },
          { changed: true, added: true, other: false },
          { changed: true, added: false, other: false },
        ]);
      });
    }
  });
});
