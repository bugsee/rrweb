/**
 * RP3: scripts in a recording must never run in the replay.
 *
 * Every vector reports to `parent.__pwned` when it runs. The replay frame is
 * same-origin with the host in these tests, so a vector that runs can reach it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { vi } from 'vitest';
import { EventType, IncrementalSource, NodeType } from '@rrweb/types';
import { launchPuppeteer, ISuite } from '../utils';

type A = Record<string, string>;
let nextId = 10;
const el = (
  tagName: string,
  attributes: A = {},
  childNodes: unknown[] = [],
  extra: Record<string, unknown> = {},
) => ({
  id: nextId++,
  type: NodeType.Element,
  tagName,
  attributes,
  childNodes,
  ...extra,
});
const text = (textContent: string) => ({
  id: nextId++,
  type: NodeType.Text,
  textContent,
});
const report = (name: string) => `parent.__pwned.push('${name}')`;
const js = (name: string) => `javascript:${report(name)}`;

/** Vectors present in the full snapshot. */
const snapshotVectors = () => [
  el('img', { id: 'v-onerror', src: 'x:bad', onerror: report('onerror') }),
  el('div', { id: 'v-onclick', onclick: report('onclick') }),
  el('div', { id: 'v-onmouseover', onmouseover: report('onmouseover') }),
  el('div', { id: 'v-ONCLICK', ONCLICK: report('ONCLICK') }),
  el('div', { id: 'v-onpointerdown', onpointerdown: report('onpointerdown') }),
  el('a', { id: 'v-a', href: js('a-href') }),
  el('a', { id: 'v-a-ws', href: ` \n\tJaVa\tScRiPt:${report('a-href-ws')}` }),
  el('iframe', { id: 'v-iframe-src', src: js('iframe-src') }),
  el('iframe', {
    id: 'v-srcdoc',
    srcdoc: `<script>${report('srcdoc')}</script><img src=x onerror="${report(
      'srcdoc-onerror',
    )}">`,
  }),
  el('iframe', {
    id: 'v-iframe-data',
    src: `data:text/html,<script>${report('iframe-data')}</script>`,
  }),
  el('iframe', {
    id: 'v-iframe-rss',
    src: `data:application/rss+xml,<x xmlns:h="http://www.w3.org/1999/xhtml"><h:script>${report(
      'rss-xml',
    )}</h:script></x>`,
  }),
  el('iframe', { id: 'v-iframe-png', src: 'data:image/png;base64,AAAA' }),
  el('a', { id: 'v-void', href: 'javascript:void(0)' }),
  el('object', { id: 'v-object', data: js('object-data') }),
  el('embed', { id: 'v-embed', src: js('embed-src') }),
  el('form', { id: 'v-form', action: js('form-action') }, [
    el('input', { type: 'submit', id: 'v-form-submit' }),
  ]),
  el('form', { id: 'v-form2' }, [
    el('button', {
      id: 'v-formaction',
      type: 'submit',
      formaction: js('formaction'),
    }),
  ]),
  el('script', { id: 'v-script' }, [text(report('script-inline'))]),
  el('script', {
    id: 'v-script-src',
    src: `data:text/javascript,${encodeURIComponent(report('script-src'))}`,
  }),
  el('svg', { id: 'v-svg', onload: report('svg-onload') }, [], {
    isSVG: true,
  }),
  el(
    'svg',
    { id: 'v-svg-set' },
    [
      el('a', { id: 'v-svg-a', 'xlink:href': js('svg-xlink-href') }, [], {
        isSVG: true,
      }),
      el(
        'set',
        {
          id: 'v-svg-set-el',
          attributeName: 'onmouseover',
          to: report('svg-set-onmouseover'),
          begin: '0s',
        },
        [],
        { isSVG: true },
      ),
    ],
    { isSVG: true },
  ),
  el(
    'svg',
    { id: 'v-svg-script' },
    [
      el('script', { id: 'v-svg-script-el' }, [text(report('svg-script'))], {
        isSVG: true,
      }),
    ],
    { isSVG: true },
  ),
  el('details', { id: 'v-details', open: '', ontoggle: report('ontoggle') }),
  el('input', { id: 'v-autofocus', autofocus: '', onfocus: report('onfocus') }),
  el('meta', {
    id: 'v-meta',
    'http-equiv': 'refresh',
    content: `0;url=${js('meta-refresh')}`,
  }),
];

