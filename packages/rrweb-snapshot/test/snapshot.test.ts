/**
 * @vitest-environment jsdom
 */
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import snapshot, {
  _isBlockedElement,
  _isBlockedInContext,
  needMaskingText,
  ignoreAttribute,
  serializeNodeWithId,
  transformAttribute,
} from '../src/snapshot';
import { elementNode, serializedNodeWithId } from '../src/types';
import type { serializedElementNodeWithId } from '@rrweb/types';
import { Mirror, absolutifyURLs, canSeeIntoSrcdoc } from '../src/utils';

const serializeNode = (
  node: Node,
  options?: Partial<Parameters<typeof serializeNodeWithId>[1]>,
): serializedNodeWithId | null => {
  return serializeNodeWithId(node, {
    doc: document,
    mirror: new Mirror(),
    blockClass: 'blockblock',
    blockSelector: null,
    maskTextClass: 'maskmask',
    maskTextSelector: null,
    skipChild: false,
    inlineStylesheet: true,
    maskTextFn: undefined,
    maskInputFn: undefined,
    slimDOMOptions: {},
    ...options,
  });
};

describe('absolute url to stylesheet', () => {
  const href = 'http://localhost/css/style.css';

  it('can handle relative path', () => {
    expect(absolutifyURLs('url(a.jpg)', href)).toEqual(
      `url(http://localhost/css/a.jpg)`,
    );
  });

  it('can handle same level path', () => {
    expect(absolutifyURLs('url("./a.jpg")', href)).toEqual(
      `url("http://localhost/css/a.jpg")`,
    );
  });

  it('can handle parent level path', () => {
    expect(absolutifyURLs('url("../a.jpg")', href)).toEqual(
      `url("http://localhost/a.jpg")`,
    );
  });

  it('can handle hashes', () => {
    expect(absolutifyURLs('url("../a.jpg#c/d")', href + '#e/f')).toEqual(
      `url("http://localhost/a.jpg#c/d")`,
    );
  });

  it('can handle brackets in filename', () => {
    expect(absolutifyURLs('url( "aa().css" )', href)).toEqual(
      `url("http://localhost/css/aa().css")`,
    );
  });

  it.each(['"', "'", ''])(
    'ignores surrounding CSS whitespace with quote %j',
    (quote) => {
      const padding = ' \t\n\r\f';
      const url = `url(${padding}${quote}a.jpg${quote}${padding})`;
      expect(absolutifyURLs(url, href)).toEqual(
        `url(${quote}http://localhost/css/a.jpg${quote})`,
      );
    },
  );

  it('preserves whitespace inside quotes and non-breaking spaces in paths', () => {
    expect(absolutifyURLs('url(" a.jpg ")', href)).toEqual(
      'url("http://localhost/css/ a.jpg ")',
    );
    expect(absolutifyURLs('url(\u00a0a.jpg\u00a0)', href)).toEqual(
      'url(http://localhost/css/\u00a0a.jpg\u00a0)',
    );
    expect(absolutifyURLs('url(\u00a0"a.jpg")', href)).toEqual(
      'url(\u00a0"a.jpg")',
    );
  });

  it.each([
    ['url(  "../a.jpg"  )', 'url("http://localhost/a.jpg")'],
    ["url(\n  '/a.jpg'\n)", "url('http://localhost/a.jpg')"],
    ['url( ./a.jpg )', 'url(http://localhost/css/a.jpg)'],
    ["url( 'http://example.com/a.jpg' )", "url('http://example.com/a.jpg')"],
    ["url( '' )", "url( '' )"],
    ['url( )', 'url( )'],
  ])('handles whitespace in %j', (input, expected) => {
    expect(absolutifyURLs(input, href)).toBe(expected);
  });

  it('leaves an unterminated url with long padding unchanged', () => {
    const input = 'url(' + ' '.repeat(5000);
    expect(absolutifyURLs(input, href)).toBe(input);
  });

  it('leaves fragment-only references alone', () => {
    expect(absolutifyURLs('url(#filter)', href)).toEqual(`url(#filter)`);
    expect(absolutifyURLs(`url('#filter')`, href)).toEqual(`url('#filter')`);
    expect(absolutifyURLs('url("#filter")', href)).toEqual(`url("#filter")`);
  });

  it('can handle absolute path', () => {
    expect(absolutifyURLs('url("/a.jpg")', href)).toEqual(
      `url("http://localhost/a.jpg")`,
    );
  });

  it('can handle external path', () => {
    expect(absolutifyURLs('url("http://localhost/a.jpg")', href)).toEqual(
      `url("http://localhost/a.jpg")`,
    );
  });

  it('can handle single quote path', () => {
    expect(absolutifyURLs(`url('./a.jpg')`, href)).toEqual(
      `url('http://localhost/css/a.jpg')`,
    );
  });

  it('can handle no quote path', () => {
    expect(absolutifyURLs('url(./a.jpg)', href)).toEqual(
      `url(http://localhost/css/a.jpg)`,
    );
  });

  it('can handle multiple no quote paths', () => {
    expect(
      absolutifyURLs(
        'background-image: url(images/b.jpg);background: #aabbcc url(images/a.jpg) 50% 50% repeat;',
        href,
      ),
    ).toEqual(
      `background-image: url(http://localhost/css/images/b.jpg);` +
        `background: #aabbcc url(http://localhost/css/images/a.jpg) 50% 50% repeat;`,
    );
  });

  it('can handle data url image', () => {
    expect(absolutifyURLs('url(data:image/gif;base64,ABC)', href)).toEqual(
      'url(data:image/gif;base64,ABC)',
    );
    expect(
      absolutifyURLs(
        'url(data:application/font-woff;base64,d09GMgABAAAAAAm)',
        href,
      ),
    ).toEqual('url(data:application/font-woff;base64,d09GMgABAAAAAAm)');
  });

  it('preserves quotes around inline svgs with spaces', () => {
    expect(
      absolutifyURLs(
        "url(\"data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 8 8'%3E%3Cpath fill='%2328a745' d='M3'/%3E%3C/svg%3E\")",
        href,
      ),
    ).toEqual(
      "url(\"data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 8 8'%3E%3Cpath fill='%2328a745' d='M3'/%3E%3C/svg%3E\")",
    );
    expect(
      absolutifyURLs(
        'url(\'data:image/svg+xml;utf8,<svg width="28" height="32" viewBox="0 0 28 32" xmlns="http://www.w3.org/2000/svg"><path d="M27 14C28" fill="white"/></svg>\')',
        href,
      ),
    ).toEqual(
      'url(\'data:image/svg+xml;utf8,<svg width="28" height="32" viewBox="0 0 28 32" xmlns="http://www.w3.org/2000/svg"><path d="M27 14C28" fill="white"/></svg>\')',
    );
    expect(
      absolutifyURLs(
        'url("data:image/svg+xml;utf8,<svg width="28" height="32" viewBox="0 0 28 32" xmlns="http://www.w3.org/2000/svg"><path d="M27 14C28" fill="white"/></svg>")',
        href,
      ),
    ).toEqual(
      'url("data:image/svg+xml;utf8,<svg width="28" height="32" viewBox="0 0 28 32" xmlns="http://www.w3.org/2000/svg"><path d="M27 14C28" fill="white"/></svg>")',
    );
  });
  it('can handle empty path', () => {
    expect(absolutifyURLs(`url('')`, href)).toEqual(`url('')`);
  });

  it('can handle blob url', () => {
    expect(
      absolutifyURLs(
        'url(blob:http://localhost/0d2e6c0c-5b1f-4a39-9d3f-2b5a1b8b7c11)',
        href,
      ),
    ).toEqual(
      'url(blob:http://localhost/0d2e6c0c-5b1f-4a39-9d3f-2b5a1b8b7c11)',
    );
    expect(
      absolutifyURLs(
        'background-image: url("blob:http://localhost/0d2e6c0c-5b1f-4a39-9d3f-2b5a1b8b7c11");',
        href,
      ),
    ).toEqual(
      'background-image: url("blob:http://localhost/0d2e6c0c-5b1f-4a39-9d3f-2b5a1b8b7c11");',
    );
  });
});

