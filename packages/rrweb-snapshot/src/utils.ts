/**
 * Legacy shared utility module.
 *
 * This file currently contains helpers used by both snapshot and rebuild paths
 * and is also part of the public API surface, re-exported from index.ts.
 *
 * Migration intent:
 * - snapshot.ts should consume snapshot-domain helpers via snapshot-utils.ts
 * - rebuild.ts should consume rebuild-domain helpers via rebuild-utils.ts
 * - when safe, split internals into snapshot-only / rebuild-only / shared
 *   modules while keeping this module as a compatibility shim for external users
 */
import type {
  idNodeMap,
  MaskInputFn,
  MaskAttributeFn,
  MaskInputOptions,
  nodeMetaMap,
} from './types';

import { NodeType } from '@rrweb/types';
import type {
  IMirror,
  serializedNodeWithId,
  serializedNode,
  documentNode,
  documentTypeNode,
  textNode,
  elementNode,
} from '@rrweb/types';
import dom, { arrayFrom } from '@rrweb/utils';

export function isElement(n: Node): n is Element {
  return n.nodeType === n.ELEMENT_NODE;
}

export function isShadowRoot(n: Node): n is ShadowRoot {
  const hostEl: Element | null =
    // anchor and textarea elements also have a `host` property
    // but only shadow roots have a `mode` property
    (n && 'host' in n && 'mode' in n && dom.host(n as ShadowRoot)) || null;
  return Boolean(
    hostEl && 'shadowRoot' in hostEl && dom.shadowRoot(hostEl) === n,
  );
}

/**
 * To fix the issue https://github.com/rrweb-io/rrweb/issues/933.
 * Some websites use polyfilled shadow dom and this function is used to detect this situation.
 */
export function isNativeShadowDom(shadowRoot: ShadowRoot): boolean {
  return Object.prototype.toString.call(shadowRoot) === '[object ShadowRoot]';
}

/**
 * Browsers sometimes destructively modify the css rules they receive.
 * This function tries to rectify the modifications the browser made to make it more cross platform compatible.
 * @param cssText - output of `CSSStyleRule.cssText`
 * @returns `cssText` with browser inconsistencies fixed.
 */
function fixBrowserCompatibilityIssuesInCSS(cssText: string): string {
  /**
   * Chrome outputs `-webkit-background-clip` as `background-clip` in `CSSStyleRule.cssText`.
   * But then Chrome ignores `background-clip` as css input.
   * Re-introduce `-webkit-background-clip` to fix this issue.
   */
  if (
    cssText.includes(' background-clip: text;') &&
    !cssText.includes(' -webkit-background-clip: text;')
  ) {
    cssText = cssText.replace(
      /\sbackground-clip:\s*text;/g,
      ' -webkit-background-clip: text; background-clip: text;',
    );
  }
  return cssText;
}

// Remove this declaration once typescript has added `CSSImportRule.supportsText` to the lib.
declare interface CSSImportRule extends CSSRule {
  readonly href: string;
  readonly layerName: string | null;
  readonly media: MediaList;
  readonly styleSheet: CSSStyleSheet;
  /**
   * experimental API, currently only supported in firefox
   * https://developer.mozilla.org/en-US/docs/Web/API/CSSImportRule/supportsText
   */
  readonly supportsText?: string | null;
}

/**
 * Browsers sometimes incorrectly escape `@import` on `.cssText` statements.
 * This function tries to correct the escaping.
 * more info: https://bugs.chromium.org/p/chromium/issues/detail?id=1472259
 * @param cssImportRule
 * @returns `cssText` with browser inconsistencies fixed, or null if not applicable.
 */
export function escapeImportStatement(rule: CSSImportRule): string {
  const { cssText } = rule;
  if (cssText.split('"').length < 3) return cssText;

  const statement = ['@import', `url(${JSON.stringify(rule.href)})`];
  if (rule.layerName === '') {
    statement.push(`layer`);
  } else if (rule.layerName) {
    statement.push(`layer(${rule.layerName})`);
  }
  if (rule.supportsText) {
    statement.push(`supports(${rule.supportsText})`);
  }
  if (rule.media.length) {
    statement.push(rule.media.mediaText);
  }
  return statement.join(' ') + ';';
}

/*
 * serialize the css rules from the .sheet property
 * for <link rel="stylesheet"> elements, this is the only way of getting the rules without a FETCH
 * for <style> elements, this is less preferable to looking at childNodes[0].textContent
 * (which will include vendor prefixed rules which may not be used or visible to the recorded browser,
 * but which might be needed by the replayer browser)
 * however, at snapshot time, we don't know whether the style element has suffered
 * any programmatic manipulation prior to the snapshot, in which case the .sheet would be more up to date
 */