/** Vectors that arrive in mutations. */
const mutationAdds = (parentId: number) =>
  [
    el('img', { id: 'm-onerror', src: 'x:bad', onerror: report('m-onerror') }),
    el('script', { id: 'm-script' }, [text(report('m-script'))]),
    el('iframe', { id: 'm-iframe', src: js('m-iframe-src') }),
    el('iframe', {
      id: 'm-srcdoc',
      srcdoc: `<script>${report('m-srcdoc')}</script>`,
    }),
    el('div', { id: 'm-onclick', onclick: report('m-onclick') }),
    el('a', { id: 'm-a', href: js('m-a-href') }),
  ].map((node) => ({ parentId, nextId: null, node }));

const build = () => {
  nextId = 10;
  const body = el('body', {}, [
    ...snapshotVectors(),
    el('div', { id: 'target' }),
    el('iframe', { id: 'm-attr-iframe' }),
    el('div', { id: 'm-attr-div' }),
    el('a', { id: 'm-attr-a', href: '#' }),
    el('form', { id: 'm-attr-form' }, [el('input', { type: 'submit' })]),
  ]);
  const ids = (id: string) => {
    const find = (n: any): any =>
      n.attributes?.id === id
        ? n
        : (n.childNodes || []).map(find).find(Boolean);
    return find(body).id as number;
  };
  const adds = mutationAdds(ids('target'));
  const now = 1_700_000_000_000;
  const t = (n: number) => now + n;
  return [
    {
      type: EventType.Meta,
      data: { href: 'http://localhost', width: 1000, height: 800 },
      timestamp: t(0),
    },
    {
      type: EventType.FullSnapshot,
      data: {
        node: {
          id: 1,
          type: NodeType.Document,
          childNodes: [el('html', {}, [el('head', {}), body])],
        },
        initialOffset: { top: 0, left: 0 },
      },
      timestamp: t(100),
    },
    {
      type: EventType.IncrementalSnapshot,
      data: {
        source: IncrementalSource.Mutation,
        texts: [],
        attributes: [
          {
            id: ids('m-attr-iframe'),
            attributes: { src: js('ma-iframe-src') },
          },
          {
            id: ids('m-attr-iframe'),
            attributes: { srcdoc: `<script>${report('ma-srcdoc')}</script>` },
          },
          {
            id: ids('m-attr-div'),
            attributes: { onclick: report('ma-onclick') },
          },
          { id: ids('m-attr-a'), attributes: { href: js('ma-a-href') } },
          {
            id: ids('m-attr-form'),
            attributes: { action: js('ma-form-action') },
          },
        ],
        removes: [],
        adds,
      },
      timestamp: t(200),
    },
    // a later mutation so a seek has something after the snapshot
    {
      type: EventType.IncrementalSnapshot,
      data: {
        source: IncrementalSource.Mutation,
        texts: [],
        attributes: [],
        removes: [],
        adds: [],
      },
      timestamp: t(300),
    },
  ];
};