describe('isBlockedElement()', () => {
  const subject = (html: string, opt: any = {}) =>
    _isBlockedElement(render(html), 'rr-block', opt.blockSelector);

  const render = (html: string): HTMLElement =>
    JSDOM.fragment(html).querySelector('div')!;

  it('can handle empty elements', () => {
    expect(subject('<div />')).toEqual(false);
  });

  it('blocks prohibited className', () => {
    expect(subject('<div class="foo rr-block bar" />')).toEqual(true);
  });

  it('does not block random data selector', () => {
    expect(subject('<div data-rr-block />')).toEqual(false);
  });

  it('blocks blocked selector', () => {
    expect(
      subject('<div data-rr-block />', { blockSelector: '[data-rr-block]' }),
    ).toEqual(true);
  });

  it('unblock wins: an element matching unblockSelector is not blocked (overrides block class)', () => {
    expect(
      _isBlockedElement(
        render('<div class="rr-block bugsee-show" />'),
        'rr-block',
        null,
        '.bugsee-show',
      ),
    ).toBe(false);
  });

  it('still blocks when unblockSelector does not match', () => {
    expect(
      _isBlockedElement(
        render('<div class="rr-block" />'),
        'rr-block',
        null,
        '.bugsee-show',
      ),
    ).toBe(true);
  });
});

describe('inline images', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const createImage = (loaded: boolean) => {
    const doc = document.implementation.createHTMLDocument();
    const image = doc.createElement('img');
    image.src = 'https://example.com/image.png';
    const setLoaded = (complete: boolean) =>
      Object.defineProperties(image, {
        complete: { configurable: true, value: complete },
        naturalWidth: { configurable: true, value: complete ? 16 : 0 },
        naturalHeight: { configurable: true, value: complete ? 9 : 0 },
      });
    setLoaded(loaded);
    doc.body.append(image);

    const drawImage = vi.fn();
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const toDataURL = vi
      .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockReturnValue('data:image/png;base64,image');

    return {
      image,
      setLoaded,
      drawImage,
      getContext,
      toDataURL,
      createElement: vi.spyOn(doc, 'createElement'),
      addEventListener: vi.spyOn(image, 'addEventListener'),
    };
  };

  const serializeImage = async (
    image: HTMLImageElement,
    blockSelector: string | null = null,
  ) => {
    const { default: snapshot } = await import('../src/snapshot');
    const mirror = new Mirror();
    snapshot(image.ownerDocument, {
      mirror,
      inlineImages: true,
      blockSelector,
    });
    return mirror.getMeta(image) as elementNode;
  };

  it.each([
    { blocking: 'blockClass', loaded: true },
    { blocking: 'blockClass', loaded: false },
    { blocking: 'blockSelector', loaded: true },
    { blocking: 'blockSelector', loaded: false },
  ])(
    'does not inline an image blocked by $blocking (loaded: $loaded)',
    async ({ blocking, loaded }) => {
      const {
        image,
        setLoaded,
        createElement,
        getContext,
        drawImage,
        toDataURL,
        addEventListener,
      } = createImage(loaded);
      if (blocking === 'blockClass') image.className = 'rr-block';
      else image.setAttribute('data-rr-block', '');

      const serializedImage = await serializeImage(
        image,
        blocking === 'blockSelector' ? '[data-rr-block]' : null,
      );
      setLoaded(true);
      image.dispatchEvent(new Event('load'));

      expect(serializedImage.attributes).toEqual({
        class: blocking === 'blockClass' ? 'rr-block' : undefined,
        rr_width: '0px',
        rr_height: '0px',
      });
      expect(createElement).not.toHaveBeenCalledWith('canvas');
      expect(getContext).not.toHaveBeenCalled();
      expect(drawImage).not.toHaveBeenCalled();
      expect(toDataURL).not.toHaveBeenCalled();
      expect(addEventListener).not.toHaveBeenCalledWith(
        'load',
        expect.any(Function),
      );
    },
  );

  it.each([true, false])(
    'inlines an unblocked image (loaded: %s)',
    async (loaded) => {
      const { image, setLoaded, drawImage, toDataURL, addEventListener } =
        createImage(loaded);
      const serializedImage = await serializeImage(image);
      if (!loaded) {
        expect(drawImage).not.toHaveBeenCalled();
        expect(addEventListener).toHaveBeenCalledWith(
          'load',
          expect.any(Function),
        );
        setLoaded(true);
        image.dispatchEvent(new Event('load'));
      }

      expect(drawImage).toHaveBeenCalledTimes(1);
      expect(drawImage).toHaveBeenCalledWith(image, 0, 0);
      expect(toDataURL).toHaveBeenCalledTimes(1);
      expect(serializedImage.attributes.rr_dataURL).toBe(
        'data:image/png;base64,image',
      );
    },
  );
});