export function stringifyStylesheet(s: CSSStyleSheet): string | null {
  try {
    const rules = s.rules || s.cssRules;
    if (!rules) {
      return null;
    }
    let sheetHref = s.href;
    if (!sheetHref && s.ownerNode) {
      // an inline <style> element
      sheetHref = s.ownerNode.baseURI;
    }
    const stringifiedRules = arrayFrom(rules, (rule: CSSRule) =>
      stringifyRule(rule, sheetHref),
    ).join('');
    return fixBrowserCompatibilityIssuesInCSS(stringifiedRules);
  } catch (error) {
    return null;
  }
}

export function stringifyRule(rule: CSSRule, sheetHref: string | null): string {
  if (isCSSImportRule(rule)) {
    let importStringified;
    try {
      importStringified =
        // for same-origin stylesheets,
        // we can access the imported stylesheet rules directly
        stringifyStylesheet(rule.styleSheet) ||
        // work around browser issues with the raw string `@import url(...)` statement
        escapeImportStatement(rule);
    } catch (error) {
      importStringified = rule.cssText;
    }
    // `styleSheet` is null while the import is not loaded (or when it failed): the url is relative to this sheet
    const importedHref = rule.styleSheet ? rule.styleSheet.href : sheetHref;
    if (importedHref) {
      // url()s within the imported stylesheet are relative to _that_ sheet's href
      return absolutifyURLs(importStringified, importedHref);
    }
    return importStringified;
  } else {
    let ruleStringified = rule.cssText;
    if (isCSSStyleRule(rule) && hasAllProperty(rule, ruleStringified)) {
      ruleStringified = stringifyStyleRuleDeclarations(rule) || ruleStringified;
    } else if (
      !isCSSStyleRule(rule) &&
      ruleStringified.includes('-webkit-locale')
    ) {
      // a nested `all` is expanded in a grouping rule (with `-webkit-locale`)
      ruleStringified = stringifyGroupingRule(rule, ruleStringified);
    }
    if (isCSSStyleRule(rule) && rule.selectorText.includes(':')) {
      // Safari does not escape selectors with : properly
      // see https://bugs.webkit.org/show_bug.cgi?id=184604
      ruleStringified = fixSafariColons(ruleStringified);
    }
    if (sheetHref) {
      return absolutifyURLs(ruleStringified, sheetHref);
    }
    return ruleStringified;
  }
}

/** The nested rules with `all` of a grouping rule rebuilt in its `cssText`, which is kept when none is. */
function stringifyGroupingRule(rule: CSSRule, cssText: string): string {
  try {
    const children = (rule as CSSGroupingRule).cssRules;
    if (!children) return cssText;
    let out = '';
    let pos = 0;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const text = child.cssText;
      let rebuilt = text;
      if (isCSSStyleRule(child)) {
        if (hasAllProperty(child, text))
          rebuilt = stringifyStyleRuleDeclarations(child) || text;
      } else if (text.includes('-webkit-locale')) {
        rebuilt = stringifyGroupingRule(child, text);
      }
      if (rebuilt === text) continue;
      const at = cssText.indexOf(text, pos);
      if (at < 0) return cssText;
      out += cssText.slice(pos, at) + rebuilt;
      pos = at + text.length;
    }
    return pos ? out + cssText.slice(pos) : cssText;
  } catch (e) {
    return cssText;
  }
}

function hasAllProperty(rule: CSSStyleRule, cssText: string): boolean {
  try {
    // `all` takes a CSS-wide keyword only (cheap to rule out before the declarations are read); a nested rule is
    // only in `cssText`. The property is listed in `style` (its value reads as '' in some Chrome versions).
    if (
      !(
        cssText.includes('unset') ||
        cssText.includes('initial') ||
        cssText.includes('inherit') ||
        cssText.includes('revert')
      ) ||
      (rule.cssRules && rule.cssRules.length)
    )
      return false;
    const style = rule.style;
    for (let i = 0; i < style.length; i++) if (style[i] === 'all') return true;
    return false;
  } catch (e) {
    return false;
  }
}

/**
 * Chrome expands `all: unset` into the longhands in `cssText`, in the order of the longhand list, so they override
 * the declarations written after `all` (crbug 41416124). The declarations as the author wrote them are in `style`.
 */
