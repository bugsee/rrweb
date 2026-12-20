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

// Real Chromium, Bugsee P11 (the jsdom suite is sliced-snapshot.test.ts): what jsdom cannot show. Its style sheets have
// no owner node (so no stylesheet edit is ever recorded there), and it attaches no same-origin iframe documents.
// The page's `scheduler.yield` is replaced by one the test resolves, so each `slice()` runs exactly one slice.

interface IWindow extends Window {
  rrweb: {
    record: ((
      options: recordOptions<eventWithTime>,
    ) => listenerHandler | undefined) & {
      takeFullSnapshot: (isCheckout?: boolean) => void;
    };
  };
  emit: (e: eventWithTime) => undefined;
  __slices: Array<() => void>;
  __stop?: () => void;
}

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => `<p>row ${i} <b>${i}</b></p>`).join('');

describe('sliced full snapshot (real browser)', function () {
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

  async function open(body: string, options: Record<string, unknown> = {}) {
    const page = await browser.newPage();
    await page.goto('about:blank');
    await page.setContent(`<!DOCTYPE html><html><body>${body}</body></html>`);
    await page.evaluate(code);
    const events: eventWithTime[] = [];
    await page.exposeFunction('emit', (e: eventWithTime) => {
      events.push(e);
    });
    await page.evaluate((opts) => {
      const w = window as unknown as IWindow;
      w.__slices = [];
      Object.defineProperty(window, 'scheduler', {
        configurable: true,
        value: {
          yield: () => new Promise<void>((resolve) => w.__slices.push(resolve)),
        },
      });
      w.__stop = w.rrweb.record({
        emit: (e) => w.emit(e),
        sliceSnapshot: { budgetMs: 0, maxDurationMs: 600_000 },
        ...opts,
      });
    }, options);
    const slice = () =>
      page.evaluate(async () => {
        (window as unknown as IWindow).__slices.shift()?.();
        await new Promise((r) => setTimeout(r, 0));
        return (window as unknown as IWindow).__slices.length;
      });
    const settle = () => new Promise((r) => setTimeout(r, 100)); // exposed emits arrive
    // run slices until none is pending (the pass is done)
    const finish = async () => {
      for (let i = 0; i < 5000 && (await slice()) > 0; i++);
      await settle();
    };
    return { page, events, slice, finish, settle };
  }

  const isRuleEdit = (e: eventWithTime) =>
    e.type === EventType.IncrementalSnapshot &&
    e.data.source === IncrementalSource.StyleSheetRule;

  it('does not replay a stylesheet edit the snapshot already holds, and keeps one it does not', async () => {
    const { page, events, finish, settle } = await open(
      `<style id="first">.a { color: red; }</style>${rows(
        400,
      )}<style id="last">.c { color: red; }</style>`,
    );
    await finish(); // the first snapshot: both style elements have ids now
    const from = events.length;
    await page.evaluate(() => {
      (window as unknown as IWindow).rrweb.record.takeFullSnapshot(true);
      // the first slice serialized `first`, not `last`
      (document.getElementById('first') as HTMLStyleElement).sheet!.insertRule(
        '.kept { color: blue; }',
        1,
      );
      (document.getElementById('last') as HTMLStyleElement).sheet!.insertRule(
        '.captured { color: blue; }',
        1,
      );
    });
    await finish();
    await settle();
    const later = events.slice(from);
    const full = later.filter((e) => e.type === EventType.FullSnapshot);
    expect(full).toHaveLength(1);
    expect(JSON.stringify(full)).toContain('.captured');
    expect(JSON.stringify(full)).not.toContain('.kept');
    const edits = JSON.stringify(later.filter(isRuleEdit));
    expect(edits).toContain('.kept'); // made after its sheet was serialized: replayed
    expect(edits).not.toContain('.captured'); // already in the snapshot: not replayed again
    await page.close();
  });

  // The iframe's secret is written by its own script, so it is in its document but in no attribute of the page.
  async function withIframe(
    block: boolean,
    blockInside = false,
    navigate = false,
  ) {
    const { page, events, finish, settle } = await open(
      `<iframe id="fr" srcdoc="<p id='t'>IFRAME-OLD</p><section id='inner'></section><script>document.getElementById('inner').innerHTML = '<p>IFRAME-' + 'SECRET</p>'</script>"></iframe>${rows(
        400,
      )}`,
      { blockSelector: '.blk' },
    );
    // the iframe's document is attached while the pass holds events
    await page.waitForFunction(
      () =>
        (document.getElementById('fr') as HTMLIFrameElement).contentDocument
          ?.readyState === 'complete',
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(
      events.filter((e) => e.type === EventType.FullSnapshot),
    ).toHaveLength(0);
    await page.evaluate(
      (b, inside) => {
        const fr = document.getElementById('fr') as HTMLIFrameElement;
        fr.contentDocument!.getElementById('t')!.firstChild!.textContent =
          'IFRAME-NEW';
        if (b) fr.classList.add('blk');
        if (inside)
          fr.contentDocument!.getElementById('inner')!.classList.add('blk');
      },
      block,
      blockInside,
    );
    if (navigate)
      // the iframe navigates before the held attach is released: it serialized a document that is gone
      await page.evaluate(async () => {
        const fr = document.getElementById('fr') as HTMLIFrameElement;
        const loaded = new Promise((r) =>
          fr.addEventListener('load', r, { once: true }),
        );
        fr.srcdoc = '<p>NAVIGATED</p>';
        await loaded;
      });
    await settle();
    await finish();
    return { page, events };
  }

  it('drops a held iframe attach when the iframe is blocked before the snapshot is emitted', async () => {
    const { page, events } = await withIframe(true);
    const text = JSON.stringify(events);
    expect(text).not.toContain('IFRAME-SECRET');
    expect(text).not.toContain('IFRAME-NEW');
    await page.close();
  });

  it('delivers a held iframe attach before the changes its document had since', async () => {
    const { page, events } = await withIframe(false);
    const attach = events.findIndex(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Mutation &&
        !!(e.data as { isAttachIframe?: boolean }).isAttachIframe,
    );
    const change = events.findIndex(
      (e, i) =>
        i !== attach &&
        e.type === EventType.IncrementalSnapshot &&
        JSON.stringify(e).includes('IFRAME-NEW'),
    );
    expect(attach).toBeGreaterThan(-1);
    expect(change).toBeGreaterThan(attach);
    await page.close();
  });

  it('re-checks a held iframe attach against its document as it is at emission', async () => {
    const { page, events } = await withIframe(false, true);
    const text = JSON.stringify(events);
    expect(text).toContain('IFRAME-NEW'); // the iframe is still recorded
    expect(text).not.toContain('IFRAME-SECRET'); // what was blocked inside it after its attach is not
    await page.close();
  });

  it('applies the input rule of now to a clear value an iframe attach captured (P25)', async () => {
    const { page, events, finish, settle } = await open(
      `<iframe id="fr" srcdoc="<input id='i' class='open' type='text'><script>document.getElementById('i').value = 'IFRAME-' + 'SECRET'</script>"></iframe>${rows(
        400,
      )}`,
      { maskInputOptions: { text: true }, unmaskInputSelector: '.open' },
    );
    // the iframe's document is attached (its input captured in the clear) while the pass holds events
    await page.waitForFunction(
      () =>
        (document.getElementById('fr') as HTMLIFrameElement).contentDocument
          ?.readyState === 'complete',
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(
      events.filter((e) => e.type === EventType.FullSnapshot),
    ).toHaveLength(0);
    await page.evaluate(() => {
      const input = (
        document.getElementById('fr') as HTMLIFrameElement
      ).contentDocument!.getElementById('i') as HTMLInputElement;
      input.classList.remove('open');
      input.value = '*'; // the default mask maps `*` to `*`
    });
    await settle();
    await finish();
    expect(JSON.stringify(events)).not.toContain('IFRAME-SECRET');
    await page.close();
  });

  it('emits the fixed token for a select an iframe attach captured in the clear (P27)', async () => {
    const { page, events, finish, settle } = await open(
      `<iframe id="fr" srcdoc="<select id='s' class='open'><option value='public' selected>public</option><option value='no'>no</option></select>"></iframe>${rows(
        400,
      )}`,
      { maskInputOptions: { select: true }, unmaskInputSelector: '.open' },
    );
    await page.waitForFunction(
      () =>
        (document.getElementById('fr') as HTMLIFrameElement).contentDocument
          ?.readyState === 'complete',
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(
      events.filter((e) => e.type === EventType.FullSnapshot),
    ).toHaveLength(0);
    await page.evaluate(() => {
      const sel = (
        document.getElementById('fr') as HTMLIFrameElement
      ).contentDocument!.getElementById('s') as HTMLSelectElement;
      sel.classList.remove('open');
      sel.value = 'no';
    });
    await settle();
    await finish();
    const text = JSON.stringify(events);
    expect(text).not.toContain('srcdoc'); // P27
    // the choice's length is not in the select's value: `**` is "no" among public/no
    expect(text).not.toMatch(/"value":"\*\*"/);
    expect(text).toContain('"value":"***"');
    await page.close();
  });

  it('keeps an edit to a stylesheet that is not inlined', async () => {
    const { page, events, finish, settle } = await open(rows(400), {
      inlineStylesheet: false,
    });
    await page.evaluate(async () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.id = 'ext';
      link.href = URL.createObjectURL(
        new Blob(['.ext { color: red; }'], { type: 'text/css' }),
      );
      const loaded = new Promise((r) => (link.onload = r));
      document.body.appendChild(link);
      await loaded;
    });
    await finish(); // the first snapshot; the link was added by a mutation and has an id
    await settle();
    const from = events.length;
    await page.evaluate(() => {
      (window as unknown as IWindow).rrweb.record.takeFullSnapshot(true);
      (document.getElementById('ext') as HTMLLinkElement).sheet!.insertRule(
        '.ext-edit { color: blue; }',
        1,
      );
    });
    await finish();
    await settle();
    const later = events.slice(from);
    expect(
      JSON.stringify(later.filter((e) => e.type === EventType.FullSnapshot)),
    ).not.toContain('.ext-edit');
    expect(JSON.stringify(later.filter(isRuleEdit))).toContain('.ext-edit');
    await page.close();
  });

  it('drops a held iframe attach whose iframe navigated before release, and keeps recording the new document', async () => {
    const { page, events } = await withIframe(false, true, true);
    expect(JSON.stringify(events)).not.toContain('IFRAME-SECRET');
    expect(JSON.stringify(events)).toContain('NAVIGATED');
    // the stale attach is dropped without detaching the iframe: its new document is still observed
    await page.evaluate(() => {
      const fr = document.getElementById('fr') as HTMLIFrameElement;
      fr.contentDocument!.body.insertAdjacentHTML(
        'beforeend',
        '<p>AFTER-NAVIGATION</p>',
      );
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(JSON.stringify(events)).toContain('AFTER-NAVIGATION');
    await page.close();
  });

  // A stylesheet that loads while the pass runs: its link's attributes (`_cssText`) come in a mutation the pass holds.
  async function withSlowStylesheet(blockLink: boolean) {
    const page = await browser.newPage();
    let respond: (() => Promise<void>) | undefined;
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      if (url === 'http://css.test/')
        void req.respond({
          status: 200,
          contentType: 'text/html',
          body: `<!DOCTYPE html><html><head><link id="l" rel="stylesheet" href="http://css.test/a.css"></head><body>${rows(
            400,
          )}</body></html>`,
        });
      else if (url === 'http://css.test/a.css')
        respond = () =>
          req.respond({
            status: 200,
            contentType: 'text/css',
            body: '.loaded-rule { color: red; }',
          });
      else void req.continue();
    });
    await page.goto('http://css.test/', { waitUntil: 'domcontentloaded' });
    await page.evaluate(code);
    const events: eventWithTime[] = [];
    await page.exposeFunction('emit', (e: eventWithTime) => {
      events.push(e);
    });
    await page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__slices = [];
      Object.defineProperty(window, 'scheduler', {
        configurable: true,
        value: {
          yield: () => new Promise<void>((resolve) => w.__slices.push(resolve)),
        },
      });
      w.__stop = w.rrweb.record({
        emit: (e) => w.emit(e),
        sliceSnapshot: { budgetMs: 0, maxDurationMs: 600_000 },
        blockSelector: '.blk',
      });
    });
    const slice = () =>
      page.evaluate(async () => {
        (window as unknown as IWindow).__slices.shift()?.();
        await new Promise((r) => setTimeout(r, 0));
        return (window as unknown as IWindow).__slices.length;
      });
    await slice(); // the link is serialized (not loaded yet)
    for (let i = 0; i < 50 && !respond; i++)
      await new Promise((r) => setTimeout(r, 20));
    await respond!();
    await page.waitForFunction(
      () => !!(document.getElementById('l') as HTMLLinkElement).sheet,
    );
    await new Promise((r) => setTimeout(r, 100)); // its load mutation is held
    expect(
      events.filter((e) => e.type === EventType.FullSnapshot),
    ).toHaveLength(0);
    if (blockLink)
      await page.evaluate(() =>
        document.getElementById('l')!.classList.add('blk'),
      );
    for (let i = 0; i < 5000 && (await slice()) > 0; i++);
    await new Promise((r) => setTimeout(r, 200));
    return { page, events };
  }

  it('re-checks the target of a held stylesheet-load mutation', async () => {
    const kept = await withSlowStylesheet(false);
    expect(JSON.stringify(kept.events)).toContain('loaded-rule'); // still allowed: delivered
    await kept.page.close();
    const blocked = await withSlowStylesheet(true);
    expect(JSON.stringify(blocked.events)).not.toContain('loaded-rule');
    await blocked.page.close();
  });
});
