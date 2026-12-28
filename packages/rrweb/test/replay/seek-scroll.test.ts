import * as fs from 'fs';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import { launchPuppeteer } from '../utils';

/**
 * RP4: a seek applies only the last scroll of each target. Where everything
 * ends up must not change: one long seek is compared with a walk through all
 * event times (every step applies one scroll at most, so nothing is skipped)
 * and with live play.
 */
describe('seeking over many scroll events (RP4)', () => {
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
      var el = (id, tagName, childNodes, attributes, more) => Object.assign({ id, type: 2, tagName, attributes: attributes || {}, childNodes: childNodes || [] }, more);
      var box = (id, height, childNodes, more) => el(id, 'div', childNodes, { id: 'n' + id, style: 'height:' + height + 'px;overflow:auto' }, more);
      var fill = (id, height, more) => el(id, 'div', [], { id: 'n' + id, style: 'width:2000px;height:' + height + 'px' }, more);
      var html = (id, body, css) => [el(id, 'html', [
        el(id + 1, 'head', css ? [el(id + 3, 'style', [{ id: id + 4, type: 3, textContent: css, isStyle: true }])] : []),
        el(id + 2, 'body', body, { style: 'margin:0' }),
      ])];
      var meta = (t) => ({ type: 4, data: { href: 'http://localhost', width: 800, height: 600 }, timestamp: T + t });
      var snap = (t, body, css, top) => ({ type: 2, data: { node: { id: 1, type: 0, childNodes: html(2, body, css) }, initialOffset: { top: top || 0, left: 0 } }, timestamp: T + t });
      var mut = (t, d) => ({ type: 3, data: Object.assign({ source: 0, texts: [], attributes: [], removes: [], adds: [] }, d), timestamp: T + t });
      var scroll = (t, id, y, x) => ({ type: 3, data: { source: 3, id, x: x || 0, y }, timestamp: T + t });
      var height = (t, id, h) => mut(t, { attributes: [{ id, attributes: { style: 'width:2000px;height:' + h + 'px' } }] });
      var end = (t) => ({ type: 5, data: { tag: 'end', payload: {} }, timestamp: T + t });
      var wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      var make = async (events, options) => {
        const r = new rrweb.Replayer(events, Object.assign({ showWarning: false }, options));
        await wait(20);
        return r;
      };
      // scroll position of the window and of every element, in nested documents and shadow roots too
      var positions = (r) => {
        const out = {};
        const visit = (root, name) => {
          const win = root.defaultView;
          if (win) out[name + 'window'] = [win.scrollX, win.scrollY];
          root.querySelectorAll('*').forEach((e) => {
            if (e.id) out[name + e.id] = [e.scrollLeft, e.scrollTop];
            if (e.shadowRoot) visit(e.shadowRoot, name + e.id + '/');
            if (e.contentDocument) visit(e.contentDocument, name + 'frame/');
          });
        };
        visit(r.iframe.contentDocument, '');
        return out;
      };
      // until smooth scrolls have ended
      var settled = async (r) => {
        let last = '', same = 0;
        for (let i = 0; i < 100 && same < 5; i++) {
          await wait(50);
          const now = JSON.stringify(positions(r));
          same = now === last ? same + 1 : 0;
          last = now;
        }
        return positions(r);
      };
      var jump = async (events, t, options) => {
        const r = await make(events, options);
        r.pause(t);
        return settled(r);
      };
      var walk = async (events, t, options) => {
        const r = await make(events, options);
        for (const e of events) {
          const at = e.timestamp - T + 1;
          if (at < t) r.pause(at);
        }
        r.pause(t);
        return settled(r);
      };
      var back = async (events, t, options) => {
        const r = await make(events, options);
        r.pause(events[events.length - 1].timestamp - T);
        await wait(20);
        r.pause(t);
        return settled(r);
      };
      var live = async (events, t, options) => {
        const r = await make(events, options);
        const last = events.filter((e) => e.timestamp <= T + t).pop();
        await new Promise((resolve) => {
          r.on('event-cast', (e) => { if (e === last) resolve(); });
          r.play();
          setTimeout(resolve, 5000);
        });
        // the page goes on to its scroll targets after the pause
        r.pause();
        return settled(r);
      };
    `);
  });

  afterEach(async () => {
    await page.close();
  });

  afterAll(async () => {
    await browser.close();
  });

  type Positions = Record<string, [number, number]>;

  for (const useVirtualDom of [false, true]) {
    describe(`useVirtualDom: ${String(useVirtualDom)}`, () => {
      const compare = async (events: string, t: number, withLive = true) => {
        const result = (await page.evaluate(`(async () => {
          const events = (() => ${events})();
          const o = { useVirtualDom: ${String(useVirtualDom)} };
          return {
            jump: await jump(events, ${t}, o),
            walk: await walk(events, ${t}, o),
            back: await back(events, ${t}, o),
            live: ${String(withLive)} ? await live(events, ${t}, o) : null,
          };
        })()`)) as Record<'jump' | 'walk' | 'back' | 'live', Positions>;
        expect(result.jump).toEqual(result.walk);
        expect(result.back).toEqual(result.walk);
        if (withLive) expect(result.live).toEqual(result.walk);
        return result.jump;
      };

      it('nested scrollers and the window, both axes', async () => {
        const at = await compare(
          `[
            meta(0), snap(0, [box(10, 300, [box(11, 200, [fill(12, 1000)]), fill(13, 1500)]), fill(14, 3000)]),
            scroll(100, 10, 100), scroll(110, 11, 50), scroll(120, 1, 200),
            scroll(130, 10, 300, 40), scroll(140, 11, 70, 30), scroll(150, 1, 900, 20),
            scroll(160, 10, 250, 10), end(400),
          ]`,
          300,
        );
        expect(at.n10).toEqual([10, 250]);
        expect(at.n11).toEqual([30, 70]);
        expect(at.window).toEqual([20, 900]);
      });

      it('a target added between two scrolls', async () => {
        const at = await compare(
          `[
            meta(0), snap(0, [fill(14, 100)]),
            scroll(50, 10, 40),
            mut(100, { adds: [
              { parentId: 4, nextId: null, node: box(10, 100, []) },
              { parentId: 10, nextId: null, node: fill(11, 900) },
            ] }),
            scroll(150, 10, 60), scroll(200, 10, 120), end(400),
          ]`,
          300,
        );
        expect(at.n10).toEqual([0, 120]);
      });

      // The virtual DOM applies scrolls after all other changes, so in the next
      // two a long seek and a walk differ there, with or without RP4.
      it.skipIf(useVirtualDom)(
        'a target removed after its scrolls, and one added again under the same id',
        async () => {
          const at = await compare(
            `[
            meta(0), snap(0, [box(10, 100, [fill(11, 900)]), box(20, 100, [fill(21, 900)])]),
            scroll(50, 10, 40), scroll(60, 20, 40), scroll(70, 10, 80), scroll(80, 20, 90),
            mut(100, { removes: [{ parentId: 4, id: 10 }, { parentId: 4, id: 20 }], adds: [
              { parentId: 4, nextId: null, node: box(20, 100, []) },
              { parentId: 20, nextId: null, node: fill(21, 900) },
            ] }),
            scroll(150, 10, 60), end(400),
          ]`,
            300,
          );
          expect(at.n10).toBeUndefined();
          expect(at.n20).toEqual([0, 0]);
        },
      );

      it.skipIf(useVirtualDom)(
        'content that shrinks after the last scroll, and grows again',
        async () => {
          const at = await compare(
            `[
            meta(0), snap(0, [box(10, 100, [fill(11, 900)]), box(20, 100, [fill(21, 900)])]),
            scroll(50, 10, 700), scroll(60, 10, 600), scroll(70, 20, 700),
            // the browser moves both to 200, and the recorder sends that
            height(100, 11, 300), height(101, 21, 300), scroll(110, 10, 200), scroll(111, 20, 200),
            scroll(150, 20, 150),
            height(200, 11, 900), height(210, 21, 900),
            scroll(250, 20, 400), end(500),
          ]`,
            400,
            // live, the browser is still on its way when the content shrinks
            false,
          );
          expect(at.n10).toEqual([0, 200]);
          expect(at.n20).toEqual([0, 400]);
        },
      );

      it('content that grows only after the last scroll (clamped)', async () => {
        await compare(
          `[
            meta(0), snap(0, [box(10, 100, [fill(11, 300)])]),
            scroll(50, 10, 100), scroll(60, 10, 800), height(200, 11, 2000), end(500),
          ]`,
          400,
          false,
        );
      });

      it('a page with scroll-behavior: smooth', async () => {
        const at = await compare(
          `[
            meta(0), snap(0, [box(10, 100, [fill(11, 900)]), fill(14, 3000)], 'html, div { scroll-behavior: smooth }'),
            scroll(50, 10, 300), scroll(60, 1, 500), scroll(70, 10, 200), scroll(80, 1, 700), end(400),
          ]`,
          300,
        );
        expect(at.n10).toEqual([0, 200]);
        expect(at.window).toEqual([0, 700]);
      });

      it('a nested document and a shadow root', async () => {
        const at = await compare(
          `[
            meta(0), snap(0, [
              el(10, 'iframe', [], { width: '300', height: '200' }),
              el(20, 'div', [box(21, 100, [fill(22, 900)], { isShadow: true })], { id: 'n20' }, { isShadowHost: true }),
            ]),
            mut(20, { isAttachIframe: true, adds: [{ parentId: 10, nextId: null, node: { id: 30, type: 0, childNodes: html(31, [box(40, 100, [fill(41, 900)]), fill(42, 2000)]) } }] }),
            scroll(100, 30, 100), scroll(110, 21, 100), scroll(120, 40, 100),
            scroll(130, 30, 450), scroll(140, 21, 250), scroll(150, 40, 350), end(400),
          ]`,
          300,
        );
        expect(at['frame/window']).toEqual([0, 450]);
        expect(at['frame/n40']).toEqual([0, 350]);
        expect(at['n20/n21']).toEqual([0, 250]);
      });

      it('scrolls before and after a full snapshot', async () => {
        const events = `[
          meta(0), snap(0, [box(10, 100, [fill(11, 900)]), fill(14, 3000)]),
          scroll(50, 10, 300), scroll(60, 1, 500),
          meta(100), snap(100, [box(10, 100, [fill(11, 900)]), fill(14, 3000)], '', 800),
          scroll(150, 10, 50), scroll(160, 10, 75), end(400),
        ]`;
        const before = await compare(events, 80);
        expect(before.n10).toEqual([0, 300]);
        const after = await compare(events, 300);
        expect(after.n10).toEqual([0, 75]);
        expect(after.window).toEqual([0, 800]);
      });
    });
  }

  it('a recorded page: shrunk, resized, hidden and moved scrollers', async () => {
    const result = (await page.evaluate(`(async () => {
      const ids = ['shrink', 'resize', 'hide', 'move', 'plain'];
      document.body.innerHTML = ids.map((id) => '<div id="' + id + '" style="height:100px;overflow:auto"><div style="height:900px"></div></div>').join('');
      const by = (id) => document.getElementById(id);
      const events = [];
      const stop = rrweb.record({ emit: (e) => events.push(JSON.parse(JSON.stringify(e))) });
      await wait(100);
      for (const y of [100, 300, 600]) {
        ids.forEach((id) => { by(id).scrollTop = y; });
        await wait(120);
      }
      by('shrink').firstChild.style.height = '300px';
      by('resize').style.height = '880px';
      by('hide').style.display = 'none';
      by('move').remove();
      await wait(150);
      by('shrink').firstChild.style.height = '900px';
      by('resize').style.height = '100px';
      by('hide').style.display = 'block';
      document.body.prepend(document.createElement('hr'));
      document.body.append(Object.assign(document.createElement('div'), { id: 'late', style: 'height:100px;overflow:auto', innerHTML: '<div style="height:900px"></div>' }));
      await wait(50);
      by('late').scrollTop = 30;
      await wait(120);
      by('late').scrollTop = 50;
      by('plain').scrollTop = 250;
      await wait(300);
      const recorded = {};
      document.querySelectorAll('[id]').forEach((e) => { recorded[e.id] = [e.scrollLeft, e.scrollTop]; });
      stop();
      const r = await make(events, { useVirtualDom: false });
      r.pause(events[events.length - 1].timestamp - events[0].timestamp + 1);
      const replayed = await settled(r);
      delete replayed.window;
      return { recorded, replayed };
    })()`)) as { recorded: Positions; replayed: Positions };
    expect(result.replayed).toEqual(result.recorded);
    expect(result.recorded.shrink).toEqual([0, 200]);
    expect(result.recorded.resize).toEqual([0, 20]);
    expect(result.recorded.hide).toEqual([0, 600]);
    expect(result.recorded.late).toEqual([0, 50]);
  });

  it('a target removed, or replaced by a new node with its id, after its last scroll', async () => {
    const result = (await page.evaluate(`(async () => {
      const events = [
        meta(0), snap(0, [box(10, 100, [fill(11, 900)]), box(20, 100, [fill(21, 900)]), box(30, 100, [fill(31, 900)])]),
        scroll(50, 10, 100), scroll(51, 20, 100), scroll(52, 30, 100),
        scroll(60, 10, 300), scroll(61, 20, 300), scroll(62, 30, 300),
        mut(100, {
          removes: [{ parentId: 4, id: 10 }, { parentId: 4, id: 20 }],
          adds: [{ parentId: 4, nextId: null, node: box(20, 100, []) }, { parentId: 20, nextId: null, node: fill(21, 900) }],
        }),
        end(400),
      ];
      const o = { useVirtualDom: false };
      return [await jump(events, 300, o), await walk(events, 300, o)];
    })()`)) as Positions[];
    expect(result[0]).toEqual(result[1]);
    expect(result[0].n10).toBeUndefined();
    expect(result[0].n20).toEqual([0, 0]);
    expect(result[0].n30).toEqual([0, 300]);
  });

  it('scrolls the page at once, also with scroll-behavior: smooth', async () => {
    const at = (await page.evaluate(`(async () => {
      const css = 'html { scroll-behavior: smooth }';
      const nodes = () => [box(10, 100, [fill(11, 900)]), fill(14, 3000)];
      const events = [
        meta(0), snap(0, nodes(), css), scroll(50, 1, 300), scroll(60, 1, 700), end(90),
        meta(100), snap(100, nodes(), css, 800), scroll(150, 10, 50), scroll(160, 10, 75), end(400),
      ];
      const out = {};
      for (const t of [55, 80, 300]) {
        const r = await make(events, { useVirtualDom: false });
        r.pause(t);
        out[t] = positions(r).window;
      }
      return out;
    })()`)) as Positions;
    // the jump to 55 skips no scroll, so the page's smooth scroll has only begun
    expect(at).toEqual({ 55: [0, 0], 80: [0, 700], 300: [0, 800] });
  });

  for (const hidden of [10, 9, 30])
    it(`shows a hidden box or frame during a jump: ${hidden}`, async () => {
      const at = (await page.evaluate(`(async () => {
        const style = (t, s) => mut(t, { attributes: [{ id: ${hidden}, attributes: { style: ${hidden} === 9 ? s : 'height:100px;overflow:auto;' + s } }] });
        const events = [
          meta(0), snap(0, [
            el(9, 'div', [box(10, 100, [fill(11, 900)])], { id: 'n9', style: '' }),
            box(20, 100, [fill(21, 900)]),
            el(30, 'iframe', [], { id: 'n30' }),
          ]),
          mut(20, { isAttachIframe: true, adds: [{ parentId: 30, nextId: null, node: { id: 40, type: 0, childNodes: html(41, [el(50, 'iframe', [], { id: 'n50' }), fill(51, 2000)]) } }] }),
          mut(30, { isAttachIframe: true, adds: [{ parentId: 50, nextId: null, node: { id: 60, type: 0, childNodes: html(61, [fill(70, 2000)]) } }] }),
          scroll(50, 10, 300), scroll(51, 40, 300), scroll(52, 60, 200), style(100, 'display:none'),
          scroll(200, 20, 50), scroll(210, 20, 80), style(300, ''), end(600),
        ];
        const twoJumps = async (list) => {
          const r = await make(list, { useVirtualDom: false });
          r.pause(150);
          await wait(30);
          r.pause(500);
          return settled(r);
        };
        // The second time without a scroll to skip. Whether a frame keeps its
        // position while it is hidden depends on the browser: Chrome 115 does not.
        return [await twoJumps(events), await twoJumps(events.filter((e) => e.timestamp !== T + 200))];
      })()`)) as Positions[];
      expect(at[0]).toEqual(at[1]);
      expect(at[0].n10).toEqual([0, 300]);
      expect(at[0].n20).toEqual([0, 80]);
    });

  for (const useVirtualDom of [false, true])
    it(`a frame scrolled while it is hidden during a jump (virtual DOM: ${useVirtualDom})`, async () => {
      const at = (await page.evaluate(`(async () => {
        const style = (t, s) => mut(t, { attributes: [{ id: 30, attributes: { style: s } }] });
        const events = [
          meta(0), snap(0, [box(20, 100, [fill(21, 900)]), el(30, 'iframe', [], { id: 'n30' })]),
          mut(20, { isAttachIframe: true, adds: [{ parentId: 30, nextId: null, node: { id: 40, type: 0, childNodes: html(41, [fill(50, 2000)]) } }] }),
          scroll(50, 40, 100),
          scroll(200, 20, 50), style(210, 'display:none'), scroll(220, 40, 250), scroll(230, 20, 80), style(300, ''), end(600),
        ];
        const twoJumps = async (list) => {
          const r = await make(list, { useVirtualDom: ${useVirtualDom} });
          r.pause(150);
          await wait(30);
          r.pause(500);
          return settled(r);
        };
        // the second time without a scroll to skip: what the browser does itself
        return [await twoJumps(events), await twoJumps(events.filter((e) => e.timestamp !== T + 200))];
      })()`)) as Positions[];
      expect(at[0]).toEqual(at[1]);
      expect(at[0].n20).toEqual([0, 80]);
    });

  it('a jump during the smooth scroll of a page that a frame has just loaded', async () => {
    const at = (await page.evaluate(`(async () => {
      const load = (t, id) => mut(t, { isAttachIframe: true, adds: [{ parentId: 30, nextId: null, node: { id, type: 0, childNodes: html(id + 1, [fill(id + 10, 9000)]) } }] });
      const events = [
        meta(0), snap(0, [box(20, 100, [fill(21, 900)]), el(30, 'iframe', [], { id: 'n30' })]),
        load(20, 40), scroll(50, 40, 200), scroll(60, 40, 300), load(100, 60), scroll(400, 60, 6000),
        scroll(1500, 20, 50), scroll(1510, 20, 80),
        mut(1520, { adds: [{ parentId: 63, nextId: 70, node: fill(80, 100) }] }),
        end(2500),
      ];
      const r = await make(events, { useVirtualDom: false });
      r.pause(300);
      await wait(30);
      await new Promise((resolve) => {
        r.on('event-cast', (e) => { if (e === events[6]) setTimeout(resolve, 60); });
        r.play(300);
      });
      r.pause(2000);
      return settled(r);
    })()`)) as Positions;
    expect(at['frame/window']).toEqual([0, 6000]);
    expect(at.n20).toEqual([0, 80]);
  });

  for (const how of ['scroll', 'snapshot'])
    it(`a second jump during the smooth scroll of the first (${how})`, async () => {
      const at = (await page.evaluate(`(async () => {
        const snapshot = '${how}' === 'snapshot';
        const events = [
          meta(0), snap(0, [box(10, 100, [fill(11, 900)]), fill(14, 9000)], 'html { scroll-behavior: smooth }', snapshot ? 5000 : 0),
          ...(snapshot ? [] : [scroll(50, 1, 5000)]),
          scroll(1000, 10, 300), scroll(1010, 10, 200),
          mut(1100, { adds: [{ parentId: 4, nextId: 10, node: fill(60, 100) }] }),
          end(2000),
        ];
        const r = await make(events, { useVirtualDom: false });
        r.pause(500);
        await wait(60);
        r.pause(1500);
        return settled(r);
      })()`)) as Positions;
      expect(at.window).toEqual([0, 5000]);
      expect(at.n10).toEqual([0, 200]);
    });

  it('content added above during a jump, while live playback still scrolls', async () => {
    const at = (await page.evaluate(`(async () => {
      const events = [
        meta(0), snap(0, [box(10, 100, [fill(11, 900)]), box(20, 100, [fill(21, 9000)]), fill(14, 9000)]),
        scroll(50, 1, 5000), scroll(51, 20, 5000),
        scroll(1000, 10, 300), scroll(1010, 10, 200),
        mut(1100, { adds: [{ parentId: 4, nextId: 10, node: fill(60, 100) }, { parentId: 20, nextId: 21, node: fill(61, 100) }] }),
        end(2000),
      ];
      const r = await make(events, { useVirtualDom: false });
      await new Promise((resolve) => {
        r.on('event-cast', (e) => { if (e === events[3]) setTimeout(resolve, 60); });
        r.play();
      });
      r.pause(1500);
      return settled(r);
    })()`)) as Positions;
    expect(at.window).toEqual([0, 5000]);
    expect(at.n20).toEqual([0, 5000]);
    expect(at.n10).toEqual([0, 200]);
  });

  it('applies one scroll per target and still casts every event', async () => {
    const result = (await page.evaluate(`(async () => {
      const events = [meta(0), snap(0, [box(10, 100, [fill(11, 9000)]), box(20, 100, [fill(21, 9000)])])];
      for (let i = 1; i <= 200; i++) events.push(scroll(i, i % 2 ? 10 : 20, i * 10));
      events.push(end(400));
      const r = await make(events, { useVirtualDom: false });
      const proto = r.iframe.contentWindow.Element.prototype;
      const native = proto.scrollTo;
      const calls = [];
      proto.scrollTo = function (...args) { calls.push(this.id); return native.apply(this, args); };
      let casts = 0;
      r.on('event-cast', (e) => { if (e.type === 3 && e.data.source === 3) casts++; });
      r.pause(300);
      const jumpCalls = calls.splice(0);
      const at = positions(r);
      return { jumpCalls, casts, at };
    })()`)) as {
      jumpCalls: string[];
      casts: number;
      at: Positions;
    };
    expect(result.jumpCalls).toEqual(['n10', 'n20']);
    expect(result.at.n10).toEqual([0, 1990]);
    expect(result.at.n20).toEqual([0, 2000]);
    expect(result.casts).toBe(200);
  });

  it('live mode still applies the scrolls it catches up with', async () => {
    const at = (await page.evaluate(`(async () => {
      const events = [
        meta(0), snap(0, [box(10, 100, [fill(11, 900)]), box(20, 100, [fill(21, 900)])]),
        scroll(50, 10, 100), scroll(60, 10, 150),
      ];
      const r = await make(events, { useVirtualDom: false, liveMode: true });
      r.pause(80);
      r.startLive(T + 1000);
      r.addEvent(scroll(100, 10, 200));
      r.addEvent(scroll(110, 20, 300));
      return settled(r);
    })()`)) as Positions;
    expect(at.n10).toEqual([0, 200]);
    expect(at.n20).toEqual([0, 300]);
  });

  it('an event listener that seeks during a seek does not change the outcome', async () => {
    const at = (await page.evaluate(`(async () => {
      const events = [
        meta(0), snap(0, [box(10, 100, [fill(11, 900)])]),
        scroll(50, 10, 100), { type: 5, data: { tag: 'x', payload: {} }, timestamp: T + 60 },
        scroll(70, 10, 200), scroll(80, 10, 300), end(400),
      ];
      const r = await make(events, { useVirtualDom: false });
      let nested = false;
      r.on('custom-event', () => { if (!nested) { nested = true; r.pause(55); } });
      r.pause(300);
      return settled(r);
    })()`)) as Positions;
    expect(at.n10).toEqual([0, 300]);
  });
});