function stringifyStyleRuleDeclarations(rule: CSSStyleRule): string | null {
  const style = rule.style;
  let declarations = '';
  for (let i = 0; i < style.length; i++) {
    const property = style[i];
    let value = style.getPropertyValue(property);
    // newer Chrome reads `all` as '' (it lists it, but not its value): the keyword is also the value of a longhand it
    // sets that no author writes
    if (property === 'all' && !value) {
      value = style.getPropertyValue('-webkit-locale');
      // an author may set that property too (`-webkit-locale: "tr"`): only a keyword is the value of `all`
      if (!/^(?:initial|inherit|unset|revert|revert-layer)$/.test(value))
        return null;
    }
    if (!value) return null; // not readable: `cssText` stays
    const important = style.getPropertyPriority(property);
    declarations += `${property}:${value}${important ? ' !important' : ''};`;
  }
  return `${rule.selectorText} { ${declarations} }`;
}

export function fixSafariColons(cssStringified: string): string {
  // Replace e.g. [aa:bb] with [aa\\:bb]
  const regex = /(\[(?:[\w-]+)[^\\])(:(?:[\w-]+)\])/gm;
  return cssStringified.replace(regex, '$1\\$2');
}

export function isCSSImportRule(rule: CSSRule): rule is CSSImportRule {
  return 'styleSheet' in rule;
}

export function isCSSStyleRule(rule: CSSRule): rule is CSSStyleRule {
  return 'selectorText' in rule;
}

export class Mirror implements IMirror<Node> {
  private idNodeMap: idNodeMap = new Map();
  private nodeMetaMap: nodeMetaMap = new WeakMap();

  getId(n: Node | undefined | null): number {
    if (!n) return -1;

    const id = this.getMeta(n)?.id;

    // if n is not a serialized Node, use -1 as its id.
    return id ?? -1;
  }

  getNode(id: number): Node | null {
    return this.idNodeMap.get(id) || null;
  }

  getIds(): number[] {
    return arrayFrom(this.idNodeMap.keys());
  }

  getMeta(n: Node): serializedNodeWithId | null {
    return this.nodeMetaMap.get(n) || null;
  }

  // removes the node from idNodeMap
  // doesn't remove the node from nodeMetaMap
  removeNodeFromMap(n: Node) {
    const id = this.getId(n);
    this.idNodeMap.delete(id);

    if (n.childNodes) {
      n.childNodes.forEach((childNode) =>
        this.removeNodeFromMap(childNode as unknown as Node),
      );
    }

    const shadowRoot = dom.shadowRoot(n);
    if (shadowRoot) {
      this.removeNodeFromMap(shadowRoot);
    }
  }
  has(id: number): boolean {
    return this.idNodeMap.has(id);
  }

  hasNode(node: Node): boolean {
    return this.nodeMetaMap.has(node);
  }

  add(n: Node, meta: serializedNodeWithId) {
    const id = meta.id;
    this.idNodeMap.set(id, n);
    this.nodeMetaMap.set(n, meta);
  }

  replace(id: number, n: Node) {
    const oldNode = this.getNode(id);
    if (oldNode) {
      const meta = this.nodeMetaMap.get(oldNode);
      if (meta) this.nodeMetaMap.set(n, meta);
    }
    this.idNodeMap.set(id, n);
  }

  reset() {
    this.idNodeMap = new Map();
    this.nodeMetaMap = new WeakMap();
  }
}

export function createMirror(): Mirror {
  return new Mirror();
}

/**
 * `autocomplete` values that mark an input as carrying credit-card, password or one-time-code
 * data. Such fields are always masked, regardless of type or the configured options.
 */
const SENSITIVE_AUTOCOMPLETE = new Set([
  'current-password',
  'new-password',
  'cc-number',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
  'cc-csc',
  'one-time-code',
]);

/** `autocomplete` is a token list (`billing cc-number`): any sensitive token counts. */
function hasSensitiveAutocomplete(element: HTMLElement | undefined): boolean {
  const autocomplete = element?.getAttribute('autocomplete');
  if (!autocomplete) return false;
  for (const token of toLowerCase(autocomplete).split(/\s+/)) {
    if (token && SENSITIVE_AUTOCOMPLETE.has(token)) return true;
  }
  return false;
}

/**
 * Decide whether an input's value must be masked. Adds a privacy hard-floor on top of the
 * `maskInputOptions` lookup so sensitive inputs are masked even when global input-masking is off:
 *  - `type=password` is ALWAYS masked (never unmaskable);
 *  - an input whose `autocomplete` marks it as a credit-card / password / OTP field is always masked;
 *  - an `<option>` is masked according to its `<select>` option;
 *  - an `<input>` with no `type` defaults to the `text` option.
 */