describe('ignoreAttribute()', () => {
  it('ignores autoplay on lowercase media tag names', () => {
    expect(ignoreAttribute('video', 'autoplay', '')).toEqual(true);
    expect(ignoreAttribute('audio', 'autoplay', '')).toEqual(true);
  });

  it('ignores autoplay regardless of attribute-name case', () => {
    expect(ignoreAttribute('video', 'AUTOPLAY', '')).toEqual(true);
    expect(ignoreAttribute('audio', 'AutoPlay', '')).toEqual(true);
  });

  it('does not ignore other attributes or other elements', () => {
    expect(ignoreAttribute('video', 'src', '')).toEqual(false);
    expect(ignoreAttribute('div', 'autoplay', '')).toEqual(false);
  });
});

describe('style attributes', () => {
  it('absolutifies urls with whitespace inside url()', () => {
    const el = document.createElement('div');
    el.setAttribute('style', "background-image: url( 'img/a.png' );");
    expect(serializeNode(el)).toMatchObject({
      attributes: {
        style: `background-image: url('${new URL(
          'img/a.png',
          document.baseURI,
        )}');`,
      },
    });
  });
});

describe('style elements', () => {
  const render = (html: string): HTMLStyleElement => {
    document.write(html);
    return document.querySelector('style')!;
  };

  it('should serialize all rules of stylesheet when the sheet has a single child node', () => {
    const styleEl = render(`<style>body { color: red; }</style>`);
    styleEl.sheet?.insertRule('section { color: blue; }');
    expect(serializeNode(styleEl)).toMatchObject({
      rootId: undefined,
      attributes: {
        _cssText: 'section {color: blue;}body {color: red;}',
      },
      type: 2,
    });
  });

  it('should serialize all rules on stylesheets with mix of insertion type', () => {
    const styleEl = render(`<style>body { color: red; }</style>`);
    styleEl.sheet?.insertRule('section.lost { color: unseeable; }'); // browser throws this away after append
    styleEl.append(document.createTextNode('section { color: blue; }'));
    styleEl.sheet?.insertRule('section.working { color: pink; }');
    expect(serializeNode(styleEl)).toMatchObject({
      rootId: undefined,
      attributes: {
        _cssText:
          'section.working {color: pink;}body {color: red;}/* rr_split */section {color: blue;}',
      },
      type: 2,
    });
  });
});

describe('scrollTop/scrollLeft', () => {
  const render = (html: string): HTMLDivElement => {
    document.write(html);
    return document.querySelector('div')!;
  };

  it('should serialize scroll positions', () => {
    const el = render(`<div stylel='overflow: auto; width: 1px; height: 1px;'>
      Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.
    </div>`);
    el.scrollTop = 10;
    el.scrollLeft = 20;
    expect(serializeNode(el)).toMatchObject({
      attributes: {
        rr_scrollTop: 10,
        rr_scrollLeft: 20,
      },
    });
  });
});

describe('form', () => {
  const render = (html: string): HTMLTextAreaElement => {
    document.write(html);
    return document.querySelector('textarea')!;
  };

  it('should record textarea values once', () => {
    const el = render(`<textarea>Lorem ipsum</textarea>`);
    const sel = serializeNode(el) as elementNode;

    // we serialize according to where the DOM stores the value, not how
    // the HTML stores it (this is so that maskInputValue can work over
    // inputs/textareas/selects in a uniform way)
    expect(sel).toMatchObject({
      attributes: {
        value: 'Lorem ipsum',
      },
    });
    expect(sel?.childNodes).toEqual([]); // shouldn't be stored in childNodes while in transit
  });
});

describe('jsdom snapshot', () => {
  const render = (html: string): Document => {
    document.write(html);
    return document;
  };

  it("doesn't rely on global browser objects", () => {
    // this test is incomplete in terms of coverage,
    // but the idea being that we are checking that all features use the
    // passed-in `doc` object rather than the global `document`
    // (which is only present in browsers)
    // in any case, supporting jsdom is not a primary goal

    const doc = render(`<!DOCTYPE html><p>Hello world</p><canvas></canvas>`);
    const sn = snapshot(doc, {
      // JSDOM Error: Not implemented: HTMLCanvasElement.prototype.toDataURL (without installing the canvas npm package)
      //recordCanvas: true,
    });
    expect(sn).toMatchObject({
      type: 0,
    });
  });
});

describe('input values in a snapshot — unmaskInputSelector', () => {
  const valueOf = (html: string, unmaskInputSelector: string | null) => {
    document.write(`<!DOCTYPE html><body>${html}</body>`);
    const el = document.getElementById('f') as HTMLInputElement;
    el.value = 'secret';
    const sn = serializeNodeWithId(el, {
      doc: document,
      mirror: new Mirror(),
      blockClass: 'rr-block',
      blockSelector: null,
      unmaskInputSelector,
      maskTextClass: 'rr-mask',
      maskTextSelector: null,
      skipChild: false,
      inlineStylesheet: true,
      maskInputOptions: { text: true, password: true },
      maskTextFn: undefined,
      maskInputFn: undefined,
      maskAttributeFn: undefined,
      slimDOMOptions: {},
    }) as { attributes: Record<string, unknown> };
    return sn.attributes.value;
  };

  it('keeps the real value of an unmasked input', () => {
    expect(
      valueOf(
        '<input id="f" type="text" class="bugsee-unmask">',
        '.bugsee-unmask',
      ),
    ).toBe('secret');
  });

  it('masks an input that is not unmasked', () => {
    expect(valueOf('<input id="f" type="text">', '.bugsee-unmask')).toBe(
      '******',
    );
  });

  it('never un-masks a password field, even when it matches the unmask selector', () => {
    expect(
      valueOf(
        '<input id="f" type="password" class="bugsee-unmask">',
        '.bugsee-unmask',
      ),
    ).toBe('******');
  });
});

