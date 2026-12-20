/**
 * @vitest-environment jsdom
 */
import * as fs from 'fs';
import * as path from 'path';
import { beforeEach, describe, expect as _expect, it, vi } from 'vitest';
import rebuild, {
  adaptCssForReplay,
  buildNodeWithSN,
  createCache,
  createSandboxedIframe,
  rebuildIntoSandboxedIframe,
} from '../src/rebuild';
import { NodeType } from '@rrweb/types';
import { createMirror, Mirror, normalizeCssString } from '../src/utils';

const expect = _expect as unknown as {
  <T = unknown>(actual: T): {
    toMatchCss(expected: string): void;
  } & ReturnType<typeof _expect>;
} & typeof _expect;

expect.extend({
  toMatchCss: function (received: string, expected: string) {
    const pass = normalizeCssString(received) === normalizeCssString(expected);
    const message: () => string = () =>
      pass
        ? ''
        : `Received (${received}) is not the same as expected (${expected})`;
    return {
      message,
      pass,
    };
  },
});

function getDuration(hrtime: [number, number]) {
  const [seconds, nanoseconds] = hrtime;
  return seconds * 1000 + nanoseconds / 1000000;
}

describe('rebuild', function () {
  let cache: ReturnType<typeof createCache>;
  let mirror: Mirror;

  beforeEach(() => {
    mirror = createMirror();
    cache = createCache();
  });

  const simpleSnapshot = {
    id: 1,
    type: NodeType.Document,
    childNodes: [
      {
        id: 2,
        type: NodeType.Element,
        tagName: 'html',
        attributes: {},
        childNodes: [
          {
            id: 3,
            type: NodeType.Element,
            tagName: 'body',
            attributes: {},
            childNodes: [],
          },
        ],
      },
    ],
  } as const;

  function setIframeSandbox(iframe: HTMLIFrameElement, sandbox: string): void {
    const tokens = sandbox.trim().split(/\s+/).filter(Boolean);
    iframe.setAttribute('sandbox', sandbox);
    Object.defineProperty(iframe, 'sandbox', {
      configurable: true,
      value: {
        length: tokens.length,
        contains: (token: string) => tokens.includes(token),
        item: (index: number) => tokens[index] ?? null,
        toString: () => sandbox,
        [Symbol.iterator]: () => tokens[Symbol.iterator](),
      },
    });
  }

  function mockCreatedIframeSandboxDomApi(
    onIframe?: (iframe: HTMLIFrameElement) => void,
  ): () => void {
    const createElement = document.createElement.bind(document);
    const getTokens = (iframe: HTMLIFrameElement) =>
      (iframe.getAttribute('sandbox') || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    const spy = vi.spyOn(document, 'createElement').mockImplementation(((
      tagName: string,
      options?: ElementCreationOptions,
    ) => {
      const element = createElement(tagName, options);
      if (tagName.toLowerCase() === 'iframe') {
        const iframe = element as HTMLIFrameElement;
        Object.defineProperty(iframe, 'sandbox', {
          configurable: true,
          value: {
            get length() {
              return getTokens(iframe).length;
            },
            contains: (token: string) => getTokens(iframe).includes(token),
            item: (index: number) => getTokens(iframe)[index] ?? null,
            toString: () => iframe.getAttribute('sandbox') || '',
            [Symbol.iterator]: () => getTokens(iframe)[Symbol.iterator](),
          },
        });
        onIframe?.(iframe);
      }
      return element;
    }) as typeof document.createElement);

    return () => spy.mockRestore();
  }

  describe('browser rebuild target guard', () => {
    it('throws when rebuilding into the top-level browser document', () => {
      expect(() =>
        rebuild(simpleSnapshot, {
          doc: document,
          cache,
          mirror,
        }),
      ).toThrow(
        'rrweb-snapshot.rebuild() cannot rebuild into an unprotected browser document',
      );
    });

    it('throws for caller-supplied iframe documents even with exactly allow-same-origin sandbox', () => {
      const iframe = document.createElement('iframe');
      setIframeSandbox(iframe, 'allow-same-origin');
      document.body.appendChild(iframe);

      expect(() =>
        rebuild(simpleSnapshot, {
          doc: iframe.contentDocument!,
          cache,
          mirror,
        }),
      ).toThrow(
        'rrweb-snapshot.rebuild() cannot rebuild into an unprotected browser document',
      );

      iframe.remove();
    });

    it('allows rebuilding into an iframe document created by createSandboxedIframe', () => {
      const root = document.createElement('div');
      document.body.appendChild(root);
      const restoreCreateElement = mockCreatedIframeSandboxDomApi();

      try {
        const iframe = createSandboxedIframe({
          root,
        });

        const node = rebuild(simpleSnapshot, {
          doc: iframe.contentDocument!,
          cache,
          mirror,
        });

        expect(root.contains(iframe)).toBe(true);
        expect(iframe.getAttribute('sandbox')).toBe('allow-same-origin');
        expect(node).toBe(iframe.contentDocument);
      } finally {
        restoreCreateElement();
        root.remove();
      }
    });

    it('throws for sandbox policies other than exactly allow-same-origin', () => {
      for (const sandbox of [
        '',
        'allow-scripts',
        'allow-same-origin allow-scripts',
        'allow-same-origin allow-forms',
      ]) {
        const root = document.createElement('div');
        document.body.appendChild(root);
        const restoreCreateElement = mockCreatedIframeSandboxDomApi();

        try {
          const iframe = createSandboxedIframe({
            root,
          });
          setIframeSandbox(iframe, sandbox);

          expect(() =>
            rebuild(simpleSnapshot, {
              doc: iframe.contentDocument!,
              cache: createCache(),
              mirror: createMirror(),
            }),
          ).toThrow(
            'rrweb-snapshot.rebuild() cannot rebuild into an unprotected browser document',
          );
        } finally {
          restoreCreateElement();
          root.remove();
        }
      }
    });

    it('throws when only a raw sandbox attribute is present without the sandbox DOM API', () => {
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-same-origin');

      const iframePrototype = Object.getPrototypeOf(iframe);
      const sandboxDescriptor = Object.getOwnPropertyDescriptor(
        iframePrototype,
        'sandbox',
      );
      if (sandboxDescriptor) {
        delete iframePrototype.sandbox;
      }

      try {
        expect('sandbox' in iframe).toBe(false);
        document.body.appendChild(iframe);

        expect(() =>
          rebuild(simpleSnapshot, {
            doc: iframe.contentDocument!,
            cache: createCache(),
            mirror: createMirror(),
          }),
        ).toThrow(
          'rrweb-snapshot.rebuild() cannot rebuild into an unprotected browser document',
        );
      } finally {
        iframe.remove();
        if (sandboxDescriptor) {
          Object.defineProperty(iframePrototype, 'sandbox', sandboxDescriptor);
        }
      }
    });

    it('allows an unprotected rebuild when the caller explicitly opts out', () => {
      const node = rebuild(simpleSnapshot, {
        doc: document,
        cache,
        mirror,
        UNSAFE_allowUnprotectedRebuild: true,
      });

      expect(node).toBe(document);
    });

    it('allows rebuilding into a document without a defaultView', () => {
      const detachedDocument = document.implementation.createDocument(
        null,
        '',
        null,
      );

      expect(detachedDocument.defaultView).toBeNull();

      const node = rebuild(
        {
          id: 4,
          type: NodeType.Element,
          tagName: 'div',
          attributes: {},
          childNodes: [],
        },
        {
          doc: detachedDocument,
          cache,
          mirror,
        },
      );

      expect(node).toBeInstanceOf(Element);
      expect(node?.ownerDocument).toBe(detachedDocument);
    });

    it('rebuildIntoSandboxedIframe creates a fresh sandboxed iframe in the required root', () => {
      const root = document.createElement('div');
      document.body.appendChild(root);
      const restoreCreateElement = mockCreatedIframeSandboxDomApi();

      try {
        const { iframe, node } = rebuildIntoSandboxedIframe(simpleSnapshot, {
          root,
          cache,
          mirror,
        });

        expect(root.contains(iframe)).toBe(true);
        expect(iframe.getAttribute('sandbox')).toBe('allow-same-origin');
        expect(node).toBe(iframe.contentDocument);
        expect(iframe.contentDocument!.querySelector('body')).not.toBeNull();
      } finally {
        restoreCreateElement();
        root.remove();
      }
    });

    it('rebuildIntoSandboxedIframe does not allow callers to override sandbox', () => {
      const root = document.createElement('div');
      document.body.appendChild(root);
      const restoreCreateElement = mockCreatedIframeSandboxDomApi();

      try {
        const { iframe } = rebuildIntoSandboxedIframe(simpleSnapshot, {
          root,
          cache,
          mirror,
          iframeAttributes: {
            sandbox: 'allow-same-origin allow-scripts',
            title: 'Replay',
          } as Record<string, string>,
        });

        expect(iframe.getAttribute('sandbox')).toBe('allow-same-origin');
        expect(iframe.getAttribute('title')).toBe('Replay');
      } finally {
        restoreCreateElement();
        root.remove();
      }
    });

    it('rebuildIntoSandboxedIframe removes the iframe when rebuild throws', () => {
      const root = document.createElement('div');
      document.body.appendChild(root);
      let createdIframe: HTMLIFrameElement | undefined;
      const restoreCreateElement = mockCreatedIframeSandboxDomApi((iframe) => {
        document.body.appendChild(iframe);
        createdIframe = iframe;
      });

      try {
        expect(() =>
          rebuildIntoSandboxedIframe(
            // a Document without childNodes: the build itself throws
            { ...simpleSnapshot, childNodes: undefined } as never,
            { root, cache, mirror },
          ),
        ).toThrow();

        expect(createdIframe).toBeDefined();
        expect(root.contains(createdIframe!)).toBe(false);
      } finally {
        restoreCreateElement();
        root.remove();
      }
    });

    it('createSandboxedIframe rejects a detached root without appending an iframe', () => {
      const root = document.createElement('div');

      expect(() =>
        createSandboxedIframe({
          root,
        }),
      ).toThrow('root to be connected to a document');

      expect(root.querySelector('iframe')).toBeNull();
    });

    it('rebuildIntoSandboxedIframe rejects a detached root without appending an iframe', () => {
      const root = document.createElement('div');

      expect(() =>
        rebuildIntoSandboxedIframe(simpleSnapshot, {
          root,
          cache,
          mirror,
        }),
      ).toThrow('root to be connected to a document');

      expect(root.querySelector('iframe')).toBeNull();
    });
  });

  describe('replay stability (RP1)', () => {
    it('rebuilds CDATA as a Text node: createCDATASection throws in HTML documents', () => {
      const root = document.createElement('div');
      document.body.appendChild(root);
      const restore = mockCreatedIframeSandboxDomApi();
      try {
        const iframe = createSandboxedIframe({ root });
        const snapshot = {
          id: 1,
          type: NodeType.Document,
          childNodes: [
            {
              id: 2,
              type: NodeType.Element,
              tagName: 'html',
              attributes: {},
              childNodes: [
                {
                  id: 3,
                  type: NodeType.Element,
                  tagName: 'body',
                  attributes: {},
                  childNodes: [
                    { id: 4, type: NodeType.CDATA, textContent: 'a < b' },
                  ],
                },
              ],
            },
          ],
        };
        rebuild(snapshot as never, {
          doc: iframe.contentDocument!,
          cache,
          mirror,
        });
        const built = mirror.getNode(4)!;
        expect(built.nodeType).toBe(3);
        expect(built.textContent).toBe('a < b');
      } finally {
        restore();
        root.remove();
      }
    });

    it('still accepts a sandboxed iframe whose document was replaced', () => {
      const root = document.createElement('div');
      document.body.appendChild(root);
      const restore = mockCreatedIframeSandboxDomApi();
      try {
        const iframe = createSandboxedIframe({ root });
        // the browser swaps the document (Firefox ESR after insertion, any
        // browser after a re-attach); the frame element stays the same
        const replaced = document.implementation.createHTMLDocument('');
        Object.defineProperty(replaced, 'defaultView', {
          value: { frameElement: iframe },
        });
        expect(() =>
          rebuild(simpleSnapshot, { doc: replaced, cache, mirror }),
        ).not.toThrow(/unprotected/);
      } finally {
        restore();
        root.remove();
      }
    });

    it('does not accept a document whose frame element was not created by createSandboxedIframe', () => {
      const iframe = document.createElement('iframe');
      setIframeSandbox(iframe, 'allow-same-origin');
      const fake = document.implementation.createHTMLDocument('');
      Object.defineProperty(fake, 'defaultView', {
        value: { frameElement: iframe },
      });
      expect(() =>
        rebuild(simpleSnapshot, { doc: fake, cache, mirror }),
      ).toThrow(/unprotected/);
    });

    it('survives an invalid custom element name', () => {
      const node = buildNodeWithSN(
        {
          id: 20,
          type: NodeType.Element,
          tagName: 'webview',
          isCustom: true,
          attributes: {},
          childNodes: [],
        },
        { doc: document, mirror, hackCss: true, cache },
      );
      expect(node).not.toBeNull();
      expect(node!.nodeName.toLowerCase()).toBe('webview');
    });

    it('survives a tag name that createElement refuses', () => {
      const node = buildNodeWithSN(
        {
          id: 21,
          type: NodeType.Element,
          tagName: 'a<b',
          attributes: {},
          childNodes: [],
        },
        { doc: document, mirror, hackCss: true, cache },
      );
      expect(node).not.toBeNull();
    });

    it('one child that cannot be built costs only its own subtree', () => {
      const snapshot = {
        id: 30,
        type: NodeType.Element,
        tagName: 'div',
        attributes: {},
        childNodes: [
          {
            id: 31,
            type: NodeType.Element,
            tagName: 'p',
            attributes: {},
            childNodes: [],
          },
          { id: 32, type: NodeType.Element, tagName: 'span', attributes: {} },
          {
            id: 33,
            type: NodeType.Element,
            tagName: 'b',
            attributes: {},
            childNodes: [],
          },
        ],
      };
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const node = buildNodeWithSN(snapshot as never, {
        doc: document,
        mirror,
        hackCss: true,
        cache,
      }) as HTMLElement;
      expect(Array.from(node.children).map((c) => c.tagName)).toEqual([
        'P',
        'B',
      ]);
    });

    it('clears leftover children when document.open() did not', () => {
      const doc = document.implementation.createHTMLDocument('');
      expect(doc.childNodes.length).toBeGreaterThan(0);
      vi.spyOn(doc, 'open').mockImplementation(() => doc);
      vi.spyOn(doc, 'close').mockImplementation(() => undefined);
      expect(() =>
        buildNodeWithSN(simpleSnapshot as never, {
          doc,
          mirror,
          hackCss: true,
          cache,
        }),
      ).not.toThrow();
      expect(doc.childNodes.length).toBe(1);
      expect(doc.documentElement.childNodes.length).toBe(1);
    });
  });

  describe('rr_dataURL', function () {
    it('should rebuild dataURL', function () {
      const dataURI =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const node = buildNodeWithSN(
        {
          id: 1,
          tagName: 'img',
          type: NodeType.Element,
          attributes: {
            rr_dataURL: dataURI,
            src: 'http://example.com/image.png',
          },
          childNodes: [],
        },
        {
          doc: document,
          mirror,
          hackCss: false,
          cache,
        },
      ) as HTMLImageElement;
      expect(node?.src).toBe(dataURI);
    });
  });

  describe('rr_width/rr_height', function () {
    it('rebuild blocked element with correct dimensions', function () {
      const node = buildNodeWithSN(
        {
          id: 1,
          tagName: 'svg',
          type: NodeType.Element,
          isSVG: true,
          attributes: {
            rr_width: '50px',
            rr_height: '50px',
          },
          childNodes: [],
        },
        {
          doc: document,
          mirror,
          hackCss: false,
          cache,
        },
      ) as HTMLDivElement;
      expect(node.style.width).toBe('50px');
      expect(node.style.height).toBe('50px');
    });
  });

  describe('shadowDom', function () {
    it('rebuild shadowRoot without siblings', function () {
      const node = buildNodeWithSN(
        {
          id: 1,
          tagName: 'div',
          type: NodeType.Element,
          attributes: {},
          childNodes: [
            {
              id: 2,
              tagName: 'div',
              type: NodeType.Element,
              attributes: {},
              childNodes: [],
              isShadow: true,
            },
          ],
          isShadowHost: true,
        },
        {
          doc: document,
          mirror,
          hackCss: false,
          cache,
        },
      ) as HTMLDivElement;
      expect(node.shadowRoot?.childNodes.length).toBe(1);
    });
  });

  describe('add hover class to hover selector related rules', function () {
    it('will do nothing to css text without :hover', () => {
      const cssText = 'body { color: white }';
      expect(adaptCssForReplay(cssText, cache)).toMatchCss(cssText);
    });

    it('can add hover class to css text', () => {
      const cssText = '.a:hover { color: white }';
      expect(adaptCssForReplay(cssText, cache)).toMatchCss(
        '.a:hover, .a.\\:hover { color: white }',
      );
    });

    it('can correctly add hover when in middle of selector', () => {
      const cssText = 'ul li a:hover img { color: white }';
      expect(adaptCssForReplay(cssText, cache)).toMatchCss(
        'ul li a:hover img, ul li a.\\:hover img { color: white }',
      );
    });

    it('can correctly add hover on multiline selector', () => {
      const cssText = `ul li.specified a:hover img,
ul li.multiline
b:hover
img,
ul li.specified c:hover img {
  color: white
}`;
      expect(adaptCssForReplay(cssText, cache)).toMatchCss(
        `ul li.specified a:hover img,
ul li.multiline
b:hover
img,
ul li.specified c:hover img,
ul li.specified a.\\:hover img,
ul li.multiline b.\\:hover img,
ul li.specified c.\\:hover img {
  color: white
}`,
      );
    });

    it('can add hover class within media query', () => {
      const cssText = '@media screen { .m:hover { color: white } }';
      expect(adaptCssForReplay(cssText, cache)).toMatchCss(
        '@media screen { .m:hover, .m.\\:hover { color: white } }',
      );
    });

    it('can add hover class when there is multi selector', () => {
      const cssText = '.a, .b:hover, .c { color: white }';
      expect(adaptCssForReplay(cssText, cache)).toMatchCss(
        '.a, .b:hover, .c, .b.\\:hover { color: white }',
      );
    });

    it('can add hover class when there is a multi selector with the same prefix', () => {
      const cssText = '.a:hover, .a:hover::after { color: white }';
      expect(adaptCssForReplay(cssText, cache)).toMatchCss(
        '.a:hover, .a:hover::after, .a.\\:hover, .a.\\:hover::after { color: white }',
      );
    });

    it('can add hover class when :hover is not the end of selector', () => {
      const cssText = 'div:hover::after { color: white }';
      expect(adaptCssForReplay(cssText, cache)).toMatchCss(
        'div:hover::after, div.\\:hover::after { color: white }',
      );
    });

    it('can add hover class when the selector has multi :hover', () => {
      const cssText = 'a:hover b:hover { color: white }';
      expect(adaptCssForReplay(cssText, cache)).toMatchCss(
        'a:hover b:hover, a.\\:hover b.\\:hover { color: white }',
      );
    });

    it('will ignore :hover in css value', () => {
      const cssText = '.a::after { content: ":hover" }';
      expect(adaptCssForReplay(cssText, cache)).toMatchCss(cssText);
    });

    it('can adapt media rules to replay context', () => {
      const cssText =
        '@media only screen and (min-device-width : 1200px) { .a { width: 10px; }}';
      expect(adaptCssForReplay(cssText, cache)).toMatchCss(
        '@media only screen and (min-width : 1200px) { .a { width: 10px; }}',
      );
    });

    // this benchmark is unreliable when run in parallel with other tests
    it.skip('benchmark', () => {
      const cssText = fs.readFileSync(
        path.resolve(__dirname, './css/benchmark.css'),
        'utf8',
      );
      const start = process.hrtime();
      adaptCssForReplay(cssText, cache);
      const end = process.hrtime(start);
      const duration = getDuration(end);
      expect(duration).toBeLessThan(100);
    });

    it('should be a lot faster to add a hover class to a previously processed css string', () => {
      const factor = 100;

      let cssText = fs.readFileSync(
        path.resolve(__dirname, './css/benchmark.css'),
        'utf8',
      );

      const start = process.hrtime();
      adaptCssForReplay(cssText, cache);
      const end = process.hrtime(start);

      const cachedStart = process.hrtime();
      adaptCssForReplay(cssText, cache);
      const cachedEnd = process.hrtime(cachedStart);

      expect(getDuration(cachedEnd) * factor).toBeLessThan(getDuration(end));
    });
  });

  it('should not incorrectly interpret escaped quotes', () => {
    // the ':hover' in the below is a decoy which is not part of the selector,
    // previously that part was being incorrectly consumed by the selector regex
    const should_not_modify =
      ".tailwind :is(.before\\:content-\\[\\'\\'\\])::before { --tw-content: \":hover\"; content: var(--tw-content); }.tailwind :is(.\\[\\&\\>li\\]\\:before\\:content-\\[\\'-\\'\\] > li)::before { color: pink; }";
    expect(adaptCssForReplay(should_not_modify, cache)).toMatchCss(
      should_not_modify,
    );
  });

  it('should not incorrectly interpret at rules', () => {
    // the ':hover' in the below is a decoy which is not part of the selector,
    const should_not_modify =
      '@import url("https://fonts.googleapis.com/css2?family=Rubik:ital,wght@0,400;0,500;0,700;1,400&display=:hover");';
    expect(adaptCssForReplay(should_not_modify, cache)).toMatchCss(
      should_not_modify,
    );
  });

  it('handles exceptions from postcss when calling adaptCssForReplay', () => {
    const consoleWarnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => {});
    // trigger CssSyntaxError by passing invalid css
    const cssText = 'a{';
    adaptCssForReplay(cssText, cache);
    expect(consoleWarnSpy).toHaveBeenLastCalledWith(
      'Failed to adapt css for replay',
      expect.any(Error),
    );
  });
});