export function shouldMaskInput({
  maskInputOptions,
  tagName,
  type,
  element,
}: {
  maskInputOptions: MaskInputOptions;
  tagName: string;
  type: string | null;
  element?: HTMLElement;
}): boolean {
  // An <option>'s masking follows its containing <select>.
  const effectiveTag =
    tagName.toUpperCase() === 'OPTION' ? 'SELECT' : tagName.toUpperCase();
  const actualType = type && toLowerCase(type);
  return Boolean(
    maskInputOptions[effectiveTag.toLowerCase() as keyof MaskInputOptions] ||
      (actualType && maskInputOptions[actualType as keyof MaskInputOptions]) ||
      // Hard-floor: passwords are always masked, regardless of the configured options.
      actualType === 'password' ||
      // Hard-floor: credit-card / password / one-time-code autocomplete fields are always masked.
      hasSensitiveAutocomplete(element) ||
      // Inputs without an explicit type behave like `type="text"`.
      (effectiveTag === 'INPUT' && !actualType && maskInputOptions['text']),
  );
}

/**
 * What a masked `<select>` value (and an option's value) is recorded as, whatever its length. `maskInputFn` is not
 * consulted for them: a function's result may carry the length of the choice (`**` is "no" among yes/no).
 */
export const MASKED_CHOICE = '***';

export function maskInputValue({
  element,
  maskInputOptions,
  tagName,
  type,
  value,
  maskInputFn,
  inMaskRegion,
}: {
  element: HTMLElement;
  maskInputOptions: MaskInputOptions;
  tagName: string;
  type: string | null;
  value: string | null;
  maskInputFn?: MaskInputFn;
  inMaskRegion?: () => boolean;
}): string {
  let text = value || '';

  if (
    shouldMaskInput({ maskInputOptions, tagName, type, element }) ||
    (text && inMaskRegion?.())
  ) {
    if (/^(select|option)$/i.test(tagName)) {
      // a choice masked to its length still tells (`**` is "no" among yes/no): a fixed token
      text = text && MASKED_CHOICE;
    } else if (maskInputFn) {
      text = maskInputFn(text, element);
    } else {
      text = '*'.repeat(text.length);
    }
  }
  return text;
}

/**
 * Whether an option's `selected` and `value` must not be recorded: the choice of a masked (or region) select is its
 * value. A select that `unmaskInputSelector` opens (never a sensitive one) keeps its options, as it keeps its own
 * value. An option with no `<select>` (a `<datalist>` suggestion) is author data: only a region masks it.
 */
export function shouldMaskOptionSelection({
  option,
  maskInputOptions,
  inMaskRegion,
  unmaskInputSelector,
}: {
  option: HTMLElement;
  maskInputOptions: MaskInputOptions;
  inMaskRegion?: () => boolean;
  unmaskInputSelector?: string | null;
}): boolean {
  const select = option.closest('select');
  if (
    select &&
    unmaskInputSelector &&
    !isSensitiveInput(select, null) &&
    // (a selector that throws is no match: masked)
    (() => {
      try {
        return select.matches(unmaskInputSelector);
      } catch {
        return false;
      }
    })()
  )
    return false;
  return (
    (!!select &&
      shouldMaskInput({
        maskInputOptions,
        tagName: 'SELECT',
        type: null,
        element: select,
      })) ||
    !!inMaskRegion?.()
  );
}

/**
 * Is this input sensitive by the hard floor — a password, or an `autocomplete` that marks a credit card,
 * password or one-time code? Such a value is masked no matter what any option or unmask mark says.
 */
function isSensitiveInput(element: HTMLElement, type: string | null): boolean {
  if (type && toLowerCase(type) === 'password') return true;
  return hasSensitiveAutocomplete(element);
}

/**
 * The ONE resolution of an input's recorded value, shared by every recording path: the full snapshot, the
 * live input observer and the mutation observer's value paths.
 *
 * An input matching `unmaskInputSelector` keeps its real value — EXCEPT a sensitive input, which the hard
 * floor masks first, so an unmask mark on a password or card field can never expose it. A selector that
 * throws counts as no match: masked, never leaked. Otherwise the value is masked exactly as
 * `maskInputValue` decides.
 *
 * Before this, the snapshot alone honoured the unmask selector (a value typed while recording stayed
 * masked) and there it short-circuited the whole masking call, hard floor included.
 */
