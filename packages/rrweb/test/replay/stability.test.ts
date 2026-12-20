import * as fs from 'fs';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import { launchPuppeteer } from '../utils';

/**
 * RP1: the replayer must not blank or hang on unusual recordings.
 * Each test builds a tiny recording inside the page and checks what the
 * replayer made of it.
 */
describe('replay stability (RP1)', () => {
  vi.setConfig({ testTimeout: 30_000 });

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
      var page = (bodyChildren, extra) => ({
        id: 1, type: 0, childNodes: [
          { id: 2, type: 1, name: 'html', publicId: '', systemId: '' },
          el(3, 'html', [el(4, 'head'), el(5, 'body', bodyChildren)]),
        ],
      });
      var mut = (t, d) => ({ type: 3, data: Object.assign({ source: 0, texts: [], attributes: [], removes: [], adds: [] }, d), timestamp: T + t });
      var custom = (t, tag) => ({ type: 5, data: { tag, payload: {} }, timestamp: T + t });
      var run = (replayer, ms) => new Promise((resolve) => {
        replayer.on('finish', () => resolve(true));
        replayer.play();
        setTimeout(() => resolve(false), ms);
      });
      var warnings = [];
      var logger = { warn: (...a) => warnings.push(a.map(String).join(' ')) };
    `);
  });

  afterEach(async () => {
    await page.close();
  });

  afterAll(async () => {
    await browser.close();
  });

  it('a throwing event does not stop playback', async () => {
    const result = await page.evaluate(`(async () => {
      const seen = [];
      const events = [meta(0), snap(0, page([])), custom(100, 'boom'), custom(200, 'after')];
      const replayer = new rrweb.Replayer(events, {
        showWarning: false,
        plugins: [{ handler: (e) => { if (e.data && e.data.tag === 'boom') throw new Error('boom'); } }],
      });
      replayer.on('custom-event', (e) => seen.push(e.data.tag));
      const finished = await run(replayer, 3000);
      return { finished, seen };
    })()`);
    expect(result.finished).toBe(true);
    expect(result.seen).toContain('after');
  });

  it('a full snapshot that throws neither hangs playback nor throws out of a seek', async () => {
    const result = await page.evaluate(`(async () => {
      const second = snap(300, page([el(30, 'div', [], { id: 'second' })]));
      const events = [
        meta(0), snap(0, page([el(10, 'div', [], { id: 'first' })])),
        meta(290), second,
        meta(350), snap(350, page([el(40, 'div', [], { id: 'third' })])),
        mut(400, { adds: [{ parentId: 5, nextId: null, node: el(31, 'p', [], { id: 'late' }) }] }),
      ];
      const make = () => new rrweb.Replayer(events, {
        showWarning: false,
        plugins: [{ onBuild: (n) => { if (n.id === 'second') throw new Error('boom'); } }],
      });
      let seekThrew = false;
      const a = make();
      try { a.pause(500); } catch (e) { seekThrew = true; }
      const thirdAfterSeek = !!a.iframe.contentDocument.getElementById('third');
      const b = make();
      const finished = await run(b, 4000);
      return { seekThrew, thirdAfterSeek, finished, third: !!b.iframe.contentDocument.getElementById('third') };
    })()`);
    expect(result).toEqual({
      seekThrew: false,
      thirdAfterSeek: true,
      finished: true,
      third: true,
    });
  });

  it('a poster full snapshot that throws is not an uncaught error', async () => {
    const result = await page.evaluate(`(async () => {
      const errors = [];
      window.addEventListener('error', (e) => { errors.push(String(e.message)); e.preventDefault(); });
      const events = [meta(0), snap(0, page([el(10, 'div', [], { id: 'first' })])), custom(100, 'end')];
      const replayer = new rrweb.Replayer(events, { showWarning: false });
      // the rebuild target guard refuses this iframe: rebuild() throws
      replayer.iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts');
      await new Promise((r) => setTimeout(r, 100));
      return errors;
    })()`);
    expect(result).toEqual([]);
  });

  it('a throwing event still reaches the bookkeeping after it (event-cast, later handlers)', async () => {
    const result = await page.evaluate(`(async () => {
      const cast = [];
      const handled = [];
      const events = [meta(0), snap(0, page([])), custom(100, 'boom'), custom(200, 'after')];
      const replayer = new rrweb.Replayer(events, {
        showWarning: false,
        plugins: [
          { handler: (e) => { if (e.data && e.data.tag === 'boom') throw new Error('boom'); } },
          { handler: (e) => { if (e.data && e.data.tag) handled.push(e.data.tag); } },
        ],
      });
      // a listener that throws makes the cast of the 'boom' event itself throw
      replayer.on('custom-event', (e) => { if (e.data.tag === 'boom') throw new Error('listener'); });
      replayer.on('event-cast', (e) => { if (e.data && e.data.tag) cast.push(e.data.tag); });
      await run(replayer, 3000);
      return { cast, handled };
    })()`);
    expect(result).toEqual({
      cast: ['boom', 'after'],
      handled: ['boom', 'after'],
    });
  });

  it('a throwing incremental event still runs the skip-inactive bookkeeping', async () => {
    const result = await page.evaluate(`(async () => {
      const click = (t) => ({ type: 3, data: { source: 2, type: 2, id: 5, x: 1, y: 1 }, timestamp: T + t });
      const events = [meta(0), snap(0, page([])), click(100), click(60000)];
      const replayer = new rrweb.Replayer(events, { showWarning: false, skipInactive: true });
      let skipStarts = 0;
      replayer.on('skip-start', () => skipStarts++);
      const original = replayer.applyIncremental.bind(replayer);
      replayer.applyIncremental = (e, isSync) => {
        if (e.timestamp === T + 100) throw new Error('boom');
        return original(e, isSync);
      };
      replayer.play();
      await new Promise((r) => setTimeout(r, 600));
      replayer.pause();
      return skipStarts;
    })()`);
    expect(result).toBe(1);
  });

  it('a seek past a throwing event still applies the later events', async () => {
    const result = await page.evaluate(`(async () => {
      const events = [
        meta(0), snap(0, page([])), custom(100, 'boom'),
        mut(200, { adds: [{ parentId: 5, nextId: null, node: el(14, 'i', [], { id: 'late' }) }] }),
      ];
      const replayer = new rrweb.Replayer(events, {
        showWarning: false,
        plugins: [{ handler: (e) => { if (e.data && e.data.tag === 'boom') throw new Error('boom'); } }],
      });
      let threw = false;
      try { replayer.play(300); replayer.pause(); } catch (e) { threw = true; }
      return { threw, late: !!replayer.iframe.contentDocument.getElementById('late') };
    })()`);
    expect(result).toEqual({ threw: false, late: true });
  });

  it('a failed rebuild leaves a blank page, not the previous one', async () => {
    const result = await page.evaluate(`(async () => {
      const events = [
        meta(0), snap(0, page([el(10, 'div', [], { id: 'first' })])),
        meta(300), snap(300, page([el(30, 'div', [], { id: 'second' })])),
      ];
      const replayer = new rrweb.Replayer(events, { showWarning: false });
      replayer.pause(100);
      const firstShown = !!replayer.iframe.contentDocument.getElementById('first');
      replayer.iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts');
      
      replayer.pause(500);
      
      const doc = replayer.iframe.contentDocument;
      return { firstShown, children: doc.childNodes.length, first: !!doc.getElementById('first') };
    })()`);
    expect(result).toEqual({ firstShown: true, children: 0, first: false });
  });

  it('a node that cannot be built costs only its own subtree', async () => {
    const result = await page.evaluate(`(async () => {
      const broken = { id: 20, type: 2, tagName: 'section', attributes: {} }; // no childNodes
      const events = [
        meta(0),
        snap(0, page([el(10, 'div', [], { id: 'before' }), broken, el(11, 'div', [], { id: 'after' })])),
      ];
      const replayer = new rrweb.Replayer(events, { showWarning: false });
      replayer.pause(50);
      const doc = replayer.iframe.contentDocument;
      return { before: !!doc.getElementById('before'), after: !!doc.getElementById('after') };
    })()`);
    expect(result).toEqual({ before: true, after: true });
  });

  it('a refused tag name replays the same live and after a seek', async () => {
    const result = await page.evaluate(`(async () => {
      const bad = (id, text) => el(id, '1bad', [txt(id + 1, text)]);
      const events = [
        meta(0), snap(0, page([bad(10, 'one')])),
        mut(100, { adds: [{ parentId: 5, nextId: null, node: el(20, '1bad') }, { parentId: 20, nextId: null, node: txt(21, 'two') }] }),
        mut(200, { adds: [{ parentId: 5, nextId: null, node: el(30, 'i', [], { id: 'end' }) }] }),
      ];
      const live = new rrweb.Replayer(events, { showWarning: false });
      await run(live, 3000);
      const seeked = new rrweb.Replayer(events, { showWarning: false });
      seeked.pause(150);
      const bodyOf = (r) => r.iframe.contentDocument.body;
      const first = bodyOf(seeked).firstChild;
      seeked.pause(250);
      return {
        live: bodyOf(live).innerHTML,
        seeked: bodyOf(seeked).innerHTML,
        reused: bodyOf(seeked).firstChild === first,
      };
    })()`);
    expect(result.live).toContain('one');
    expect(result.live).toContain('two');
    expect(result.seeked).toBe(result.live);
    expect(result.reused).toBe(true);
  });

  it('replays CDATA (live and fast-forwarded) as text', async () => {
    const result = await page.evaluate(`(async () => {
      const cdata = (id, t) => ({ id, type: 4, textContent: t });
      const events = [
        meta(0),
        snap(0, page([el(10, 'p', [cdata(12, 'a < b')])])),
        mut(100, { adds: [{ parentId: 10, nextId: null, node: cdata(13, ' c') }] }),
        mut(200, { adds: [{ parentId: 5, nextId: null, node: el(14, 'i', [], { id: 'end' }) }] }),
      ];
      const live = new rrweb.Replayer(events, { showWarning: false });
      await run(live, 3000);
      const seeked = new rrweb.Replayer(events, { showWarning: false });
      seeked.pause(150);
      const style = (r) => r.iframe.contentDocument.querySelector('p').textContent;
      return { live: style(live), seeked: style(seeked) };
    })()`);
    expect(result.live).toBe('a < b c');
    expect(result.seeked).toBe('a < b c');
  });

  it('a document added under a non-iframe parent does not wipe the replay', async () => {
    const result = await page.evaluate(`(async () => {
      const doc = { id: 50, type: 0, childNodes: [] };
      const events = [
        meta(0), snap(0, page([el(10, 'div', [], { id: 'keep' })])),
        mut(100, { adds: [{ parentId: 5, nextId: null, node: doc }] }),
        mut(200, { adds: [{ parentId: 5, nextId: null, node: el(14, 'i', [], { id: 'end' }) }] }),
      ];
      const live = new rrweb.Replayer(events, { showWarning: false });
      await run(live, 3000);
      const seeked = new rrweb.Replayer(events, { showWarning: false });
      seeked.pause(150);
      const state = (r) => ({ keep: !!r.iframe.contentDocument.getElementById('keep'), end: !!r.iframe.contentDocument.getElementById('end') });
      return { live: state(live), seeked: state(seeked) };
    })()`);
    expect(result.live).toEqual({ keep: true, end: true });
    expect(result.seeked.keep).toBe(true);
  });

  it('a full snapshot without an html element does not break the rebuild', async () => {
    const result = await page.evaluate(`(async () => {
      const root = { id: 1, type: 0, childNodes: [{ id: 2, type: 1, name: 'html', publicId: '', systemId: '' }] };
      const events = [meta(0), snap(0, root), custom(100, 'after')];
      const replayer = new rrweb.Replayer(events, { logger, showWarning: true });
      const seen = [];
      replayer.on('custom-event', (e) => seen.push(e.data.tag));
      await new Promise((r) => setTimeout(r, 50));
      replayer.pause(50);
      const finished = await run(replayer, 3000);
      return { finished, seen, warnings: warnings.filter((w) => /rebuild/i.test(w)) };
    })()`);
    expect(result.warnings).toEqual([]);
    expect(result).toMatchObject({ finished: true, seen: ['after'] });
  });

  it('an attributes mutation on a text node is skipped without aborting the event', async () => {
    const result = await page.evaluate(`(async () => {
      const events = [
        meta(0), snap(0, page([el(10, 'div', [txt(11, 'hello')], { id: 'host' })])),
        mut(100, { attributes: [{ id: 11, attributes: { a: null, b: 'x' } }] }),
      ];
      const replayer = new rrweb.Replayer(events, { logger, showWarning: true });
      const finished = await run(replayer, 3000);
      return { finished, text: replayer.iframe.contentDocument.getElementById('host').textContent, warnings };
    })()`);
    expect(result.finished).toBe(true);
    expect(result.text).toBe('hello');
    expect(result.warnings.filter((w) => /Exception|checkout/.test(w))).toEqual(
      [],
    );
  });

  it('rebuilds after the replayer root is re-attached (the iframe document is replaced)', async () => {
    const result = await page.evaluate(`(async () => {
      const events = [
        meta(0), snap(0, page([el(10, 'div', [], { id: 'first' })])),
        meta(300), snap(300, page([el(30, 'div', [], { id: 'second' })])),
      ];
      const replayer = new rrweb.Replayer(events, { logger, showWarning: true });
      const before = replayer.iframe.contentDocument;
      const wrapper = replayer.wrapper;
      const parent = wrapper.parentNode;
      parent.removeChild(wrapper);
      parent.appendChild(wrapper);
      await new Promise((r) => setTimeout(r, 100));
      replayer.pause(500);
      return {
        replaced: replayer.iframe.contentDocument !== before,
        second: !!replayer.iframe.contentDocument.getElementById('second'),
        warnings: warnings.filter((w) => /unprotected|rebuild/i.test(w)),
      };
    })()`);
    expect(result.replaced).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.second).toBe(true);
  });

  it('a rejected media play() is not an unhandled rejection', async () => {
    const result = await page.evaluate(`(async () => {
      const rejections = [];
      window.addEventListener('unhandledrejection', (e) => { rejections.push(String(e.reason)); e.preventDefault(); });
      let calls = 0;
            const events = [
        meta(0), snap(0, page([el(10, 'video', [], { id: 'v' })])),
        { type: 3, data: { source: 7, type: 0, id: 10, currentTime: 0 }, timestamp: T + 100 },
        custom(300, 'end'),
      ];
      const replayer = new rrweb.Replayer(events, { showWarning: false });
      replayer.iframe.contentWindow.HTMLMediaElement.prototype.play = function () { calls++; return Promise.reject(new Error('NotAllowedError')); };
      await run(replayer, 3000);
      await new Promise((r) => setTimeout(r, 100));
      return { calls, rejections };
    })()`);
    expect(result.calls).toBeGreaterThan(0);
    expect(result.rejections).toEqual([]);
  });
});