describe('script-bearing attributes stay inert in a rebuild (RP3)', () => {
  const el = (
    tagName: string,
    attributes: Record<string, string>,
    isSVG = false,
  ) => ({
    id: 2,
    type: NodeType.Element as const,
    tagName,
    attributes,
    childNodes: [],
    ...(isSVG ? { isSVG } : {}),
  });
  const build = (n: ReturnType<typeof el>) =>
    buildNodeWithSN(n, {
      doc: document,
      mirror: createMirror(),
      skipChild: true,
      cache: createCache(),
    }) as Element;

  it.each([
    ['img', 'onerror', 'x()'],
    ['div', 'ONCLICK', 'x()'],
    ['div', 'onpointerdown', 'x()'],
    ['iframe', 'srcdoc', '<script>x()</script>'],
    ['a', 'href', 'javascript:x()'],
    ['a', 'href', ' \n\tJaVa\tScRiPt:x()'],
    ['iframe', 'src', 'javascript:x()'],
    ['form', 'action', 'javascript:x()'],
    ['button', 'formaction', 'javascript:x()'],
    ['object', 'data', 'javascript:x()'],
    ['embed', 'src', 'javascript:x()'],
    ['iframe', 'src', 'data:text/html,<script>x()</script>'],
    ['object', 'data', 'data:image/svg+xml,<svg onload=x()>'],
    ['iframe', 'src', 'data:application/rss+xml,<x/>'],
    ['iframe', 'src', 'data:,hello'],
  ])('%s %s=%j is set under another name', (tag, name, value) => {
    const node = build(el(tag, { [name]: value }));
    // a link keeps a harmless href, so it is still a link
    if (tag === 'a') expect(node.getAttribute('href')).toBe('#');
    else expect(node.hasAttribute(name)).toBe(false);
    expect(node.getAttribute('_' + name)).toBe(value);
  });

  it('keeps ordinary attributes and URLs', () => {
    const node = build(
      el('a', { href: 'https://example.com/?q=javascript:', title: 'x' }),
    );
    expect(node.getAttribute('href')).toBe(
      'https://example.com/?q=javascript:',
    );
    const frame = build(el('iframe', { src: 'data:image/png;base64,AAAA' }));
    expect(frame.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    const img = build(el('img', { src: 'data:text/html,hi' }));
    expect(img.getAttribute('src')).toBe('data:text/html,hi');
  });

  it('keeps an SVG animation from setting a handler or a link', () => {
    for (const tag of ['set', 'animate']) {
      for (const target of ['onmouseover', 'href', 'xlink:href']) {
        const node = build(el(tag, { attributeName: target }, true));
        expect(node.hasAttribute('attributeName')).toBe(false);
      }
    }
    const ok = build(el('set', { attributeName: 'fill' }, true));
    expect(ok.getAttribute('attributeName')).toBe('fill');
  });

  it('a recorded script element is not a script', () => {
    const node = build(el('script', { src: 'data:text/javascript,x()' }));
    expect(node.localName).toBe('noscript');
  });
});