export function resolveInputValue({
  element,
  maskInputOptions,
  tagName,
  type,
  value,
  maskInputFn,
  unmaskInputSelector,
  inMaskRegion,
  maskAttributeFn,
}: {
  element: HTMLElement;
  maskInputOptions: MaskInputOptions;
  tagName: string;
  type: string | null;
  value: string | null;
  maskInputFn?: MaskInputFn;
  unmaskInputSelector?: string | null;
  /** Is the input in a text-mask region? Asked only when the options do not mask it and it has a value. */
  inMaskRegion?: () => boolean;
  /**
   * The attribute rule for `value`, applied last. For the `value` ATTRIBUTE of a radio or checkbox only: a rule
   * written for attributes (the SDK's stars everything but an allowlist, `value` included) must not redact what the
   * user typed, or `unmaskInputSelector` and `maskAllInputs: false` stop working.
   */
  maskAttributeFn?: MaskAttributeFn;
}): string {
  let text: string | undefined;
  if (unmaskInputSelector && !isSensitiveInput(element, type)) {
    let unmasked = false;
    try {
      unmasked = element.matches(unmaskInputSelector);
    } catch {
      unmasked = false;
    }
    if (unmasked) text = value || '';
  }
  if (text === undefined) {
    text = maskInputValue({
      element,
      maskInputOptions,
      tagName,
      type,
      value,
      maskInputFn,
      inMaskRegion,
    });
  }
  if (maskAttributeFn && text) {
    text = maskAttributeFn('value', text, element) ?? '';
  }
  return text;
}

export function toLowerCase<T extends string>(str: T): Lowercase<T> {
  return str.toLowerCase() as unknown as Lowercase<T>;
}

const ORIGINAL_ATTRIBUTE_NAME = '__rrweb_original__';
type PatchedGetImageData = {
  [ORIGINAL_ATTRIBUTE_NAME]: CanvasImageData['getImageData'];
} & CanvasImageData['getImageData'];

export function is2DCanvasBlank(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext('2d');
  if (!ctx) return true;

  const chunkSize = 50;

  // get chunks of the canvas and check if it is blank
  for (let x = 0; x < canvas.width; x += chunkSize) {
    for (let y = 0; y < canvas.height; y += chunkSize) {
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const getImageData = ctx.getImageData as PatchedGetImageData;
      const originalGetImageData =
        ORIGINAL_ATTRIBUTE_NAME in getImageData
          ? getImageData[ORIGINAL_ATTRIBUTE_NAME]
          : getImageData;
      // by getting the canvas in chunks we avoid an expensive
      // `getImageData` call that retrieves everything
      // even if we can already tell from the first chunk(s) that
      // the canvas isn't blank
      const pixelBuffer = new Uint32Array(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access
        originalGetImageData.call(
          ctx,
          x,
          y,
          Math.min(chunkSize, canvas.width - x),
          Math.min(chunkSize, canvas.height - y),
        ).data.buffer,
      );
      if (pixelBuffer.some((pixel) => pixel !== 0)) return false;
    }
  }
  return true;
}

export function isNodeMetaEqual(a: serializedNode, b: serializedNode): boolean {
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === NodeType.Document)
    return a.compatMode === (b as documentNode).compatMode;
  else if (a.type === NodeType.DocumentType)
    return (
      a.name === (b as documentTypeNode).name &&
      a.publicId === (b as documentTypeNode).publicId &&
      a.systemId === (b as documentTypeNode).systemId
    );
  else if (
    a.type === NodeType.Comment ||
    a.type === NodeType.Text ||
    a.type === NodeType.CDATA
  )
    return a.textContent === (b as textNode).textContent;
  else if (a.type === NodeType.Element)
    return (
      a.tagName === (b as elementNode).tagName &&
      JSON.stringify(a.attributes) ===
        JSON.stringify((b as elementNode).attributes) &&
      a.isSVG === (b as elementNode).isSVG &&
      a.needBlock === (b as elementNode).needBlock
    );
  return false;
}

/**
 * Whether an iframe has `srcdoc` that we can see into, and so record as a document.
 * An empty iframe can still be visible when `sandbox` was only just added.
 */
export function canSeeIntoSrcdoc(iframe: HTMLIFrameElement): boolean {
  return (
    iframe.hasAttribute('srcdoc') &&
    !!contentDocumentOf(iframe) &&
    !iframe.matches('[sandbox]:not([sandbox~="allow-same-origin" i])')
  );
}

/**
 * Get the type of an input element.
 * This takes care of the case where a password input is changed to a text input.
 * In this case, we continue to consider this of type password, in order to avoid leaking sensitive data
 * where passwords should be masked.
 */
export function getInputType(element: HTMLElement): Lowercase<string> | null {
  // when omitting the type of input element(e.g. <input />), the type is treated as text
  const type = (element as HTMLInputElement).type;

  return element.hasAttribute('data-rr-is-password')
    ? 'password'
    : type
    ? // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      toLowerCase(type)
    : null;
}

/**
 * Extracts the file extension from an a path, considering search parameters and fragments.
 * @param path - Path to file
 * @param baseURL - [optional] Base URL of the page, used to resolve relative paths. Defaults to current page URL.
 */
