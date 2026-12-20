import type { serializedNodeWithId } from '@rrweb/types';

export type tagMap = {
  [key: string]: string;
};

export type DialogAttributes = {
  open: string;
  /**
   * Represents the dialog's open mode.
   * `modal` means the dialog is opened with `showModal()`.
   * `non-modal` means the dialog is opened with `show()` or
   * by adding an `open` attribute.
   */
  rr_open_mode: 'modal' | 'non-modal';
  /**
   * Currently unimplemented, but in future can be used to:
   * Represents the order of which of the dialog was opened.
   * This is useful for replaying the dialog `.showModal()` in the correct order.
   */
  // rr_open_mode_index?: number;
};

export interface ICanvas extends HTMLCanvasElement {
  __context: string;
}

export type idNodeMap = Map<number, Node>;

export type nodeMetaMap = WeakMap<Node, serializedNodeWithId>;

export type MaskInputOptions = Partial<{
  color: boolean;
  date: boolean;
  'datetime-local': boolean;
  email: boolean;
  month: boolean;
  number: boolean;
  range: boolean;
  search: boolean;
  tel: boolean;
  text: boolean;
  time: boolean;
  url: boolean;
  week: boolean;
  // unify textarea and select element with text input
  textarea: boolean;
  select: boolean;
  password: boolean;
  // the chosen file name (a fake path that ends in it)
  file: boolean;
  // anti-forgery / CSRF tokens and other server state ride in hidden inputs
  hidden: boolean;
}>;

export type SlimDOMOptions = Partial<{
  script: boolean;
  comment: boolean;
  headFavicon: boolean;
  headWhitespace: boolean;
  headMetaDescKeywords: boolean;
  headMetaSocial: boolean;
  headMetaRobots: boolean;
  headMetaHttpEquiv: boolean;
  headMetaAuthorship: boolean;
  headMetaVerification: boolean;
  /**
   * blocks title tag 'animations' which can generate a lot of mutations that aren't usually displayed in replayers
   **/
  headTitleMutations: boolean;
}>;

export type MaskTextFn = (text: string, element: HTMLElement | null) => string;
export type MaskInputFn = (text: string, element: HTMLElement) => string;
/**
 * Redacts an attribute value. Contract (Bugsee P19):
 * - it receives the value as it would be recorded: for `href`, `src`, `xlink:href`, `background`, `object data` the
 *   ABSOLUTE URL; for `style` the string with its `url()`s absolutified; `srcset` as ONE absolutified string that the
 *   function must parse itself. An iframe `src` is passed as `src` (also when it is recorded as `rr_src`). Empty
 *   values are not passed.
 * - a `style` the function changes is emitted as the full string, never as a compact style diff.
 * - it is called for every such attribute, so large values (a `data:` URI in `src`, a long `style`) reach it too.
 * - it may be called again on a value it already returned (re-checks only tighten), so it should be idempotent.
 */
export type MaskAttributeFn = (
  key: string,
  value: string,
  element: HTMLElement,
) => string;

export type KeepIframeSrcFn = (src: string) => boolean;

export type BuildCache = {
  stylesWithHoverClass: Map<string, string>;
};