describe('needMaskingText — maskAllText + selective unmask (nearest-ancestor-wins)', () => {
  // Build a DOM tree and return the deepest leaf element, so we can test the mask/unmask decision
  // from the perspective of a text node's containing element.
  function leaf(html: string): HTMLElement {
    const root = document.createElement('div');
    root.innerHTML = html;
    document.body.appendChild(root);
    let el: Element = root;
    while (el.firstElementChild) el = el.firstElementChild;
    return el as HTMLElement;
  }
  const call = (
    el: Node,
    opts: {
      maskClass?: string;
      maskSel?: string | null;
      unmaskClass?: string | null;
      unmaskSel?: string | null;
      maskAll?: boolean;
    } = {},
  ) =>
    needMaskingText(
      el,
      opts.maskClass ?? 'rr-mask',
      opts.maskSel ?? null,
      opts.unmaskClass ?? null,
      opts.unmaskSel ?? null,
      opts.maskAll ?? false,
    );

  it('maskAllText=true masks a plain element with no unmask ancestor', () => {
    expect(call(leaf('<p>hi</p>'), { maskAll: true })).toBe(true);
  });

  it('maskAllText=true is overridden by an unmask ancestor (selector)', () => {
    expect(
      call(leaf('<div class="ok"><p>hi</p></div>'), {
        maskAll: true,
        unmaskSel: '.ok',
      }),
    ).toBe(false);
  });

  it('maskAllText=false does NOT mask when nothing matches', () => {
    expect(call(leaf('<p>hi</p>'), { maskAll: false })).toBe(false);
  });

  it('maskAllText=false masks when a mask selector matches', () => {
    expect(
      call(leaf('<div class="secret"><p>hi</p></div>'), { maskSel: '.secret' }),
    ).toBe(true);
  });

  it('nearest ancestor wins: mask nearer than unmask → masked', () => {
    // unmask is the outer ancestor, mask is nearer → masked
    const el = leaf(
      '<div class="unmask"><div class="mask"><p>hi</p></div></div>',
    );
    expect(
      call(el, { maskSel: '.mask', unmaskSel: '.unmask', maskAll: true }),
    ).toBe(true);
  });

  it('nearest ancestor wins: unmask nearer than mask → unmasked', () => {
    const el = leaf(
      '<div class="mask"><div class="unmask"><p>hi</p></div></div>',
    );
    expect(
      call(el, { maskSel: '.mask', unmaskSel: '.unmask', maskAll: true }),
    ).toBe(false);
  });

  it('honours a mask class (not just selector)', () => {
    expect(
      call(leaf('<div class="rr-mask"><p>hi</p></div>'), {
        maskClass: 'rr-mask',
      }),
    ).toBe(true);
  });
});

describe('attribute-value masking', () => {
  const asterisk = (_name: string, value: string) => '*'.repeat(value.length);

  describe('transformAttribute', () => {
    it('applies maskAttributeFn to a plain attribute value', () => {
      const el = document.createElement('input');
      expect(
        transformAttribute(
          document,
          'input',
          'placeholder',
          'you@host.com',
          el,
          asterisk,
        ),
      ).toBe('************');
    });

    it('passes (name, value, element) through to maskAttributeFn', () => {
      const el = document.createElement('div');
      const seen: Array<[string, string, Element]> = [];
      transformAttribute(
        document,
        'div',
        'title',
        'secret',
        el,
        (name, value, element) => {
          seen.push([name, value, element]);
          return 'X';
        },
      );
      expect(seen).toEqual([['title', 'secret', el]]);
    });

    it('hands URL/style attributes to maskAttributeFn after their URL transform (P19)', () => {
      const el = document.createElement('img');
      const seen: string[] = [];
      const spy = (name: string, v: string) => {
        seen.push(name + '=' + v);
        return '*';
      };
      expect(
        transformAttribute(document, 'img', 'src', '/a/b.png', el, spy),
      ).toBe('*');
      expect(
        transformAttribute(
          document,
          'div',
          'style',
          'background: url(/x.png)',
          el,
          spy,
        ),
      ).toBe('*');
      // the function sees the absolute URL, not the raw attribute
      expect(seen[0]).toMatch(/^src=https?:\/\/[^/]+\/a\/b\.png$/);
      expect(seen[1]).toMatch(
        /^style=background: url\(https?:\/\/[^/]+\/x\.png\)$/,
      );
      // without a function the URL is absolutified as before
      expect(
        transformAttribute(document, 'img', 'src', '/a/b.png', el, undefined),
      ).toMatch(/^https?:\/\/[^/]+\/a\/b\.png$/);
    });

    it('leaves the value unchanged when no maskAttributeFn is given (regression)', () => {
      const el = document.createElement('div');
      expect(
        transformAttribute(document, 'div', 'title', 'hello', el, undefined),
      ).toBe('hello');
    });
  });

  it('threads maskAttributeFn through serializeNodeWithId → serialized attributes are masked', () => {
    const el = document.createElement('input');
    el.setAttribute('placeholder', 'you@host.com');
    el.setAttribute('aria-label', 'Email address');
    const sn = serializeNodeWithId(el, {
      doc: document,
      mirror: new Mirror(),
      blockClass: 'blockblock',
      blockSelector: null,
      maskTextClass: 'maskmask',
      maskTextSelector: null,
      skipChild: false,
      inlineStylesheet: true,
      maskTextFn: undefined,
      maskInputFn: undefined,
      maskAttributeFn: asterisk,
      slimDOMOptions: {},
    }) as serializedElementNodeWithId;
    expect(sn.attributes.placeholder).toBe('************');
    expect(sn.attributes['aria-label']).toBe('*************');
  });
});

describe('_isBlockedElement() fails closed', () => {
  const el = () => JSDOM.fragment('<div class="x" />').querySelector('div')!;

  it('treats an invalid blockSelector as blocked, not as visible', () => {
    expect(_isBlockedElement(el(), 'rr-block', ':::bad(')).toBe(true);
  });

  it('does not let an invalid unblockSelector unblock the element', () => {
    expect(
      _isBlockedElement(
        JSDOM.fragment('<div class="rr-block" />').querySelector('div')!,
        'rr-block',
        null,
        ':::bad(',
      ),
    ).toBe(true);
  });
});

