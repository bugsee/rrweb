import * as fs from 'fs';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import type { recordOptions } from '../../src/types';
import {
  EventType,
  IncrementalSource,
  NodeType,
  type eventWithTime,
  type listenerHandler,
  type serializedNodeWithId,
} from '@rrweb/types';
import { launchPuppeteer } from '../utils';

// Bugsee P23, in real Chromium: what jsdom cannot show (layout, ResizeObserver, scroll events per element, the CSSOM's
// own serialization, selection in a frame).

interface IWindow extends Window {
  rrweb: {
    record: (
      options: recordOptions<eventWithTime>,
    ) => listenerHandler | undefined;
  };
  emit: (e: eventWithTime) => undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function find(
  node: serializedNodeWithId,
  pred: (n: any) => boolean,
  out: any[] = [],
) {
  if (pred(node)) out.push(node);
  if ('childNodes' in node) for (const c of node.childNodes) find(c, pred, out);
  return out;
}

describe('P23 recording correctness (real browser)', function () {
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

  async function open(
    html: string,
    options: Record<string, unknown> = {},
    head = '',
  ) {
    const page = await browser.newPage();
    await page.goto('about:blank');
    await page.setContent(
      `<!DOCTYPE html><html><head>${head}</head><body>${html}</body></html>`,
    );
    await page.evaluate(code);
    const events: eventWithTime[] = [];
    await page.exposeFunction('emit', (e: eventWithTime) => {
      events.push(e);
    });
    await page.evaluate((opts) => {
      const w = window as unknown as IWindow;
      w.rrweb.record({ emit: (e) => w.emit(e), ...opts });
    }, options);
    await sleep(50);
    return { page, events };
  }

  const incremental = (events: eventWithTime[], source: IncrementalSource) =>
    events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot && e.data.source === source,
      )
      .map((e) => e.data as any);
  const frame = (page: puppeteer.Page) =>
    page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))),
    );
  const idOf = (events: eventWithTime[], elId: string) => {
    const snap = events.find((e) => e.type === EventType.FullSnapshot) as any;
    return find(snap.data.node, (n) => n.attributes?.id === elId)[0]?.id;
  };

  describe('scroll: one throttle per element', () => {
    it('records the scrolls of several elements within one window', async () => {
      const { page, events } = await open(
        ['a', 'b', 'c']
          .map(
            (i) =>
              `<div id="${i}" style="height:50px;overflow:auto"><div style="height:2000px"></div></div>`,
          )
          .join(''),
      );
      await page.evaluate(() => {
        for (const id of ['a', 'b', 'c'])
          document.getElementById(id)!.scrollTop = 40;
      });
      await frame(page);
      await sleep(400);
      const ids = incremental(events, IncrementalSource.Scroll).map(
        (s) => s.id,
      );
      for (const el of ['a', 'b', 'c']) expect(ids).toContain(idOf(events, el));
      await page.close();
    });

    it('still throttles one element', async () => {
      const { page, events } = await open(
        `<div id="a" style="height:50px;overflow:auto"><div style="height:2000px"></div></div>`,
        { sampling: { scroll: 200 } },
      );
      await page.evaluate(async () => {
        const el = document.getElementById('a')!;
        for (let i = 1; i <= 6; i++) {
          el.scrollTop = i * 10;
          await new Promise((r) => requestAnimationFrame(() => r(null)));
        }
      });
      await sleep(400);
      const scrolls = incremental(events, IncrementalSource.Scroll);
      expect(scrolls.length).toBeGreaterThan(0);
      expect(scrolls.length).toBeLessThan(6);
      expect(scrolls[scrolls.length - 1].y).toBe(60);
      await page.close();
    });
  });

  describe('CSSOM paths record absolute urls', () => {
    const head =
      '<base href="http://example.test/base/"><style id="s"></style>';
    const attrs = (events: eventWithTime[]) =>
      JSON.stringify(
        events.filter(
          (e) =>
            e.type === EventType.IncrementalSnapshot &&
            (e.data.source === IncrementalSource.StyleSheetRule ||
              e.data.source === IncrementalSource.StyleDeclaration),
        ),
      );
    it('Chrome keeps a relative url relative on the style paths (the premise)', async () => {
      const { page } = await open('<div id="d"></div>', {}, head);
      const v = await page.evaluate(() => {
        const d = document.getElementById('d')!;
        d.style.setProperty('background-image', 'url(b.png)');
        return d.style.getPropertyValue('background-image');
      });
      expect(v).toBe('url("b.png")');
      await page.close();
    });
    it('an @import with a string is made absolute', async () => {
      const { page, events } = await open('', {}, head);
      await page.evaluate(() => {
        const sheet = (document.getElementById('s') as HTMLStyleElement).sheet!;
        sheet.insertRule('@import "imp.css";', 0);
      });
      await sleep(150);
      expect(attrs(events)).toContain('http://example.test/base/imp.css');
      await page.close();
    });
    it('insertRule, replaceSync, replace and setProperty on a rule', async () => {
      const { page, events } = await open('', {}, head);
      await page.evaluate(async () => {
        const sheet = (document.getElementById('s') as HTMLStyleElement).sheet!;
        sheet.insertRule('a{background:url(ins.png)}');
        (sheet.cssRules[0] as CSSStyleRule).style.setProperty(
          'background-image',
          'url( "prop.png" )',
        );
        const c = new CSSStyleSheet();
        document.adoptedStyleSheets = [c];
        c.replaceSync('b{background:url(sync.png)}');
        await c.replace('i{background:url(async.png)}');
      });
      await sleep(150);
      const out = attrs(events);
      for (const f of ['ins.png', 'prop.png', 'sync.png', 'async.png'])
        expect(out).toContain(`http://example.test/base/${f}`);
      expect(out).not.toMatch(/url\(["']?(ins|prop|sync|async)\.png/);
      await page.close();
    });
  });

  describe('text mutations', () => {
    it('one entry per node in a batch, with the last value', async () => {
      const { page, events } = await open('<p id="p">start</p>');
      await page.evaluate(() => {
        const t = document.getElementById('p')!.firstChild as Text;
        for (let i = 0; i < 5; i++) t.data = `v${i}`;
      });
      await sleep(150);
      const texts = incremental(events, IncrementalSource.Mutation).flatMap(
        (m) => m.texts,
      );
      expect(texts).toHaveLength(1);
      expect(texts[0].value).toBe('v4');
      await page.close();
    });
    it('keeps the mask of a masked node', async () => {
      const { page, events } = await open('<p id="p" class="m">start</p>', {
        maskTextClass: 'm',
      });
      await page.evaluate(() => {
        const t = document.getElementById('p')!.firstChild as Text;
        for (let i = 0; i < 3; i++) t.data = `secret${i}`;
      });
      await sleep(150);
      const texts = incremental(events, IncrementalSource.Mutation).flatMap(
        (m) => m.texts,
      );
      expect(texts).toHaveLength(1);
      expect(texts[0].value).toBe('*******');
      expect(JSON.stringify(events)).not.toContain('secret');
      await page.close();
    });
  });

  describe('style attribute mutation', () => {
    it('absolutifies a relative url in the compact diff', async () => {
      const { page, events } = await open(
        '<div id="d" style="color: red; margin: 1px; padding: 2px; border: 1px solid blue"></div>',
        {},
        '<base href="http://example.test/base/">',
      );
      await page.evaluate(() => {
        document.getElementById('d')!.style.backgroundImage = 'url(rel.png)';
      });
      await sleep(150);
      const out = JSON.stringify(
        incremental(events, IncrementalSource.Mutation),
      );
      expect(out).toContain('http://example.test/base/rel.png');
      expect(out).not.toMatch(/url\(["']?rel\.png/);
      await page.close();
    });

    it('diffs once per element: hundreds of variables set one by one', async () => {
      const { page, events } = await open(
        '<div id="d" style="color: red"></div>',
      );
      const result = await page.evaluate(async () => {
        const d = document.getElementById('d')!;
        let spans = 0;
        const orig = document.createElement;
        document.createElement = function (this: Document, ...args: any[]) {
          if (args[0] === 'span') spans++;
          return (orig as any).apply(this, args);
        } as any;
        const t = performance.now();
        for (let i = 0; i < 600; i++) d.style.setProperty(`--v${i}`, `${i}`);
        d.style.color = 'blue';
        // the mutation callback runs in a microtask after this task
        await new Promise((r) => setTimeout(r, 0));
        const ms = performance.now() - t;
        document.createElement = orig;
        return { spans, ms };
      });
      await sleep(200);
      expect(result.spans).toBe(1);
      const attrs = incremental(events, IncrementalSource.Mutation).flatMap(
        (m) => m.attributes,
      );
      const style = attrs[0].attributes.style;
      const text = typeof style === 'string' ? style : JSON.stringify(style);
      expect(text).toContain('--v599');
      expect(text).toContain('--v0');
      expect(text).toContain('blue');
      await page.close();
    });

    it('a style the maskAttributeFn changes is never sent as the coalesced diff (P19 wins)', async () => {
      const p2 = await browser.newPage();
      await p2.goto('about:blank');
      await p2.setContent(
        '<!DOCTYPE html><html><body><div id="d" style="font-family: Georgia, Times, serif; margin: 1px 2px 3px 4px; padding: 2px 3px 4px 5px; border: 1px solid blue; outline: 1px solid red; background: linear-gradient(to right, red, blue 20%, green 80%)"></div></body></html>',
      );
      await p2.evaluate(code);
      const evs: eventWithTime[] = [];
      await p2.exposeFunction('emit', (e: eventWithTime) => {
        evs.push(e);
      });
      await p2.evaluate(() => {
        const w = window as any;
        w.rrweb.record({
          emit: (e: any) => w.emit(e),
          maskAttributeFn: (name: string, v: string) =>
            name === 'style' ? v.replace(/SECRET[A-Za-z0-9]*/g, '***') : v,
        });
      });
      await sleep(100);
      await p2.evaluate(() => {
        const d = document.getElementById('d')!;
        d.style.setProperty('--token', 'SECRETabc123');
        for (let i = 0; i < 3; i++) d.style.setProperty(`--v${i}`, `${i}`);
        d.style.backgroundImage = 'url(SECRETimg.png)';
        d.style.color = 'blue';
      });
      await sleep(250);
      const all = JSON.stringify(evs);
      expect(all).not.toContain('SECRET');
      const attrs = incremental(evs, IncrementalSource.Mutation).flatMap(
        (m) => m.attributes,
      );
      // the masked string was sent, not a diff object
      expect(typeof attrs[0].attributes.style).toBe('string');
      expect(attrs[0].attributes.style).toContain('***');
      await p2.close();
    });

    it('records a reverted property as unchanged', async () => {
      const { page, events } = await open(
        '<div id="d" style="color: red; margin: 1px; padding: 2px"></div>',
      );
      await page.evaluate(async () => {
        const d = document.getElementById('d')!;
        d.style.color = 'blue';
        d.style.color = 'red';
        d.style.margin = '3px';
        d.style.removeProperty('padding');
      });
      await sleep(150);
      const m = incremental(events, IncrementalSource.Mutation).flatMap(
        (x) => x.attributes,
      )[0];
      const style = m.attributes.style;
      const text = typeof style === 'string' ? style : style;
      if (typeof text === 'object') {
        expect(text.color).toBeUndefined();
        expect(text.margin).toBe('3px');
        expect(text.padding).toBe(false);
      } else {
        expect(text).toContain('margin: 3px');
        expect(text).not.toContain('padding');
      }
      await page.close();
    });
  });

  describe("Chrome's expansion of `all`", () => {
    it('records the declarations as written, not the expansion of `all`', async () => {
      const css =
        '.a{all:unset;padding:1px;color:red} .b{all:unset !important;padding:10px !important;color:red} .c{color:red;all:unset;display:block;width:5px}';
      const { page, events } = await open(
        '<i class="a"></i><i class="b"></i><i class="c"></i>',
        {},
        `<style>${css}</style>`,
      );
      const snap = events.find((e) => e.type === EventType.FullSnapshot) as any;
      const style = find(snap.data.node, (n) => n.tagName === 'style')[0];
      const recorded: string = style.attributes._cssText;
      expect(recorded).toContain('all:unset !important');
      expect(recorded).toContain('all:unset;');
      // Chrome lists the whole expansion (`font: unset; ...`: hundreds of properties) in `cssText`
      expect(recorded).not.toContain('font: unset');
      expect(recorded.length).toBeLessThan(600);
      // and the recorded rules style the elements as the page's own do
      const same = await page.evaluate((recordedCss) => {
        const read = () =>
          [...document.querySelectorAll('i')]
            .map((e) => {
              const c = getComputedStyle(e);
              return [c.color, c.paddingTop, c.display, c.width].join('/');
            })
            .join('|');
        const before = read();
        document.querySelector('style')!.textContent = recordedCss;
        return before === read();
      }, recorded);
      expect(same).toBe(true);
      await page.close();
    });
  });

  describe("Chrome's expansion of `all` in a nested rule (P28)", () => {
    it('records the declarations as written for rules in @media, @supports, @layer and a nest of them', async () => {
      const css =
        '@media all{.a{all:unset;padding:1px;color:red}} @supports (display:block){.c{color:red;all:unset;display:block;width:5px}} @layer x{.d{all:unset !important;padding:3px !important}} @media all{@supports (display:block){.e{all:unset;padding:4px}}} .f{color:blue}';
      const { page, events } = await open(
        '<i class="a"></i><i class="c"></i><i class="d"></i><i class="e"></i><i class="f"></i>',
        {},
        `<style>${css}</style>`,
      );
      const snap = events.find((e) => e.type === EventType.FullSnapshot) as any;
      const style = find(snap.data.node, (n) => n.tagName === 'style')[0];
      const recorded: string = style.attributes._cssText;
      expect(recorded).toContain('all:unset;');
      expect(recorded).toContain('all:unset !important');
      expect(recorded).toContain('.f { color: blue; }');
      expect(recorded).not.toContain('font: unset');
      expect(recorded.length).toBeLessThan(900);
      // and the recorded rules style the elements as the page's own do
      const same = await page.evaluate((recordedCss) => {
        const read = () =>
          [...document.querySelectorAll('i')]
            .map((e) => {
              const c = getComputedStyle(e);
              return [c.color, c.paddingTop, c.display, c.width].join('/');
            })
            .join('|');
        const before = read();
        document.querySelector('style')!.textContent = recordedCss;
        return before === read();
      }, recorded);
      expect(same).toBe(true);
      await page.close();
    });
  });

  describe('selection in a same-origin iframe', () => {
    it('is recorded once, with the iframe document', async () => {
      const { page, events } = await open(
        '<iframe id="f" srcdoc="<p id=p>hello selected world</p>"></iframe>',
      );
      await sleep(300);
      await page.evaluate(() => {
        const frameDoc = (document.getElementById('f') as HTMLIFrameElement)
          .contentDocument!;
        const range = frameDoc.createRange();
        range.selectNodeContents(frameDoc.getElementById('p')!);
        const sel = frameDoc.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
      });
      await sleep(300);
      const selections = incremental(events, IncrementalSource.Selection);
      expect(selections.length).toBe(1);
      expect(selections[0].ranges.length).toBe(1);
      expect(selections[0].ranges[0].start).toBeGreaterThan(0);
      await page.close();
    });
  });

  describe('P24 review', () => {
    it('a checkout drops the size queued for a blocked element before it (coalesced batch)', async () => {
      const page = await browser.newPage();
      await page.goto('about:blank');
      await page.setContent(
        '<!DOCTYPE html><html><body><img id="b" class="rr-block" style="display:block;width:100px;height:50px"><div id="d"></div></body></html>',
      );
      await page.evaluate(code);
      const events: eventWithTime[] = [];
      await page.exposeFunction('emit', (e: eventWithTime) => {
        events.push(e);
      });
      await page.evaluate(async () => {
        const w = window as unknown as IWindow & { rrweb: any };
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        w.rrweb.record({
          emit: (e: eventWithTime) => w.emit(e),
          blockClass: 'rr-block',
          mutationStorm: {
            snapshot: false,
            coalesce: { nodesPerSecond: 1, windowMs: 1500 },
          },
        });
        const img = document.getElementById('b')!;
        const d = document.getElementById('d')!;
        await wait(200);
        // a burst: the batches after the first are held for the window
        for (let i = 0; i < 4; i++) {
          d.appendChild(document.createElement('p'));
          await wait(30);
        }
        img.style.width = '200px';
        await new Promise((r) =>
          requestAnimationFrame(() => setTimeout(r, 50)),
        ); // reported, queued in the held batch
        img.style.width = '100px'; // back at the size the checkout serializes
        w.rrweb.record.takeFullSnapshot();
        await wait(2000);
      });
      const lastFull = events
        .map((e) => e.type)
        .lastIndexOf(EventType.FullSnapshot);
      const id = await page.evaluate(() =>
        (window as any).rrweb.record.mirror.getId(document.getElementById('b')),
      );
      const after = incremental(
        events.slice(lastFull),
        IncrementalSource.Mutation,
      )
        .flatMap((m) => m.attributes)
        .filter((a: any) => a.id === id && a.attributes.rr_width !== undefined);
      expect(lastFull).toBeGreaterThan(0);
      expect(after.map((a: any) => a.attributes.rr_width)).not.toContain(
        '200px',
      );
      await page.close();
    });

    it('a sliced snapshot with maskAttributeFn survives a form control named tagName', async () => {
      const page = await browser.newPage();
      await page.goto('about:blank');
      await page.setContent(
        `<!DOCTYPE html><html><body><form><input name="tagName" value="x"></form>${Array.from(
          { length: 100 },
          (_, i) => `<p>row ${i}</p>`,
        ).join('')}</body></html>`,
      );
      await page.evaluate(code);
      const events: eventWithTime[] = [];
      await page.exposeFunction('emit', (e: eventWithTime) => {
        events.push(e);
      });
      await page.evaluate(() => {
        const w = window as unknown as IWindow & { rrweb: any };
        w.rrweb.record({
          emit: (e: eventWithTime) => w.emit(e),
          sliceSnapshot: { budgetMs: 0 },
          maskAttributeFn: (_n: string, v: string) => v,
        });
      });
      await sleep(500);
      expect(events.some((e) => e.type === EventType.FullSnapshot)).toBe(true);
      await page.close();
    });

    it('records attribute changes of a form with a control named tagName, immediate and held (P25)', async () => {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto('about:blank');
      await page.setContent(
        `<!DOCTYPE html><html><body><form id="f"><input name="tagName" value="x"></form>${Array.from(
          { length: 100 },
          (_, i) => `<p>row ${i}</p>`,
        ).join('')}</body></html>`,
      );
      await page.evaluate(code);
      const events: eventWithTime[] = [];
      await page.exposeFunction('emit', (e: eventWithTime) => {
        events.push(e);
      });
      await page.evaluate(() => {
        const w = window as unknown as IWindow & { rrweb: any };
        w.rrweb.record({
          emit: (e: eventWithTime) => w.emit(e),
          sliceSnapshot: { budgetMs: 0 },
          maskAttributeFn: (_n: string, v: string) => v,
        });
        // while the sliced snapshot holds the buffer: the batch is held, then re-masked
        document.getElementById('f')!.setAttribute('data-held', 'h');
      });
      await sleep(500);
      await page.evaluate(() => {
        document.getElementById('f')!.setAttribute('data-now', 'n'); // immediate
      });
      await sleep(300);
      const seen = JSON.stringify(
        events.filter((e) => e.type === EventType.IncrementalSnapshot),
      );
      expect(errors).toEqual([]);
      expect(seen).toContain('data-now');
      expect(JSON.stringify(events)).toContain('data-held');
      await page.close();
    });
    it('serializes and records a form with a control named tagName inside a same-origin iframe (P25)', async () => {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto('about:blank');
      await page.setContent(
        `<!DOCTYPE html><html><body><iframe id="fr" srcdoc="<form id='f'><input name='tagName' value='x'></form>"></iframe>${Array.from(
          { length: 100 },
          (_, i) => `<p>row ${i}</p>`,
        ).join('')}</body></html>`,
      );
      await page.evaluate(code);
      const events: eventWithTime[] = [];
      await page.exposeFunction('emit', (e: eventWithTime) => {
        events.push(e);
      });
      await page.waitForFunction(
        () =>
          (document.getElementById('fr') as HTMLIFrameElement).contentDocument
            ?.readyState === 'complete',
      );
      await page.evaluate(() => {
        const w = window as unknown as IWindow & { rrweb: any };
        w.rrweb.record({
          emit: (e: eventWithTime) => w.emit(e),
          sliceSnapshot: { budgetMs: 0 },
          maskAttributeFn: (_n: string, v: string) => v,
        });
        // the form is the iframe's own (another realm: `instanceof HTMLFormElement` is false for it)
        (document.getElementById('fr') as HTMLIFrameElement)
          .contentDocument!.getElementById('f')!
          .setAttribute('data-held', 'h');
      });
      await sleep(500);
      await page.evaluate(() => {
        (document.getElementById('fr') as HTMLIFrameElement)
          .contentDocument!.getElementById('f')!
          .setAttribute('data-now', 'n');
      });
      await sleep(300);
      const text = JSON.stringify(events);
      expect(errors).toEqual([]);
      expect(text).toContain('"tagName":"form"');
      expect(text).toContain('data-held');
      expect(text).toContain('data-now');
      await page.close();
    });
  });
  describe('blocked placeholders follow the size of their element', () => {
    const resizes = (events: eventWithTime[]) =>
      incremental(events, IncrementalSource.Mutation)
        .flatMap((m) => m.attributes)
        .filter((a) => a.attributes.rr_width !== undefined);
    it('reports a resize, once, and nothing while the size is the same', async () => {
      const { page, events } = await open(
        '<img id="b" class="rr-block" style="display:block;width:100px;height:50px"><p id="p">x</p>',
        { blockClass: 'rr-block' },
      );
      await sleep(150);
      expect(resizes(events)).toHaveLength(0); // the first notification matches the snapshot
      await page.evaluate(() => {
        document.getElementById('b')!.style.width = '200px';
      });
      await sleep(200);
      const r = resizes(events);
      expect(r).toHaveLength(1);
      expect(r[0].id).toBe(
        await page.evaluate(() =>
          (window as any).rrweb.record.mirror.getId(
            document.getElementById('b'),
          ),
        ),
      );
      expect(r[0].attributes).toEqual({ rr_width: '200px', rr_height: '50px' });
      await page.close();
    });
    it('a checkout refreshes the size the element is known by (P24)', async () => {
      const page = await browser.newPage();
      await page.goto('about:blank');
      await page.setContent(
        '<!DOCTYPE html><html><body><img id="b" class="rr-block" style="display:block;width:100px;height:50px"></body></html>',
      );
      await page.evaluate(code);
      const events: eventWithTime[] = [];
      await page.exposeFunction('emit', (e: eventWithTime) => {
        events.push(e);
      });
      await page.evaluate(async () => {
        const w = window as unknown as IWindow & { rrweb: any };
        // recording starts: serialized at 100px, observed, its first notification still pending
        w.rrweb.record({
          emit: (e: eventWithTime) => w.emit(e),
          blockClass: 'rr-block',
        });
        const img = document.getElementById('b')!;
        img.style.width = '200px';
        w.rrweb.record.takeFullSnapshot(); // a checkout at 200px: the replay holds 200px
        img.style.width = '100px'; // back to what the first notification reports
        await new Promise((r) =>
          requestAnimationFrame(() => setTimeout(r, 50)),
        );
      });
      await sleep(100);
      const r = resizes(events);
      expect(r.length).toBeGreaterThan(0);
      expect(r[r.length - 1].attributes).toEqual({
        rr_width: '100px',
        rr_height: '50px',
      });
      await page.close();
    });
    it('a blocked element resized and moved in place in one task still reports its size (P24)', async () => {
      const { page, events } = await open(
        ['a', 'b', 'c']
          .map(
            (i) =>
              `<img id="${i}" class="rr-block" style="display:block;width:100px;height:50px">`,
          )
          .join(''),
        { blockClass: 'rr-block', moveInPlace: true },
      );
      await sleep(150);
      await page.evaluate(() => {
        const a = document.getElementById('a')!;
        a.style.width = '200px';
        document.body.appendChild(a); // a move within its parent, decided before the frame's notification
      });
      await sleep(250);
      const id = await page.evaluate(() =>
        (window as any).rrweb.record.mirror.getId(document.getElementById('a')),
      );
      const r = resizes(events).filter((x) => x.id === id);
      expect(r.length).toBeGreaterThan(0);
      expect(r[r.length - 1].attributes.rr_width).toBe('200px');
      await page.close();
    });
    it('the replayer resizes the placeholder (live and fast-forwarded)', async () => {
      const { page, events } = await open(
        '<img class="rr-block" style="display:block;width:100px;height:50px">',
        { blockClass: 'rr-block' },
      );
      await sleep(100);
      await page.evaluate(() => {
        const el = document.querySelector('.rr-block') as HTMLElement;
        el.style.width = '200px';
        el.style.height = '70px';
      });
      await sleep(200);
      expect(resizes(events)).toHaveLength(1);
      const replay = await browser.newPage();
      await replay.goto('about:blank');
      await replay.setContent('<div id="root"></div>');
      await replay.evaluate(code);
      const sizeAfter = (mode: 'pause' | 'play') =>
        replay.evaluate(
          async (evs, m) => {
            document.getElementById('root')!.innerHTML = '';
            const R = (window as any).rrweb.Replayer;
            const r = new R(evs, {
              root: document.getElementById('root'),
              mouseTail: false,
            });
            const total = evs[evs.length - 1].timestamp - evs[0].timestamp;
            if (m === 'pause') r.pause(total + 100);
            else {
              r.play(0);
              await new Promise((res) => setTimeout(res, total + 500));
            }
            const el = r.iframe.contentDocument.querySelector('.rr-block');
            const rect = el.getBoundingClientRect();
            r.destroy?.();
            return [rect.width, rect.height];
          },
          events as any,
          mode,
        );
      expect(await sizeAfter('pause')).toEqual([200, 70]);
      expect(await sizeAfter('play')).toEqual([200, 70]);
      await replay.close();
      await page.close();
    });
    it('reports the size an image had after it loaded (0x0 when serialized)', async () => {
      const { page, events } = await open('', {
        blockClass: 'rr-block',
      });
      await page.evaluate(async () => {
        const img = document.createElement('img');
        img.id = 'i';
        img.className = 'rr-block';
        document.body.appendChild(img);
        await new Promise((r) => setTimeout(r, 100));
        img.style.width = '120px';
        img.style.height = '80px';
        img.style.display = 'block';
      });
      await sleep(300);
      const adds = incremental(events, IncrementalSource.Mutation).flatMap(
        (m) => m.adds,
      );
      const added = adds.find((a: any) => a.node.attributes?.rr_width);
      expect(added.node.attributes.rr_width).toBe('0px');
      const r = resizes(events);
      expect(r[r.length - 1].attributes).toEqual({
        rr_width: '120px',
        rr_height: '80px',
      });
      await page.close();
    });
    it('does not report an element that was removed', async () => {
      const { page, events } = await open(
        '<img id="b" class="rr-block" style="display:block;width:100px;height:50px">',
        { blockClass: 'rr-block' },
      );
      await sleep(100);
      await page.evaluate(() => document.getElementById('b')!.remove());
      await sleep(200);
      expect(resizes(events)).toHaveLength(0);
      await page.close();
    });
  });

  describe('option.selected set from code', () => {
    const inputs = (events: eventWithTime[]) =>
      incremental(events, IncrementalSource.Input);
    const html = `<select id="s"><option value="a">a</option><optgroup label="g"><option id="o" value="b">b</option></optgroup></select>`;
    it('records it, also for an option in an optgroup', async () => {
      const { page, events } = await open(html, { maskAllInputs: false });
      await page.evaluate(() => {
        (document.getElementById('o') as HTMLOptionElement).selected = true;
      });
      await sleep(150);
      const i = inputs(events);
      expect(i).toHaveLength(1);
      expect(i[0].id).toBe(idOf(events, 's'));
      expect(i[0].text).toBe('b');
      await page.close();
    });
    it('a select inside a text-mask region records its mask', async () => {
      const { page, events } = await open(`<div class="m">${html}</div>`, {
        maskAllInputs: false,
        maskTextClass: 'm',
      });
      await page.evaluate(() => {
        (document.getElementById('o') as HTMLOptionElement).selected = true;
      });
      await sleep(150);
      expect(inputs(events)).toHaveLength(1);
      expect(inputs(events)[0].text).toBe('***');
      expect(JSON.stringify(events)).not.toContain('"text":"b"');
      await page.close();
    });
    it('a masked select still records its mask', async () => {
      const { page, events } = await open(html, { maskAllInputs: true });
      await page.evaluate(() => {
        (document.getElementById('o') as HTMLOptionElement).selected = true;
      });
      await sleep(150);
      const all = JSON.stringify(events);
      expect(inputs(events)).toHaveLength(1);
      expect(inputs(events)[0].text).toBe('***');
      expect(all).not.toContain('"text":"b"');
      await page.close();
    });
  });

  describe('review: held paths, privacy, lifecycle', () => {
    const mutationAttrs = (events: eventWithTime[]) =>
      incremental(events, IncrementalSource.Mutation).flatMap(
        (m) => m.attributes,
      );

    it('a style change after a sliced checkout serialized the element mid-batch reaches the replay', async () => {
      const { page, events } = await open(
        `<div id="e" style="color: red; --a: 1; --b: 2; --c: 3"></div>${'<span>x</span>'.repeat(
          30000,
        )}`,
        { sliceSnapshot: { budgetMs: 2 } },
      );
      await sleep(300);
      events.length = 0;
      await page.evaluate(async () => {
        const e = document.getElementById('e')!;
        e.style.color = 'blue';
        (window as any).rrweb.record.takeFullSnapshot(true);
        await new Promise((r) => setTimeout(r, 5));
        e.style.color = 'red';
      });
      await sleep(1500);
      const id = await page.evaluate(() =>
        (window as any).rrweb.record.mirror.getId(document.getElementById('e')),
      );
      const last = mutationAttrs(events)
        .filter((a) => a.id === id)
        .pop();
      expect(last).toBeDefined();
      const style = last.attributes.style;
      expect(typeof style === 'string' ? style : JSON.stringify(style)).toMatch(
        /red/,
      );
      expect(JSON.stringify(style)).not.toBe('{}');
      await page.close();
    });

    it('a blocked element resized while its batch is held still reports its size', async () => {
      const { page, events } = await open(
        '<img id="i" class="rr-block" style="display:block;width:100px;height:50px"><div id="h"></div>',
        {
          blockClass: 'rr-block',
          mutationStorm: { coalesce: { nodesPerSecond: 1, windowMs: 300 } },
        },
      );
      await sleep(100);
      await page.evaluate(async () => {
        const h = document.getElementById('h')!;
        for (let i = 0; i < 20; i++) h.appendChild(document.createElement('b'));
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        for (let i = 0; i < 20; i++) h.appendChild(document.createElement('b'));
        document.getElementById('i')!.style.width = '200px';
      });
      await sleep(900);
      const r = mutationAttrs(events).filter(
        (a) => a.attributes.rr_width !== undefined,
      );
      expect(r.length).toBeGreaterThan(0);
      expect(r[r.length - 1].attributes).toEqual({
        rr_width: '200px',
        rr_height: '50px',
      });
      await page.close();
    });

    it('reports the resizes of one frame in one mutation event', async () => {
      const { page, events } = await open(
        Array.from(
          { length: 40 },
          () =>
            '<img class="rr-block" style="display:block;width:10px;height:10px">',
        ).join(''),
        { blockClass: 'rr-block' },
      );
      await sleep(150);
      await page.evaluate(() => {
        document
          .querySelectorAll<HTMLElement>('img')
          .forEach((i) => (i.style.width = '30px'));
      });
      await sleep(300);
      const withSizes = incremental(events, IncrementalSource.Mutation).filter(
        (m) => m.attributes.some((a: any) => a.attributes.rr_width),
      );
      expect(withSizes).toHaveLength(1);
      expect(withSizes[0].attributes).toHaveLength(40);
      await page.close();
    });

    it('does not report the size of a blocked contenteditable or div', async () => {
      const { page, events } = await open(
        '<div id="c" class="rr-block" contenteditable style="width:100px">a</div><div class="rr-block" id="d" style="width:50px">x</div><iframe class="rr-block" id="f" style="width:50px;height:50px"></iframe>',
        { blockClass: 'rr-block' },
      );
      await sleep(100);
      await page.evaluate(() => {
        document.getElementById('c')!.innerHTML = 'a<br>b<br>c<br>d';
        document.getElementById('d')!.style.width = '90px';
        document.getElementById('f')!.style.height = '120px';
      });
      await sleep(300);
      expect(
        mutationAttrs(events).filter(
          (a) => a.attributes.rr_width !== undefined,
        ),
      ).toHaveLength(0);
      await page.close();
    });

    const counting = `
      window.__counts = { created: 0, disconnected: 0 };
      window.__zone_symbol__ResizeObserver = class extends ResizeObserver {
        constructor(cb) { super(cb); (window.top.__counts).created++; }
        disconnect() { (window.top.__counts).disconnected++; super.disconnect(); }
      };`;
    const live = (page: puppeteer.Page) =>
      page.evaluate(
        () =>
          (window as any).__counts.created -
          (window as any).__counts.disconnected,
      );

    it('keeps no ResizeObserver after stop, even for what the final flush serializes', async () => {
      const page = await browser.newPage();
      await page.goto('about:blank');
      await page.setContent('<!DOCTYPE html><html><body></body></html>');
      await page.evaluate(counting);
      await page.evaluate(code);
      await page.exposeFunction('emit', () => undefined);
      await page.evaluate(async () => {
        const w = window as any;
        const stop = w.rrweb.record({
          emit: (e: any) => w.emit(e),
          blockClass: 'rr-block',
        });
        await new Promise((r) => setTimeout(r, 50));
        const img = document.createElement('img');
        img.className = 'rr-block';
        document.body.appendChild(img);
        stop(); // the final flush serializes the img
        await new Promise((r) => setTimeout(r, 100));
      });
      expect(await live(page)).toBe(0);
      await page.close();
    });

    it('releases the observer of a removed iframe before stop', async () => {
      const page = await browser.newPage();
      await page.goto('about:blank');
      await page.setContent('<!DOCTYPE html><html><body></body></html>');
      await page.evaluate(counting);
      await page.evaluate(code);
      await page.exposeFunction('emit', () => undefined);
      await page.evaluate(async () => {
        const w = window as any;
        w.rrweb.record({ emit: (e: any) => w.emit(e), blockClass: 'rr-block' });
        const f = document.createElement('iframe');
        f.srcdoc = `<script>window.__zone_symbol__ResizeObserver = class extends ResizeObserver {
          constructor(cb) { super(cb); window.top.__counts.created++; }
          disconnect() { window.top.__counts.disconnected++; super.disconnect(); }
        }</script><img class="rr-block" style="width:10px;height:10px">`;
        document.body.appendChild(f);
        await new Promise((r) => setTimeout(r, 500));
        f.remove();
        await new Promise((r) => setTimeout(r, 100));
        // a blocked element serialized later (any window) is when released windows are swept
        const img = document.createElement('img');
        img.className = 'rr-block';
        img.style.cssText = 'width:10px;height:10px';
        document.body.appendChild(img);
        await new Promise((r) => setTimeout(r, 200));
      });
      // only the top window's observer is alive: the iframe's was disconnected when it went
      expect(await live(page)).toBe(1);
      await page.close();
    });
  });
});