export function extractFileExtension(
  path: string,
  baseURL?: string,
): string | null {
  let url;
  try {
    url = new URL(path, baseURL ?? window.location.href);
  } catch (err) {
    return null;
  }
  const regex = /\.([0-9a-z]+)(?:$)/i;
  const match = url.pathname.match(regex);
  return match?.[1] ?? null;
}

function extractOrigin(url: string): string {
  let origin = '';
  if (url.indexOf('//') > -1) {
    origin = url.split('/').slice(0, 3).join('/');
  } else {
    origin = url.split('/')[0];
  }
  origin = origin.split('?')[0];
  return origin;
}

const URL_PROTOCOL_MATCH = /^(?:[a-z+-]+:)?\/\//i;
const URL_WWW_MATCH = /^www\..*/i;
const DATA_URI = /^(data:)([^,]*),(.*)/i;
const BLOB_URI = /^blob:/i;
/**
 * The first index at or after `from` where `test` holds, or -1. It remembers its last answer, so a scan
 * whose `from` only grows reads each character once.
 */
function forwardFinder(s: string, test: (code: number) => boolean) {
  let found = -2; // not searched yet
  return (from: number): number => {
    if (found === -1 || (found >= from && found !== -2)) return found;
    for (let k = from; k < s.length; k++)
      if (test(s.charCodeAt(k))) return (found = k);
    return (found = -1);
  };
}

const SINGLE_QUOTE = 39;
const DOUBLE_QUOTE = 34;
const OPEN_PAREN = 40;
const CLOSE_PAREN = 41;
const BACKSLASH = 92;
const isLineTerminator = (c: number) =>
  c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
// CSS whitespace: space, tab, line feed, carriage return, form feed (not a non-breaking space)
const isCssWhitespace = (c: number) =>
  c === 32 || c === 9 || c === 10 || c === 13 || c === 12;

/**
 * Calls `replace` for each `url(...)` in `cssText`, as `cssText.replace(URL_IN_CSS_REF, replace)` would (the regular
 * expression of rrweb 2.4.2, #2088):
 * `/url\([ \t\n\r\f]*(?:(')([^']*)'|(")(.*?)"|((?:\\.|[^\\()"'\t\n\r\f ])+))[ \t\n\r\f]*\)/g`,
 * with the same matches and groups, in linear time: that regular expression is quadratic on CSS with many unclosed
 * `url(` (each one re-scans to the end).
 */
function replaceCssUrls(
  cssText: string,
  replace: (
    origin: string,
    quote1: string,
    path1: string,
    quote2: string,
    path2: string,
    path3: string,
  ) => string,
): string {
  const nextSingleQuote = forwardFinder(cssText, (c) => c === SINGLE_QUOTE);
  const nextLineTerminator = forwardFinder(cssText, isLineTerminator);
  const skipWhitespace = (from: number): number => {
    let k = from;
    while (isCssWhitespace(cssText.charCodeAt(k))) k++;
    return k;
  };
  // the first `"` at or after `from` that CSS whitespace and `)` follow: the end of a double-quoted url
  // (`.*?"` then `[ \t\n\r\f]*\)`), and where the match ends. Remembers its answer, so a scan whose `from` only
  // grows reads each character once.
  let quoteParen = -2; // not searched yet
  let quoteParenEnd = -1;
  const nextQuoteParen = (from: number) => {
    if (quoteParen === -1 || (quoteParen !== -2 && quoteParen >= from))
      return quoteParen;
    let k = from;
    for (;;) {
      k = cssText.indexOf('"', k);
      if (k === -1) return (quoteParen = -1);
      const e = skipWhitespace(k + 1);
      if (cssText.charCodeAt(e) === CLOSE_PAREN) {
        quoteParenEnd = e + 1;
        return (quoteParen = k);
      }
      k++;
    }
  };
  let out = '';
  let last = 0;
  let pos = 0;
  for (;;) {
    const i = cssText.indexOf('url(', pos);
    if (i === -1) break;
    pos = i + 4; // after `url(`; no `url(` can start inside this one
    const p = skipWhitespace(pos);
    const c = cssText.charCodeAt(p);
    let end = -1;
    let groups: [string, string, string, string, string] = ['', '', '', '', ''];
    if (c === SINGLE_QUOTE) {
      // '([^']*)', whitespace, then `)`
      const q = nextSingleQuote(p + 1);
      if (q !== -1) {
        const e = skipWhitespace(q + 1);
        if (cssText.charCodeAt(e) === CLOSE_PAREN) {
          end = e + 1;
          groups = ["'", cssText.slice(p + 1, q), '', '', ''];
        }
      }
    } else if (c === DOUBLE_QUOTE) {
      // "(.*?)", whitespace, then `)`: the first such `"`, with no line terminator before it (`.` matches none)
      const q = nextQuoteParen(p + 1);
      const lt = nextLineTerminator(p + 1);
      if (q !== -1 && (lt === -1 || lt > q)) {
        end = quoteParenEnd;
        groups = ['', '', '"', cssText.slice(p + 1, q), ''];
      }
    } else {
      // an unquoted url: one or more of `\` + any character (but a line terminator), or a character that is not
      // `\`, a parenthesis, a quote or whitespace; then whitespace and `)`
      let k = p;
      for (;;) {
        const ch = cssText.charCodeAt(k);
        if (ch === BACKSLASH) {
          const next = cssText.charCodeAt(k + 1);
          if (k + 1 >= cssText.length || isLineTerminator(next)) break;
          k += 2;
        } else if (
          k >= cssText.length ||
          ch === OPEN_PAREN ||
          ch === CLOSE_PAREN ||
          ch === DOUBLE_QUOTE ||
          ch === SINGLE_QUOTE ||
          isCssWhitespace(ch)
        )
          break;
        else k++;
      }
      if (k > p) {
        const e = skipWhitespace(k);
        if (cssText.charCodeAt(e) === CLOSE_PAREN) {
          end = e + 1;
          groups = ['', '', '', '', cssText.slice(p, k)];
        }
      }
    }
    if (end === -1) continue;
    out += cssText.slice(last, i) + replace(cssText.slice(i, end), ...groups);
    last = pos = end;
  }
  return out + cssText.slice(last);
}