describe('blocked iframes are never entered', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

  const serialize = (
    iframe: HTMLIFrameElement,
    onIframeLoad: (...args: unknown[]) => void,
    opts: {
      blockClass?: string;
      blockSelector?: string | null;
      unblockSelector?: string | null;
    } = {},
  ) =>
    serializeNodeWithId(iframe, {
      doc: document,
      mirror: new Mirror(),
      blockClass: opts.blockClass ?? 'rr-block',
      blockSelector: opts.blockSelector ?? null,
      unblockSelector: opts.unblockSelector ?? null,
      maskTextClass: 'maskmask',
      maskTextSelector: null,
      skipChild: false,
      inlineStylesheet: true,
      maskTextFn: undefined,
      maskInputFn: undefined,
      slimDOMOptions: {},
      onIframeLoad,
      iframeLoadTimeout: 10,
    } as unknown as Parameters<typeof serializeNodeWithId>[1]) as serializedElementNodeWithId;

  const makeIframe = (className = '') => {
    const iframe = document.createElement('iframe');
    iframe.className = className;
    document.body.appendChild(iframe);
    iframe.contentDocument!.body.innerHTML = '<p>SECRET</p>';
    return iframe;
  };

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('serializes a blocked iframe as a placeholder and never reads its document', async () => {
    const iframe = makeIframe('rr-block');
    let loaded = 0;
    const sn = serialize(iframe, () => loaded++);
    iframe.dispatchEvent(new Event('load'));
    await tick();
    expect(sn.childNodes).toEqual([]);
    expect(sn.attributes).toHaveProperty('rr_width');
    expect(JSON.stringify(sn)).not.toContain('SECRET');
    expect(loaded).toBe(0);
  });

  it('does not even start waiting for the load of a blocked iframe', () => {
    const iframe = makeIframe('rr-block');
    const listen = vi.spyOn(iframe, 'addEventListener');
    serialize(iframe, () => undefined);
    expect(listen).not.toHaveBeenCalled();
  });

  it('control: an iframe that is not blocked waits for its load', () => {
    const iframe = makeIframe();
    const listen = vi.spyOn(iframe, 'addEventListener');
    serialize(iframe, () => undefined);
    expect(listen).toHaveBeenCalledWith('load', expect.any(Function));
  });

  it('control: an iframe that is not blocked still reports its document', async () => {
    const iframe = makeIframe();
    const loaded: unknown[][] = [];
    serialize(iframe, (...args) => loaded.push(args));
    await tick();
    expect(loaded.length).toBeGreaterThan(0);
    expect(JSON.stringify(loaded)).toContain('SECRET');
  });

  it('honours unblockSelector: an iframe matching it is recorded although the selector blocks every iframe', async () => {
    const iframe = makeIframe('allowed');
    const loaded: unknown[][] = [];
    serialize(iframe, (...args) => loaded.push(args), {
      blockSelector: 'iframe',
      unblockSelector: '.allowed',
    });
    await tick();
    expect(JSON.stringify(loaded)).toContain('SECRET');
  });

  it('re-checks when the document is read: an iframe blocked after it was serialized is not entered', async () => {
    const iframe = makeIframe();
    let loaded = 0;
    serialize(iframe, () => loaded++);
    iframe.className = 'rr-block'; // becomes blocked before the load listener fires
    iframe.dispatchEvent(new Event('load'));
    await tick();
    expect(loaded).toBe(0);
  });
});

describe('_isBlockedInContext()', () => {
  const tree = (html: string) => {
    const root = document.createElement('div');
    root.innerHTML = html;
    document.body.appendChild(root);
    return root;
  };
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('is blocked by itself, by a blocked ancestor, or not at all', () => {
    const root = tree(
      '<div class="rr-block"><section><iframe id="a"></iframe></section></div><iframe id="b" class="rr-block"></iframe><iframe id="c"></iframe>',
    );
    const f = (id: string) => root.querySelector(`#${id}`) as HTMLElement;
    expect(_isBlockedInContext(f('a'), 'rr-block', null)).toBe(true);
    expect(_isBlockedInContext(f('b'), 'rr-block', null)).toBe(true);
    expect(_isBlockedInContext(f('c'), 'rr-block', null)).toBe(false);
  });

  it('honours blockSelector on ancestors too', () => {
    const root = tree('<div data-private><iframe id="a"></iframe></div>');
    expect(
      _isBlockedInContext(
        root.querySelector('#a') as HTMLElement,
        'rr-block',
        '[data-private]',
      ),
    ).toBe(true);
  });

  it('unblockSelector opts the element itself back in, never an ancestor block', () => {
    const root = tree(
      '<iframe id="a" class="rr-block ok"></iframe><div class="rr-block"><iframe id="b" class="ok"></iframe></div>',
    );
    expect(
      _isBlockedInContext(
        root.querySelector('#a') as HTMLElement,
        'rr-block',
        null,
        '.ok',
      ),
    ).toBe(false);
    expect(
      _isBlockedInContext(
        root.querySelector('#b') as HTMLElement,
        'rr-block',
        null,
        '.ok',
      ),
    ).toBe(true);
    // an ancestor matching the unblock selector is still blocked
    const root2 = tree(
      '<div class="rr-block ok"><iframe id="c"></iframe></div>',
    );
    expect(
      _isBlockedInContext(
        root2.querySelector('#c') as HTMLElement,
        'rr-block',
        null,
        '.ok',
      ),
    ).toBe(true);
  });

  it('looks through shadow roots to their hosts', () => {
    const root = tree('<div class="rr-block" id="host"></div>');
    const shadow = (root.querySelector('#host') as HTMLElement).attachShadow({
      mode: 'open',
    });
    const inner = document.createElement('iframe');
    shadow.appendChild(inner);
    expect(_isBlockedInContext(inner, 'rr-block', null)).toBe(true);
    const free = tree('<div id="h2"></div>');
    const s2 = (free.querySelector('#h2') as HTMLElement).attachShadow({
      mode: 'open',
    });
    const inner2 = document.createElement('iframe');
    s2.appendChild(inner2);
    expect(_isBlockedInContext(inner2, 'rr-block', null)).toBe(false);
  });

  it('fails closed when a selector throws', () => {
    const root = tree('<div><iframe id="a"></iframe></div>');
    expect(
      _isBlockedInContext(
        root.querySelector('#a') as HTMLElement,
        'rr-block',
        ':::bad(',
      ),
    ).toBe(true);
    expect(_isBlockedInContext(null as never, 'rr-block', null)).toBe(true);
  });
});