describe('replay never runs scripts of a recording (RP3)', () => {
  vi.setConfig({ testTimeout: 100_000 });
  let code: ISuite['code'];
  let page: ISuite['page'];
  let browser: ISuite['browser'];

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
  beforeEach(async () => {
    page = await browser.newPage();
    await page.goto('about:blank');
    await page.evaluate(code);
  });
  afterEach(async () => {
    await page.close();
  });

  /** Plays the recording and pokes everything that a viewer or a browser could. */
  const run = async (config: Record<string, unknown>, start: number) => {
    const events = build();
    await page.evaluate(`
      window.__pwned = [];
      window.__events = ${JSON.stringify(events)};
    `);
    await page.evaluate(`
      (async () => {
        const { Replayer, ReplayerEvents } = rrweb;
        const replayer = new Replayer(window.__events, ${JSON.stringify(
          config,
        )});
        window.replayer = replayer;
        replayer.enableInteract();
        await new Promise((resolve) => {
          replayer.on(ReplayerEvents.Finish, resolve);
          replayer.play(${start});
        });
        const doc = replayer.iframe.contentDocument;
        // what a viewer or a browser would do to a page
        for (const e of doc.querySelectorAll('*')) {
          for (const type of ['mouseover', 'click', 'pointerdown', 'focus', 'toggle']) {
            e.dispatchEvent(new Event(type, { bubbles: true }));
          }
          e.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        }
        for (const f of doc.querySelectorAll('form')) {
          try { f.requestSubmit(); } catch (e) {}
        }
        for (const a of doc.querySelectorAll('a')) {
          try { a.click(); } catch (e) {}
        }
        await new Promise((r) => setTimeout(r, 500));
      })()
    `);
    // Whatever did not run must not be armed either: no element of the replay
    // holds an event handler, srcdoc, a javascript: URL, a scriptable data:
    // document as the source of a frame, or an animation of a handler or link.
    const armed = (await page.evaluate(`
      (() => {
        const found = [];
        const scan = (doc) => {
          for (const e of doc.querySelectorAll('*')) {
            for (const a of e.attributes) {
              const n = a.name.toLowerCase();
              if (n[0] === '_') continue; // set inert, under another name
              const v = a.value.replace(/[\\t\\n\\r]/g, '').replace(/^[\\0- ]+/, '');
              // deliberately broader than the rebuild's own rules. Left alone: a
              // meta refresh to javascript: (browsers ignore it) and a png frame.
              if (e.localName === 'meta' || /^data:image\\/png/i.test(v)) continue;
              if (
                n.startsWith('on') || n === 'srcdoc' ||
                v.toLowerCase().includes('javascript:') ||
                /^(iframe|frame|object|embed)$/i.test(e.localName) &&
                  /^data:/i.test(v) ||
                /^(on|href|xlink)/i.test(v) && n === 'attributename'
              ) found.push(e.localName + '[' + a.name + ']');
            }
            if (e.contentDocument) scan(e.contentDocument);
          }
        };
        scan(replayer.iframe.contentDocument);
        return found.sort();
      })()
    `)) as string[];
    return {
      armed,
      pwned: (await page.evaluate('window.__pwned')) as string[],
      sandbox: (await page.evaluate(
        'replayer.iframe.getAttribute("sandbox")',
      )) as string,
    };
  };

  const starts = [
    ['played from the start', 0],
    ['sought to the end (virtual DOM)', 400],
  ] as const;

  describe.each(starts)('%s', (_name, start) => {
    it('runs nothing with the default config, and keeps the sandbox', async () => {
      const { pwned, armed, sandbox } = await run({}, start);
      expect(pwned).toEqual([]);
      expect(armed).toEqual([]);
      expect(sandbox).toBe('allow-same-origin');
    });

    it('runs nothing with UNSAFE_replayCanvas (scripts allowed in the frame)', async () => {
      const { pwned, armed, sandbox } = await run(
        { UNSAFE_replayCanvas: true },
        start,
      );
      expect(sandbox).toBe('allow-same-origin allow-scripts');
      expect(pwned).toEqual([]);
      expect(armed).toEqual([]);
    });

    it('runs nothing with other loosened config', async () => {
      const { pwned, armed } = await run(
        {
          UNSAFE_replayCanvas: true,
          liveMode: false,
          useVirtualDom: false,
          triggerFocus: true,
          unpackFn: undefined,
        },
        start,
      );
      expect(pwned).toEqual([]);
      expect(armed).toEqual([]);
    });
  });

  describe('what stays', () => {
    const state = () =>
      page.evaluate(`
        (() => {
          const d = replayer.iframe.contentDocument;
          const v = d.getElementById('v-void');
          return {
            anyLink: v.matches(':any-link'),
            href: v.getAttribute('href'),
            original: v.getAttribute('_href'),
            underline: getComputedStyle(v).textDecorationLine,
            png: d.getElementById('v-iframe-png').getAttribute('src'),
          };
        })()
      `);

    it.each([[{}], [{ UNSAFE_replayCanvas: true }]])(
      'a javascript: link is still a link, to #, and a png frame keeps its source (%j)',
      async (config) => {
        const { pwned } = await run(config, 0);
        expect(pwned).toEqual([]);
        expect(await state()).toEqual({
          anyLink: true,
          href: '#',
          original: 'javascript:void(0)',
          underline: 'underline',
          png: 'data:image/png;base64,AAAA',
        });
      },
    );

    it('mutations replace and remove the inert twin', async () => {
      nextId = 10;
      const link = el('a', { id: 'l', href: 'https://a.example/' });
      const div = el('div', { id: 'd' });
      const k = el('div', { id: 'k', keep: '1', _keep: 'x' });
      const fr = el('iframe', { id: 'fr', src: 'data:image/png;base64,AAAA' });
      const t = 1_700_000_000_000;
      const attrs = (timestamp: number, id: number, attributes: unknown) => ({
        type: EventType.IncrementalSnapshot,
        data: {
          source: IncrementalSource.Mutation,
          texts: [],
          removes: [],
          adds: [],
          attributes: [{ id, attributes }],
        },
        timestamp,
      });
      const events = [
        {
          type: EventType.Meta,
          data: { href: 'http://localhost', width: 1000, height: 800 },
          timestamp: t,
        },
        {
          type: EventType.FullSnapshot,
          data: {
            node: {
              id: 1,
              type: NodeType.Document,
              childNodes: [
                el('html', {}, [
                  el('head', {}),
                  el('body', {}, [link, div, fr, k]),
                ]),
              ],
            },
            initialOffset: { top: 0, left: 0 },
          },
          timestamp: t + 10,
        },
        attrs(t + 100, link.id, { href: 'javascript:alert(1)' }),
        attrs(t + 200, div.id, { onclick: 'alert(1)' }),
        attrs(t + 300, link.id, { href: null }),
        attrs(t + 400, div.id, { onclick: null }),
        attrs(t + 500, fr.id, { src: 'javascript:alert(1)' }),
        attrs(t + 600, k.id, { keep: null }),
        attrs(t + 700, fr.id, { src: 'data:image/png;base64,BBBB' }),
      ];
      await page.evaluate(`
        window.__events = ${JSON.stringify(events)};
        window.replayer = new rrweb.Replayer(window.__events);
        window.snap = (ms) => {
          replayer.pause(ms);
          const d = replayer.iframe.contentDocument;
          const names = (id) =>
            [...d.getElementById(id).attributes].map((a) => a.name + '=' + a.value).sort();
          return { l: names('l'), d: names('d'), fr: names('fr'), k: names('k') };
        };
      `);
      const at = (ms: number) => page.evaluate(`window.snap(${ms})`);
      expect(await at(50)).toMatchObject({
        l: ['href=https://a.example/', 'id=l'],
      });
      expect(await at(150)).toMatchObject({
        l: ['_href=javascript:alert(1)', 'href=#', 'id=l'],
      });
      expect(await at(250)).toMatchObject({
        d: ['_onclick=alert(1)', 'id=d'],
      });
      expect(await at(350)).toMatchObject({ l: ['id=l'] });
      expect(await at(450)).toMatchObject({ d: ['id=d'] });
      expect(await at(550)).toMatchObject({
        fr: ['_src=javascript:alert(1)', 'id=fr'],
      });
      // a recorded `_keep` is not an inert copy and stays
      expect(await at(650)).toMatchObject({ k: ['_keep=x', 'id=k'] });
      // safe again: the inert copy goes
      expect(await at(750)).toMatchObject({
        fr: ['id=fr', 'src=data:image/png;base64,BBBB'],
      });
    });

    it('input without a key press does not edit a field of a recorded iframe', async () => {
      nextId = 10;
      const frame = el('iframe', { id: 'f' });
      const input = el('input', { id: 'inner' });
      const t = 1_700_000_000_000;
      const events = [
        {
          type: EventType.Meta,
          data: { href: 'http://localhost', width: 1000, height: 800 },
          timestamp: t,
        },
        {
          type: EventType.FullSnapshot,
          data: {
            node: {
              id: 1,
              type: NodeType.Document,
              childNodes: [
                el('html', {}, [el('head', {}), el('body', {}, [frame])]),
              ],
            },
            initialOffset: { top: 0, left: 0 },
          },
          timestamp: t + 10,
        },
        {
          type: EventType.IncrementalSnapshot,
          data: {
            source: IncrementalSource.Mutation,
            texts: [],
            attributes: [],
            removes: [],
            adds: [
              {
                parentId: frame.id,
                nextId: null,
                node: {
                  id: nextId++,
                  type: NodeType.Document,
                  childNodes: [
                    el('html', {}, [el('head', {}), el('body', {}, [input])]),
                  ],
                },
              },
            ],
          },
          timestamp: t + 100,
        },
      ];
      const session = await page.target().createCDPSession();
      await session.send('Emulation.setFocusEmulationEnabled', {
        enabled: true,
      });
      await page.evaluate(`
        window.__events = ${JSON.stringify(events)};
        window.replayer = new rrweb.Replayer(window.__events);
        window.replayer.play(0);
      `);
      await page.waitForFunction(
        `replayer.iframe.contentDocument.getElementById('f')?.contentDocument?.getElementById('inner')`,
      );
      const value = await page.evaluate(`
        (async () => {
          await new Promise((r) => setTimeout(r, 300));
          const inner = replayer.iframe.contentDocument.getElementById('f').contentDocument.getElementById('inner');
          inner.focus();
          window.__inner = inner;
          return replayer.mirror.getId(inner);
        })()
      `);
      expect(value).toBeGreaterThan(0);
      await page.keyboard.sendCharacter('é');
      await page.keyboard.press('a');
      expect(await page.evaluate('__inner.value')).toBe('');
    });
  });
});