export function absolutifyURLs(cssText: string | null, href: string): string {
  return replaceCssUrls(
    cssText || '',
    (
      origin: string,
      quote1: string,
      path1: string,
      quote2: string,
      path2: string,
      path3: string,
    ) => {
      const filePath = path1 || path2 || path3;
      const maybeQuote = quote1 || quote2 || '';
      if (!filePath) {
        return origin;
      }
      if (URL_PROTOCOL_MATCH.test(filePath) || URL_WWW_MATCH.test(filePath)) {
        return `url(${maybeQuote}${filePath}${maybeQuote})`;
      }
      if (DATA_URI.test(filePath) || BLOB_URI.test(filePath)) {
        return `url(${maybeQuote}${filePath}${maybeQuote})`;
      }
      if (filePath[0] === '#') {
        // fragment-only urls refer to the current document, not the stylesheet
        return `url(${maybeQuote}${filePath}${maybeQuote})`;
      }
      if (filePath[0] === '/') {
        return `url(${maybeQuote}${
          extractOrigin(href) + filePath
        }${maybeQuote})`;
      }
      const filePathNoHash = filePath.split('#')[0];
      const maybeHash = filePath.substring(filePathNoHash.length);
      // the query is not part of the base path, even when it holds a `/`
      const base = href.split('#')[0].split('?')[0];
      const stack = base.split('/');
      // keep `scheme://host`: as in `new URL(rel, base)`, a `..` at the root stays at the root
      const minLength = base.indexOf('//') > -1 ? 3 : 0;
      const parts = filePathNoHash.split('/');
      if (stack.length > minLength) stack.pop();
      for (const part of parts) {
        if (part === '.') {
          continue;
        } else if (part === '..') {
          if (stack.length > minLength) stack.pop();
        } else {
          stack.push(part);
        }
      }
      return `url(${maybeQuote}${stack.join('/')}${maybeHash}${maybeQuote})`;
    },
  );
}

const cssNormalizeBase = '(?:/\\*[^*]*\\*/)|[\\s;]'; // whitespace
const cssNormalizeRe = new RegExp(`${cssNormalizeBase}|\\b(0)px?`, 'g');
const cssNormalizeReNoPx = new RegExp(cssNormalizeBase, 'g');

/**
 * Intention is to normalize by remove spaces, semicolons and CSS comments
 * so that we can compare css as authored vs. output of stringifyStylesheet
 */
export function normalizeCssString(
  cssText: string,
  /**
   * _testNoPxNorm: only used as part of the 'substring matching going from many to none'
   * test case so that it will trigger a failure if the conditions that let to the creation of that test arise again
   */
  _testNoPxNorm = false,
): string {
  return _testNoPxNorm
    ? cssText.replace(cssNormalizeReNoPx, '')
    : cssText.replace(cssNormalizeRe, '$1');
}

/**
 * Maps the output of stringifyStylesheet to individual text nodes of a <style> element
 * which occurs when javascript is used to append to the style element
 * and may also occur when browsers opt to break up large text nodes
 * performance needs to be considered, see e.g. #1603
 */