describe('an iframe whose container becomes blocked is not entered when its document loads', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('serializeNodeWithId does not read the document once an ancestor is blocked', async () => {
    const wrap = document.createElement('div');
    const iframe = document.createElement('iframe');
    wrap.appendChild(iframe);
    document.body.appendChild(wrap);
    iframe.contentDocument!.body.innerHTML = '<p>SECRET</p>';
    let loaded = 0;
    serializeNodeWithId(iframe, {
      doc: document,
      mirror: new Mirror(),
      blockClass: 'rr-block',
      blockSelector: null,
      maskTextClass: 'maskmask',
      maskTextSelector: null,
      skipChild: false,
      inlineStylesheet: true,
      maskTextFn: undefined,
      maskInputFn: undefined,
      slimDOMOptions: {},
      onIframeLoad: () => loaded++,
      iframeLoadTimeout: 10,
    } as unknown as Parameters<typeof serializeNodeWithId>[1]);
    wrap.className = 'rr-block'; // the container is blocked before the document is read
    iframe.dispatchEvent(new Event('load'));
    await tick();
    expect(loaded).toBe(0);
  });
});

describe('a cleared input never leaks its server-rendered default `value`', () => {
  const serialize = (
    html: string,
    mutate: (el: HTMLInputElement) => void,
    maskInputOptions: Record<string, boolean>,
  ) => {
    document.write(`<!DOCTYPE html><body>${html}</body>`);
    const el = document.getElementById('f') as HTMLInputElement;
    mutate(el);
    return serializeNodeWithId(el, {
      doc: document,
      mirror: new Mirror(),
      blockClass: 'rr-block',
      blockSelector: null,
      maskTextClass: 'rr-mask',
      maskTextSelector: null,
      skipChild: false,
      inlineStylesheet: true,
      maskInputOptions,
      slimDOMOptions: {},
    }) as { attributes: Record<string, unknown> };
  };

  it('drops the default when the user cleared a text field (masking off)', () => {
    const sn = serialize(
      '<input id="f" type="text" value="server-default">',
      (el) => (el.value = ''),
      {},
    );
    expect(sn.attributes.value).toBeUndefined();
  });

  it('drops the default when the user cleared a text field (masking on)', () => {
    const sn = serialize(
      '<input id="f" type="text" value="server-default">',
      (el) => (el.value = ''),
      { text: true },
    );
    expect(sn.attributes.value).toBeUndefined();
  });

  it('drops the default of a cleared password field', () => {
    const sn = serialize(
      '<input id="f" type="password" value="hunter2">',
      (el) => (el.value = ''),
      { password: true },
    );
    expect(sn.attributes.value).toBeUndefined();
  });

  it('still records (and masks) a non-empty live value', () => {
    const sn = serialize(
      '<input id="f" type="text" value="server-default">',
      (el) => (el.value = 'typed'),
      { text: true },
    );
    expect(sn.attributes.value).toBe('*****');
  });

  it('keeps the value attribute of a button-like input (not a text field)', () => {
    const sn = serialize(
      '<input id="f" type="submit" value="Send">',
      () => undefined,
      { text: true },
    );
    expect(sn.attributes.value).toBe('Send');
  });
});

describe('hidden inputs are masked by maskAllInputs', () => {
  const serializeHidden = (maskAllInputs: boolean) => {
    document.write(
      '<!DOCTYPE html><body><input id="f" type="hidden" value="csrf-token-123"></body>',
    );
    const el = document.getElementById('f') as HTMLInputElement;
    const mirror = new Mirror();
    snapshot(document, { mirror, maskAllInputs });
    return (mirror.getMeta(el) as { attributes: Record<string, unknown> })
      .attributes.value;
  };

  it('masks the token under maskAllInputs: true', () => {
    expect(serializeHidden(true)).toBe('*'.repeat('csrf-token-123'.length));
  });

  it('leaves it alone under maskAllInputs: false (opt-out is honoured)', () => {
    expect(serializeHidden(false)).toBe('csrf-token-123');
  });

  it('masks it when asked per type', () => {
    document.write(
      '<!DOCTYPE html><body><input id="f" type="hidden" value="tok"></body>',
    );
    const el = document.getElementById('f') as HTMLInputElement;
    const mirror = new Mirror();
    snapshot(document, { mirror, maskAllInputs: { hidden: true } });
    expect(
      (mirror.getMeta(el) as { attributes: Record<string, unknown> }).attributes
        .value,
    ).toBe('***');
  });
});

