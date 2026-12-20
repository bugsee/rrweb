/**
 * @vitest-environment jsdom
 */
import { describe, it, test, expect } from 'vitest';
import {
  escapeImportStatement,
  extractFileExtension,
  fixSafariColons,
  isNodeMetaEqual,
  maskInputValue,
  resolveInputValue,
  shouldMaskInput,
  stringifyStylesheet,
} from '../src/utils';
import { NodeType } from '@rrweb/types';
import type { serializedNode, serializedNodeWithId } from '@rrweb/types';

describe('utils', () => {
  describe('isNodeMetaEqual()', () => {
    const document1: serializedNode = {
      type: NodeType.Document,
      compatMode: 'CSS1Compat',
      childNodes: [],
    };
    const document2: serializedNode = {
      type: NodeType.Document,
      compatMode: 'BackCompat',
      childNodes: [],
    };
    const documentType1: serializedNode = {
      type: NodeType.DocumentType,
      name: 'html',
      publicId: '',
      systemId: '',
    };
    const documentType2: serializedNode = {
      type: NodeType.DocumentType,
      name: 'html',
      publicId: '',
      systemId: 'http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd',
    };
    const text1: serializedNode = {
      type: NodeType.Text,
      textContent: 'Hello World',
    };
    const text2: serializedNode = {
      type: NodeType.Text,
      textContent: 'Hello world',
    };
    const comment1: serializedNode = {
      type: NodeType.Comment,
      textContent: 'Hello World',
    };
    const comment2: serializedNode = {
      type: NodeType.Comment,
      textContent: 'Hello world',
    };
    const element1: serializedNode = {
      type: NodeType.Element,
      tagName: 'div',
      attributes: {
        className: 'test',
      },
      childNodes: [],
    };
    const element2: serializedNode = {
      type: NodeType.Element,
      tagName: 'span',
      attributes: {
        'aria-label': 'Hello World',
      },
      childNodes: [],
    };
    const element3: serializedNode = {
      type: NodeType.Element,
      tagName: 'div',
      attributes: { id: 'test' },
      childNodes: [comment1 as serializedNodeWithId],
    };

    it('should return false if two nodes have different node types', () => {
      expect(
        isNodeMetaEqual(
          undefined as unknown as serializedNode,
          null as unknown as serializedNode,
        ),
      ).toBeFalsy();
      expect(isNodeMetaEqual(document1, element1)).toBeFalsy();
      expect(isNodeMetaEqual(document1, documentType1)).toBeFalsy();
      expect(isNodeMetaEqual(documentType1, element1)).toBeFalsy();
      expect(isNodeMetaEqual(text1, comment1)).toBeFalsy();
      expect(isNodeMetaEqual(text1, element1)).toBeFalsy();
      expect(isNodeMetaEqual(comment1, element1)).toBeFalsy();
    });

    it('should compare meta data of two document nodes', () => {
      expect(
        isNodeMetaEqual(document1, JSON.parse(JSON.stringify(document1))),
      ).toBeTruthy();
      expect(
        isNodeMetaEqual(JSON.parse(JSON.stringify(document2)), document2),
      ).toBeTruthy();
      expect(isNodeMetaEqual(document1, document2)).toBeFalsy();
    });

    it('should compare meta data of two documentType nodes', () => {
      expect(
        isNodeMetaEqual(
          documentType1,
          JSON.parse(JSON.stringify(documentType1)),
        ),
      ).toBeTruthy();
      expect(
        isNodeMetaEqual(
          JSON.parse(JSON.stringify(documentType2)),
          documentType2,
        ),
      ).toBeTruthy();
      expect(isNodeMetaEqual(documentType1, documentType2)).toBeFalsy();
    });

    it('should compare meta data of two text nodes', () => {
      expect(
        isNodeMetaEqual(text1, JSON.parse(JSON.stringify(text1))),
      ).toBeTruthy();
      expect(
        isNodeMetaEqual(JSON.parse(JSON.stringify(text2)), text2),
      ).toBeTruthy();
      expect(isNodeMetaEqual(text1, text2)).toBeFalsy();
    });

    it('should compare meta data of two comment nodes', () => {
      expect(
        isNodeMetaEqual(comment1, JSON.parse(JSON.stringify(comment1))),
      ).toBeTruthy();
      expect(
        isNodeMetaEqual(JSON.parse(JSON.stringify(comment2)), comment2),
      ).toBeTruthy();
      expect(isNodeMetaEqual(comment1, comment2)).toBeFalsy();
    });

    it('should compare meta data of two HTML elements', () => {
      expect(
        isNodeMetaEqual(element1, JSON.parse(JSON.stringify(element1))),
      ).toBeTruthy();
      expect(
        isNodeMetaEqual(JSON.parse(JSON.stringify(element2)), element2),
      ).toBeTruthy();
      expect(
        isNodeMetaEqual(element1, {
          ...element1,
          childNodes: [comment2 as serializedNodeWithId],
        }),
      ).toBeTruthy();
      expect(isNodeMetaEqual(element1, element2)).toBeFalsy();
      expect(isNodeMetaEqual(element1, element3)).toBeFalsy();
      expect(isNodeMetaEqual(element2, element3)).toBeFalsy();
    });
  });
  describe('extractFileExtension', () => {
    test('absolute path', () => {
      const path = 'https://example.com/styles/main.css';
      const extension = extractFileExtension(path);
      expect(extension).toBe('css');
    });

    test('relative path', () => {
      const path = 'styles/main.css';
      const baseURL = 'https://example.com/';
      const extension = extractFileExtension(path, baseURL);
      expect(extension).toBe('css');
    });

    test('path with search parameters', () => {
      const path = 'https://example.com/scripts/app.js?version=1.0';
      const extension = extractFileExtension(path);
      expect(extension).toBe('js');
    });

    test('path with fragment', () => {
      const path = 'https://example.com/styles/main.css#section1';
      const extension = extractFileExtension(path);
      expect(extension).toBe('css');
    });

    test('path with search parameters and fragment', () => {
      const path = 'https://example.com/scripts/app.js?version=1.0#section1';
      const extension = extractFileExtension(path);
      expect(extension).toBe('js');
    });

    test('path without extension', () => {
      const path = 'https://example.com/path/to/directory/';
      const extension = extractFileExtension(path);
      expect(extension).toBeNull();
    });

    test('invalid URL', () => {
      const path = '!@#$%^&*()';
      const baseURL = 'invalid';
      const extension = extractFileExtension(path, baseURL);
      expect(extension).toBeNull();
    });

    test('path with multiple dots', () => {
      const path = 'https://example.com/scripts/app.min.js?version=1.0';
      const extension = extractFileExtension(path);
      expect(extension).toBe('js');
    });
  });

  describe('escapeImportStatement', () => {
    it('parses imports with quotes correctly', () => {
      const out1 = escapeImportStatement({
        cssText: `@import url("/foo.css;900;800"");`,
        href: '/foo.css;900;800"',
        media: {
          length: 0,
        },
        layerName: null,
        supportsText: null,
      } as unknown as CSSImportRule);
      expect(out1).toEqual(`@import url("/foo.css;900;800\\"");`);

      const out2 = escapeImportStatement({
        cssText: `@import url("/foo.css;900;800"") supports(display: flex);`,
        href: '/foo.css;900;800"',
        media: {
          length: 0,
        },
        layerName: null,
        supportsText: 'display: flex',
      } as unknown as CSSImportRule);
      expect(out2).toEqual(
        `@import url("/foo.css;900;800\\"") supports(display: flex);`,
      );

      const out3 = escapeImportStatement({
        cssText: `@import url("/foo.css;900;800"");`,
        href: '/foo.css;900;800"',
        media: {
          length: 1,
          mediaText: 'print, screen',
        },
        layerName: null,
        supportsText: null,
      } as unknown as CSSImportRule);
      expect(out3).toEqual(`@import url("/foo.css;900;800\\"") print, screen;`);

      const out4 = escapeImportStatement({
        cssText: `@import url("/foo.css;900;800"") layer(layer-1);`,
        href: '/foo.css;900;800"',
        media: {
          length: 0,
        },
        layerName: 'layer-1',
        supportsText: null,
      } as unknown as CSSImportRule);
      expect(out4).toEqual(
        `@import url("/foo.css;900;800\\"") layer(layer-1);`,
      );

      const out5 = escapeImportStatement({
        cssText: `@import url("/foo.css;900;800"") layer;`,
        href: '/foo.css;900;800"',
        media: {
          length: 0,
        },
        layerName: '',
        supportsText: null,
      } as unknown as CSSImportRule);
      expect(out5).toEqual(`@import url("/foo.css;900;800\\"") layer;`);
    });
  });
  describe('fixSafariColons', () => {
    it('parses : in attribute selectors correctly', () => {
      const out1 = fixSafariColons('[data-foo] { color: red; }');
      expect(out1).toEqual('[data-foo] { color: red; }');

      const out2 = fixSafariColons('[data-foo:other] { color: red; }');
      expect(out2).toEqual('[data-foo\\:other] { color: red; }');

      const out3 = fixSafariColons('[data-aa\\:other] { color: red; }');
      expect(out3).toEqual('[data-aa\\:other] { color: red; }');
    });
  });

  describe('stringifyStylesheet', () => {
    it('returns null if rules are missing', () => {
      const mockSheet = {
        rules: null,
        cssRules: null,
      } as unknown as CSSStyleSheet;
      expect(stringifyStylesheet(mockSheet)).toBeNull();
    });

    it('stringifies rules using .cssRules if .rules is missing', () => {
      const mockRule1 = { cssText: 'div { margin: 0; }' } as CSSRule;
      const mockSheet = {
        cssRules: [mockRule1],
        href: 'https://example.com/main.css',
      } as unknown as CSSStyleSheet;
      expect(stringifyStylesheet(mockSheet)).toBe('div { margin: 0; }');
    });

    it('keeps an @import whose styleSheet is null (not loaded), relative to its own sheet', () => {
      const importRule = {
        cssText: '@import url(a.css);',
        styleSheet: null,
        href: 'a.css',
        media: { length: 0 },
      } as unknown as CSSRule;
      const styleRule = { cssText: 'p { color: red; }' } as CSSRule;
      const mockSheet = {
        cssRules: [importRule, styleRule],
        href: 'https://example.com/css/main.css',
      } as unknown as CSSStyleSheet;
      expect(stringifyStylesheet(mockSheet)).toBe(
        '@import url(https://example.com/css/a.css);p { color: red; }',
      );
    });

    it('serializes a rule with `all` from its declarations, not from the expansion in cssText', () => {
      const declarations = [
        ['all', 'unset', 'important'],
        ['padding-top', '1px', ''],
      ];
      const style = Object.assign(
        declarations.map(([p]) => p),
        {
          getPropertyValue: (p: string) =>
            declarations.find(([n]) => n === p)![1],
          getPropertyPriority: (p: string) =>
            declarations.find(([n]) => n === p)![2],
        },
      );
      const rule = {
        selectorText: '.b',
        cssText: '.b { color: unset !important; font: unset !important; }',
        cssRules: [],
        style,
      } as unknown as CSSRule;
      const sheet = {
        cssRules: [rule],
        href: null,
      } as unknown as CSSStyleSheet;
      expect(stringifyStylesheet(sheet)).toBe(
        '.b { all:unset !important;padding-top:1px; }',
      );
    });

    it('rebuilds a rule with `all` nested in a grouping rule, and keeps the parent when nothing changed (P28)', () => {
      const declarations = [
        ['all', 'unset', ''],
        ['padding-top', '1px', ''],
      ];
      const style = Object.assign(
        declarations.map(([p]) => p),
        {
          getPropertyValue: (p: string) =>
            declarations.find(([n]) => n === p)![1],
          getPropertyPriority: () => '',
        },
      );
      const inner = {
        selectorText: '.b',
        cssText: '.b { color: unset; font: unset; -webkit-locale: unset; }',
        cssRules: [],
        style,
      } as unknown as CSSRule;
      const plain = {
        selectorText: '.p',
        cssText: '.p { color: red; }',
        cssRules: [],
        style: Object.assign([], { getPropertyValue: () => '' }),
      } as unknown as CSSRule;
      const media = {
        cssText:
          '@media (min-width: 1px) { .b { color: unset; font: unset; -webkit-locale: unset; } .p { color: red; } }',
        cssRules: [inner, plain],
      } as unknown as CSSRule;
      const quiet = {
        cssText: '@media print { .p { color: unset; } }',
        cssRules: [plain],
      } as unknown as CSSRule;
      expect(
        stringifyStylesheet({
          cssRules: [media, quiet],
          href: null,
        } as unknown as CSSStyleSheet),
      ).toBe(
        '@media (min-width: 1px) { .b { all:unset;padding-top:1px; } .p { color: red; } }@media print { .p { color: unset; } }',
      );
    });

    it('does not walk the rules nested in a grouping rule with no `all` expansion (P28)', () => {
      let reads = 0;
      const media = {
        cssText: '@media print { .p { color: inherit; } }',
        get cssRules() {
          reads++;
          return [];
        },
      } as unknown as CSSRule;
      expect(
        stringifyStylesheet({
          cssRules: [media],
          href: null,
        } as unknown as CSSStyleSheet),
      ).toBe('@media print { .p { color: inherit; } }');
      expect(reads).toBe(0);
    });

    it('keeps cssText when `all` is unreadable and -webkit-locale holds a value of the author', () => {
      const declarations = [
        ['all', '', ''],
        ['-webkit-locale', '"tr"', ''],
      ];
      const style = Object.assign(
        declarations.map(([p]) => p),
        {
          getPropertyValue: (p: string) =>
            declarations.find(([n]) => n === p)![1],
          getPropertyPriority: () => '',
        },
      );
      const rule = {
        selectorText: '.e',
        cssText: '.e { color: unset; }',
        cssRules: [],
        style,
      } as unknown as CSSRule;
      expect(
        stringifyStylesheet({
          cssRules: [rule],
          href: null,
        } as unknown as CSSStyleSheet),
      ).toBe('.e { color: unset; }');
      declarations[1][1] = 'unset';
      expect(
        stringifyStylesheet({
          cssRules: [rule],
          href: null,
        } as unknown as CSSStyleSheet),
      ).toBe('.e { all:unset;-webkit-locale:unset; }');
    });

    it('uses ownerNode.baseURI for inline styles', () => {
      const mockFontFaceRule = {
        cssText: `
          @font-face {
            font-family: 'MockFont';
            src: url('../fonts/mockfont.woff2') format('woff2');
            font-weight: normal;
            font-style: normal;
          }
        `,
      } as CSSRule;
      const mockOwnerNode = {
        baseURI: 'https://example.com/fonts/',
      } as unknown as Node;
      const mockSheet = {
        cssRules: [mockFontFaceRule],
        href: null,
        ownerNode: mockOwnerNode,
      } as unknown as CSSStyleSheet;
      expect(
        stringifyStylesheet(mockSheet)?.replace(/\s+/g, ' ').trim(),
      ).toEqual(
        "@font-face { font-family: 'MockFont'; src: url('https://example.com/fonts/mockfont.woff2') format('woff2'); font-weight: normal; font-style: normal; }",
      );
    });
  });

  // Privacy hard-floor: sensitive inputs are masked even when global input-masking is off, plus
  // OPTION→SELECT and untyped-input→text.
  describe('maskInputValue — sensitive-input hard-floor', () => {
    const el = () => document.createElement('input') as HTMLElement;

    it('ALWAYS masks type=password even when maskInputOptions is empty (global masking off)', () => {
      expect(
        maskInputValue({
          element: el(),
          maskInputOptions: {},
          tagName: 'INPUT',
          type: 'password',
          value: 'hunter2',
        }),
      ).toBe('*******');
    });

    it('masks password regardless of casing of the type attribute', () => {
      expect(
        maskInputValue({
          element: el(),
          maskInputOptions: {},
          tagName: 'INPUT',
          type: 'PASSWORD',
          value: 'abcd',
        }),
      ).toBe('****');
    });

    it('masks an OPTION using the SELECT masking option', () => {
      expect(
        maskInputValue({
          element: el(),
          maskInputOptions: { select: true },
          tagName: 'OPTION',
          type: null,
          value: 'Male',
        }),
      ).toBe('***'); // a fixed token: its length would tell the choice
    });

    it('treats an untyped <input> as text (masks when the text option is on)', () => {
      expect(
        maskInputValue({
          element: el(),
          maskInputOptions: { text: true },
          tagName: 'INPUT',
          type: null,
          value: 'hello',
        }),
      ).toBe('*****');
    });

    it('does NOT mask a non-sensitive input when no option applies (fail-open path preserved)', () => {
      expect(
        maskInputValue({
          element: el(),
          maskInputOptions: {},
          tagName: 'INPUT',
          type: 'text',
          value: 'hello',
        }),
      ).toBe('hello');
    });

    it('still honours an explicit maskInputOptions match (regression)', () => {
      expect(
        maskInputValue({
          element: el(),
          maskInputOptions: { text: true },
          tagName: 'INPUT',
          type: 'text',
          value: 'hello',
        }),
      ).toBe('*****');
    });
  });

  // Privacy hard-floor: inputs whose `autocomplete` marks them as credit-card / password /
  // one-time-code fields are always masked, no matter the type or the configured options.
  describe('maskInputValue — sensitive autocomplete hard-mask', () => {
    const withAutocomplete = (value: string): HTMLElement => {
      const input = document.createElement('input');
      input.setAttribute('autocomplete', value);
      return input;
    };

    it.each([
      'cc-number',
      'cc-exp',
      'cc-exp-month',
      'cc-exp-year',
      'cc-csc',
      'current-password',
      'new-password',
      'one-time-code',
    ])('masks a text input with autocomplete="%s"', (autocomplete) => {
      expect(
        maskInputValue({
          element: withAutocomplete(autocomplete),
          maskInputOptions: {},
          tagName: 'INPUT',
          type: 'text',
          value: '4242',
        }),
      ).toBe('****');
    });

    it('is case-insensitive on the autocomplete value', () => {
      expect(
        shouldMaskInput({
          maskInputOptions: {},
          tagName: 'INPUT',
          type: 'text',
          element: withAutocomplete('CC-Number'),
        }),
      ).toBe(true);
    });

    it('does NOT mask a non-sensitive autocomplete (e.g. name)', () => {
      expect(
        maskInputValue({
          element: withAutocomplete('name'),
          maskInputOptions: {},
          tagName: 'INPUT',
          type: 'text',
          value: 'Ada',
        }),
      ).toBe('Ada');
    });

    it('still masks when no element is provided but options apply (regression)', () => {
      expect(
        shouldMaskInput({
          maskInputOptions: { text: true },
          tagName: 'INPUT',
          type: 'text',
        }),
      ).toBe(true);
    });
  });

  // ONE resolution for an input's value, used by every recording path — the full snapshot, the live
  // input observer and both mutation paths. The fork's `unmaskInputSelector` used to be honoured by the
  // snapshot alone, so a value typed while recording stayed masked; and there it short-circuited the
  // whole masking call, so an unmask mark on a password field would have exposed it.
  describe('resolveInputValue()', () => {
    const input = (attrs: Record<string, string>): HTMLInputElement => {
      const el = document.createElement('input');
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    };
    const resolve = (
      el: HTMLInputElement,
      opts: { maskAll?: boolean; unmask?: string | null } = {},
    ) =>
      resolveInputValue({
        element: el,
        maskInputOptions: opts.maskAll
          ? { text: true, password: true }
          : { password: true },
        tagName: el.tagName,
        type: el.getAttribute('type'),
        value: 'secret',
        maskInputFn: undefined,
        unmaskInputSelector: opts.unmask ?? null,
      });

    it('keeps the real value of an input matching unmaskInputSelector', () => {
      expect(
        resolve(input({ type: 'text', class: 'bugsee-unmask' }), {
          maskAll: true,
          unmask: '.bugsee-unmask',
        }),
      ).toBe('secret');
    });

    it('masks an input that does not match', () => {
      expect(
        resolve(input({ type: 'text' }), {
          maskAll: true,
          unmask: '.bugsee-unmask',
        }),
      ).toBe('******');
    });

    it('masks as before when no unmask selector is given', () => {
      expect(
        resolve(input({ type: 'text', class: 'bugsee-unmask' }), {
          maskAll: true,
        }),
      ).toBe('******');
    });

    it('leaves an unmasked-by-options input alone, with or without a selector', () => {
      expect(resolve(input({ type: 'text' }))).toBe('secret');
      expect(
        resolve(input({ type: 'text', class: 'x' }), {
          unmask: '.bugsee-unmask',
        }),
      ).toBe('secret');
    });

    it.each([
      ['a password field', { type: 'password' }],
      [
        'a credit-card autocomplete field',
        { type: 'text', autocomplete: 'cc-number' },
      ],
      [
        'a one-time-code autocomplete field',
        { type: 'text', autocomplete: 'one-time-code' },
      ],
    ])(
      'never un-masks %s, even when it matches the unmask selector',
      (_label, attrs) => {
        const el = input({ ...attrs, class: 'bugsee-unmask' });
        expect(resolve(el, { maskAll: true, unmask: '.bugsee-unmask' })).toBe(
          '******',
        );
        expect(resolve(el, { maskAll: false, unmask: '.bugsee-unmask' })).toBe(
          '******',
        );
      },
    );

    it('fails closed when the unmask selector is invalid', () => {
      expect(
        resolve(input({ type: 'text', class: 'bugsee-unmask' }), {
          maskAll: true,
          unmask: '[[bad',
        }),
      ).toBe('******');
    });
  });
});