export function splitCssText(
  cssText: string,
  style: HTMLStyleElement,
  _testNoPxNorm = false,
): string[] {
  const childNodes = arrayFrom(style.childNodes);
  const splits: string[] = [];
  let iterCount = 0;
  if (childNodes.length > 1 && cssText && typeof cssText === 'string') {
    let cssTextNorm = normalizeCssString(cssText, _testNoPxNorm);
    const normFactor = cssTextNorm.length / cssText.length;
    for (let i = 1; i < childNodes.length; i++) {
      if (
        childNodes[i].textContent &&
        typeof childNodes[i].textContent === 'string'
      ) {
        const textContentNorm = normalizeCssString(
          childNodes[i].textContent!,
          _testNoPxNorm,
        );
        const jLimit = 100; // how many iterations for the first part of searching
        let j = 3;
        for (; j < textContentNorm.length; j++) {
          if (
            // keep consuming css identifiers (to get a decent chunk more quickly)
            textContentNorm[j].match(/[a-zA-Z0-9]/) ||
            // substring needs to be unique to this section
            textContentNorm.indexOf(textContentNorm.substring(0, j), 1) !== -1
          ) {
            continue;
          }
          break;
        }
        for (; j < textContentNorm.length; j++) {
          let startSubstring = textContentNorm.substring(0, j);
          // this substring should appears only once in overall text too
          let cssNormSplits = cssTextNorm.split(startSubstring);
          let splitNorm = -1;
          if (cssNormSplits.length === 2) {
            splitNorm = cssNormSplits[0].length;
          } else if (
            cssNormSplits.length > 2 &&
            cssNormSplits[0] === '' &&
            childNodes[i - 1].textContent !== ''
          ) {
            // this childNode has same starting content as previous
            splitNorm = cssTextNorm.indexOf(startSubstring, 1);
          } else if (cssNormSplits.length === 1) {
            // try to roll back to get multiple matches again
            startSubstring = startSubstring.substring(
              0,
              startSubstring.length - 1,
            );
            cssNormSplits = cssTextNorm.split(startSubstring);
            if (cssNormSplits.length <= 1) {
              // no split possible
              splits.push(cssText);
              return splits;
            }
            j = jLimit + 1; // trigger end of search
          } else if (j === textContentNorm.length - 1) {
            // we're about to end loop without a split point
            splitNorm = cssTextNorm.indexOf(startSubstring);
          }
          if (cssNormSplits.length >= 2 && j > jLimit) {
            const prevTextContent = childNodes[i - 1].textContent;
            if (prevTextContent && typeof prevTextContent === 'string') {
              // pick the first matching point which respects the previous chunk's approx size
              const prevMinLength = normalizeCssString(prevTextContent).length;
              splitNorm = cssTextNorm.indexOf(startSubstring, prevMinLength);
            }
            if (splitNorm === -1) {
              // fall back to pick the first matching point of many
              splitNorm = cssNormSplits[0].length;
            }
          }
          if (splitNorm !== -1) {
            // find the split point in the original text
            let k = Math.floor(splitNorm / normFactor);
            for (; k > 0 && k < cssText.length; ) {
              iterCount += 1;
              if (iterCount > 50 * childNodes.length) {
                // quit for performance purposes
                splits.push(cssText);
                return splits;
              }
              const normPart = normalizeCssString(
                cssText.substring(0, k),
                _testNoPxNorm,
              );
              if (normPart.length === splitNorm) {
                splits.push(cssText.substring(0, k));
                cssText = cssText.substring(k);
                cssTextNorm = cssTextNorm.substring(splitNorm);
                break;
              } else if (normPart.length < splitNorm) {
                k += Math.max(
                  1,
                  Math.floor((splitNorm - normPart.length) / normFactor),
                );
              } else {
                k -= Math.max(
                  1,
                  Math.floor((normPart.length - splitNorm) * normFactor),
                );
              }
            }
            break;
          }
        }
      }
    }
  }
  splits.push(cssText); // either the full thing if no splits were found, or the last split
  return splits;
}

export function markCssSplits(
  cssText: string,
  style: HTMLStyleElement,
): string {
  return splitCssText(cssText, style).join('/* rr_split */');
}

/**
 * P20: an iframe's document / window, or null. The read throws in some browsers (iOS WKWebView, a sandboxed frame that
 * navigated cross-origin), and recording must not fail on it.
 */
export function contentDocumentOf(iframe: HTMLIFrameElement): Document | null {
  try {
    return iframe.contentDocument;
  } catch {
    return null;
  }
}
export function contentWindowOf(iframe: HTMLIFrameElement): Window | null {
  try {
    return iframe.contentWindow;
  } catch {
    return null;
  }
}