describe('text masking crosses a shadow-host boundary', () => {
  function inShadow(hostClass: string, build: (root: ShadowRoot) => Node) {
    const host = document.createElement('div');
    host.className = hostClass;
    document.body.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });
    return build(root);
  }
  const call = (
    node: Node,
    o: { maskSel?: string; unmaskSel?: string; maskAll?: boolean } = {},
  ) =>
    needMaskingText(
      node,
      'rr-mask',
      o.maskSel ?? null,
      null,
      o.unmaskSel ?? null,
      o.maskAll ?? false,
    );

  it('masks an element inside a shadow root whose HOST matches the mask selector', () => {
    const p = inShadow('secret', (root) =>
      root.appendChild(document.createElement('p')),
    );
    expect(call(p, { maskSel: '.secret' })).toBe(true);
  });

  it('masks a text node placed directly in the shadow root of a masked host', () => {
    const t = inShadow('secret', (root) =>
      root.appendChild(document.createTextNode('hi')),
    );
    expect(call(t, { maskSel: '.secret' })).toBe(true);
  });

  it('masks through a mask CLASS on the host as well', () => {
    const p = inShadow('rr-mask', (root) =>
      root.appendChild(document.createElement('p')),
    );
    expect(call(p)).toBe(true);
  });

  it('does not mask when neither host nor shadow content matches', () => {
    const p = inShadow('plain', (root) =>
      root.appendChild(document.createElement('p')),
    );
    expect(call(p, { maskSel: '.secret' })).toBe(false);
  });

  it('fail-closed: an unmask on the HOST does not unmask shadow content under maskAllText', () => {
    const p = inShadow('ok', (root) =>
      root.appendChild(document.createElement('p')),
    );
    expect(call(p, { maskAll: true, unmaskSel: '.ok' })).toBe(true);
  });

  it('fail-closed: an unmask on an ANCESTOR of the host does not unmask shadow content', () => {
    const wrapper = document.createElement('section');
    wrapper.className = 'ok';
    document.body.appendChild(wrapper);
    const host = document.createElement('div');
    wrapper.appendChild(host);
    const p = host
      .attachShadow({ mode: 'open' })
      .appendChild(document.createElement('p'));
    const t = host.shadowRoot!.appendChild(document.createTextNode('x'));
    expect(call(p, { maskAll: true, unmaskSel: '.ok' })).toBe(true);
    expect(call(t, { maskAll: true, unmaskSel: '.ok' })).toBe(true);
  });

  it('fail-closed without maskAllText: an unmask on the host does not beat a mask above it', () => {
    const wrapper = document.createElement('section');
    wrapper.className = 'secret';
    document.body.appendChild(wrapper);
    const host = document.createElement('div');
    host.className = 'ok';
    wrapper.appendChild(host);
    const p = host
      .attachShadow({ mode: 'open' })
      .appendChild(document.createElement('p'));
    expect(call(p, { maskSel: '.secret', unmaskSel: '.ok' })).toBe(true);
  });

  it('an unmask INSIDE the shadow root still unmasks under maskAllText', () => {
    const p = inShadow('plain', (root) => {
      const el = document.createElement('p');
      el.className = 'ok';
      return root.appendChild(el);
    });
    expect(call(p, { maskAll: true, unmaskSel: '.ok' })).toBe(false);
  });

  it('maskAllText masks a text node placed directly in a shadow root', () => {
    const t = inShadow('plain', (root) =>
      root.appendChild(document.createTextNode('hi')),
    );
    expect(call(t, { maskAll: true })).toBe(true);
  });

  it('a direct shadow text node under an unmasked host is not masked without maskAllText', () => {
    const t = inShadow('plain', (root) =>
      root.appendChild(document.createTextNode('hi')),
    );
    expect(call(t, { maskSel: '.secret' })).toBe(false);
  });

  it('maskAllText masks shadow content with no unmask anywhere', () => {
    const p = inShadow('plain', (root) =>
      root.appendChild(document.createElement('p')),
    );
    expect(call(p, { maskAll: true })).toBe(true);
  });

  it('nearest wins across the boundary: an unmask on the shadow element beats a mask on the host', () => {
    const p = inShadow('secret', (root) => {
      const el = document.createElement('p');
      el.className = 'ok';
      return root.appendChild(el);
    });
    expect(call(p, { maskSel: '.secret', unmaskSel: '.ok' })).toBe(false);
  });

  it('nearest wins across the boundary: a mask on the shadow element beats an unmask on the host', () => {
    const p = inShadow('ok', (root) => {
      const el = document.createElement('p');
      el.className = 'secret';
      return root.appendChild(el);
    });
    expect(call(p, { maskSel: '.secret', unmaskSel: '.ok' })).toBe(true);
  });
});

describe('file inputs are masked by maskAllInputs (P18)', () => {
  it('does not serialize the chosen file name under maskAllInputs: true', () => {
    document.write('<!DOCTYPE html><body><input id="f" type="file"></body>');
    const el = document.getElementById('f') as HTMLInputElement;
    // jsdom cannot choose a file: a browser's value is a fake path that ends in the name
    Object.defineProperty(el, 'value', {
      get: () => 'C:\\fakepath\\SECRETFILE.pdf',
    });
    const mirror = new Mirror();
    const node = snapshot(document, { mirror, maskAllInputs: true });
    expect(JSON.stringify(node)).not.toContain('SECRETFILE');
    expect(
      (mirror.getMeta(el) as { attributes: Record<string, unknown> }).attributes
        .value,
    ).toBe('*'.repeat('C:\\fakepath\\SECRETFILE.pdf'.length));
  });
});

describe('absolutifyURLs (P23)', () => {
  it('ignores a / in the query of the base', () => {
    expect(
      absolutifyURLs(
        'url(hero.png)',
        'https://example.com/login?redirect=/dashboard',
      ),
    ).toEqual('url(https://example.com/hero.png)');
    expect(
      absolutifyURLs('url("../a.jpg")', 'http://localhost/css/s.css?v=1/2#e/f'),
    ).toEqual('url("http://localhost/a.jpg")');
  });
  it('keeps the host when .. goes above the root', () => {
    expect(
      absolutifyURLs('url(../a.woff2)', 'https://example.com/style.css'),
    ).toEqual('url(https://example.com/a.woff2)');
    expect(
      absolutifyURLs('url(../../../i.png)', 'https://example.com/css/s.css'),
    ).toEqual('url(https://example.com/i.png)');
    expect(absolutifyURLs('url(a.jpg)', 'http://localhost')).toEqual(
      'url(http://localhost/a.jpg)',
    );
  });
  it('reads spaces and quotes inside url( ... )', () => {
    expect(
      absolutifyURLs("url( 'a.jpg' )", 'http://localhost/css/s.css'),
    ).toEqual("url('http://localhost/css/a.jpg')");
    expect(
      absolutifyURLs('url(  "/a.jpg"  )', 'http://localhost/css/s.css'),
    ).toEqual('url("http://localhost/a.jpg")');
    expect(
      absolutifyURLs('url( a.jpg )', 'http://localhost/css/s.css'),
    ).toEqual('url(http://localhost/css/a.jpg)');
    expect(absolutifyURLs('url( )', 'http://localhost/')).toEqual('url( )');
  });
  it('leaves a url with a - in the scheme alone', () => {
    expect(
      absolutifyURLs('url(chrome-extension://abc/f.woff)', 'http://localhost/'),
    ).toEqual('url(chrome-extension://abc/f.woff)');
  });
});

describe('P20: a canvas that cannot be read does not abort the snapshot', () => {
  const page = () => {
    document.write(
      '<!DOCTYPE html><body><p id="t">kept</p><canvas id="c" width="10" height="10"></canvas><canvas id="b" class="blk" width="10" height="10"></canvas></body>',
    );
    return document;
  };
  const taint = (el: HTMLElement) => {
    (el as HTMLCanvasElement).toDataURL = vi.fn(() => {
      throw new DOMException(
        'Tainted canvases may not be exported.',
        'SecurityError',
      );
    });
    return (el as HTMLCanvasElement).toDataURL as ReturnType<typeof vi.fn>;
  };
  const find = (
    sn: serializedNodeWithId,
    tag: string,
  ): serializedElementNodeWithId[] => {
    const out: serializedElementNodeWithId[] = [];
    const walk = (n: serializedNodeWithId) => {
      if (n.type === 2 && (n as serializedElementNodeWithId).tagName === tag)
        out.push(n as serializedElementNodeWithId);
      ('childNodes' in n ? n.childNodes : []).forEach((c) => walk(c));
    };
    walk(sn);
    return out;
  };

  it('records the page without the pixels of a tainted canvas (unknown context)', () => {
    const doc = page();
    taint(doc.getElementById('c')!);
    const sn = snapshot(doc, { recordCanvas: true, blockClass: 'blk' });
    expect(sn).not.toBeNull();
    const canvases = find(sn!, 'canvas');
    expect(canvases).toHaveLength(2);
    expect(canvases[0].attributes.rr_dataURL).toBeUndefined();
    expect(JSON.stringify(sn)).toContain('kept');
  });

  it('records the page without the pixels of a tainted 2d canvas (getImageData throws)', () => {
    const doc = page();
    const c = doc.getElementById('c') as HTMLCanvasElement & {
      __context?: string;
    };
    c.__context = '2d';
    c.getContext = (() => ({
      getImageData: () => {
        throw new DOMException('tainted', 'SecurityError');
      },
    })) as never;
    const sn = snapshot(doc, { recordCanvas: true, blockClass: 'blk' });
    expect(sn).not.toBeNull();
    expect(find(sn!, 'canvas')[0].attributes.rr_dataURL).toBeUndefined();
  });

  it('does not read a blocked canvas at all', () => {
    const doc = page();
    const read = taint(doc.getElementById('b')!);
    snapshot(doc, { recordCanvas: true, blockClass: 'blk' });
    expect(read).not.toHaveBeenCalled();
  });
});

describe('canSeeIntoSrcdoc()', () => {
  const frame = (attrs: Record<string, string>, attach = true) => {
    const iframe = document.createElement('iframe');
    for (const [k, v] of Object.entries(attrs)) iframe.setAttribute(k, v);
    if (attach) document.body.append(iframe);
    return iframe;
  };
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('needs a srcdoc and a document', () => {
    expect(canSeeIntoSrcdoc(frame({ srcdoc: 'x' }))).toBe(true);
    expect(canSeeIntoSrcdoc(frame({}))).toBe(false);
    expect(canSeeIntoSrcdoc(frame({ srcdoc: 'x' }, false))).toBe(false);
  });

  it('refuses a sandbox that lacks allow-same-origin (any case, as a token)', () => {
    expect(canSeeIntoSrcdoc(frame({ srcdoc: 'x', sandbox: '' }))).toBe(false);
    expect(
      canSeeIntoSrcdoc(frame({ srcdoc: 'x', sandbox: 'allow-scripts' })),
    ).toBe(false);
    expect(
      canSeeIntoSrcdoc(frame({ srcdoc: 'x', sandbox: 'allow-same-originx' })),
    ).toBe(false);
    expect(
      canSeeIntoSrcdoc(
        frame({ srcdoc: 'x', sandbox: 'allow-scripts ALLOW-SAME-ORIGIN' }),
      ),
    ).toBe(true);
  });
});

describe('canSeeIntoSrcdoc() on a page where the document read throws (P20)', () => {
  it('answers false instead of throwing', () => {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('srcdoc', 'x');
    document.body.append(iframe);
    Object.defineProperty(iframe, 'contentDocument', {
      get() {
        throw new DOMException('blocked', 'SecurityError');
      },
    });
    expect(canSeeIntoSrcdoc(iframe)).toBe(false);
    expect(() =>
      serializeNode(iframe, { onIframeLoad: vi.fn() }),
    ).not.toThrow();
    iframe.remove();
  });
});

describe('iframe srcdoc', () => {
  const frame = (attrs: Record<string, string>) => {
    const iframe = document.createElement('iframe');
    for (const [k, v] of Object.entries(attrs)) iframe.setAttribute(k, v);
    return iframe;
  };

  it('is never recorded (P27), whether or not its document is recorded', () => {
    const iframe = frame({ srcdoc: '<p class="rr-mask">secret</p>' });
    // it has no document
    expect(
      serializeNode(iframe, { onIframeLoad: vi.fn() })!.attributes,
    ).not.toHaveProperty('srcdoc');
    // it has one, and it is asked for
    document.body.append(iframe);
    expect(
      serializeNode(iframe, { onIframeLoad: vi.fn() })!.attributes,
    ).not.toHaveProperty('srcdoc');
    // it has one, but nobody asked for it
    expect(serializeNode(iframe)!.attributes).not.toHaveProperty('srcdoc');
    iframe.remove();
  });

  it('records neither srcdoc nor src when the document it shows is recorded (#2103)', () => {
    const iframe = frame({ src: 'about:blank#a', srcdoc: 'secret' });
    document.body.append(iframe);
    const attributes = serializeNode(iframe, {
      onIframeLoad: vi.fn(),
      keepIframeSrcFn: () => true,
    })!.attributes;
    expect(attributes).not.toHaveProperty('srcdoc');
    expect(attributes).not.toHaveProperty('src');
    expect(attributes).not.toHaveProperty('rr_src');
    iframe.remove();
  });

  it('keeps a src that keepIframeSrcFn keeps, masked by maskAttributeFn (P19), next to a srcdoc it cannot record', () => {
    const iframe = frame({ src: 'about:blank#a', srcdoc: 'secret' });
    // nobody asked for its document: `onIframeLoad` is not given
    document.body.append(iframe);
    const attributes = serializeNode(iframe, {
      keepIframeSrcFn: () => true,
      maskAttributeFn: (name, value) => (name === 'src' ? '***' : value),
    })!.attributes;
    expect(attributes).not.toHaveProperty('srcdoc');
    expect(attributes.src).toBe('***');
    iframe.remove();
  });

  it('does not affect the src of other iframes', () => {
    const iframe = frame({ src: 'about:blank' });
    document.body.append(iframe);
    expect(
      serializeNode(iframe, {
        onIframeLoad: vi.fn(),
        keepIframeSrcFn: () => true,
      }),
    ).toMatchObject({ attributes: { src: 'about:blank' } });
    iframe.remove();
  });
});
