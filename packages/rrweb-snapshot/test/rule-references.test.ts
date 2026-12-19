import { describe, expect, it } from 'vitest';
import { ruleReadsChange, ruleReferences } from '../src/snapshot';

// Bugsee (P16): what block and mask rules can read of an element.
describe('ruleReferences / ruleReadsChange', () => {
  const SDK = ruleReferences(
    [
      '.bugsee-block, [data-bugsee-block], canvas:not(.bugsee-show):not([data-bugsee-show])',
      '.bugsee-show, [data-bugsee-show]',
      '.bugsee-mask, [data-bugsee-mask]',
      '.bugsee-unmask, [ data-bugsee-unmask = "1" ]',
      null,
    ],
    ['rr-block', /^secret-/, null],
  );

  it('collects attribute names, classes and ids, with no combinator in a selector list', () => {
    expect(SDK.all).toBe(false);
    expect(SDK.combinators).toBe(false);
    expect([...SDK.attributes].sort()).toEqual([
      'data-bugsee-block',
      'data-bugsee-mask',
      'data-bugsee-show',
      'data-bugsee-unmask',
    ]);
    expect(SDK.classes.has('bugsee-show')).toBe(true);
    expect(SDK.classes.has('rr-block')).toBe(true);
    expect(SDK.ids).toBe(false);
  });

  it('reads a change of a named attribute, a named class, a class a pattern matches, the type', () => {
    expect(ruleReadsChange(SDK, 'data-bugsee-mask', null, '')).toBe(true);
    expect(ruleReadsChange(SDK, 'class', 'a b', 'a b bugsee-mask')).toBe(true);
    expect(ruleReadsChange(SDK, 'class', 'secret-x a', 'a')).toBe(true);
    expect(ruleReadsChange(SDK, 'class', 'rr-block', '')).toBe(true);
    expect(ruleReadsChange(SDK, 'type', 'text', 'password')).toBe(true);
    // U+00A0 does not separate class tokens
    expect(
      ruleReadsChange(SDK, 'class', 'a\u00a0bugsee-mask', 'a bugsee-mask'),
    ).toBe(true);
  });

  it('does not read other attributes, other classes, or an unchanged value', () => {
    expect(ruleReadsChange(SDK, 'title', 'a', 'b')).toBe(false);
    expect(ruleReadsChange(SDK, 'style', 'color: red;', null)).toBe(false);
    expect(
      ruleReadsChange(SDK, 'class', 'a bugsee-show', 'bugsee-show  b'),
    ).toBe(false);
    expect(ruleReadsChange(SDK, 'id', 'x', 'y')).toBe(false);
    expect(ruleReadsChange(SDK, 'data-bugsee-mask', '1', '1')).toBe(false);
  });

  it('sees combinators, ids and a class attribute selector', () => {
    const r = ruleReferences(['#box span', 'ul > li', '[class*=priv]'], []);
    expect(r.combinators).toBe(true);
    expect(r.ids).toBe(true);
    expect(ruleReadsChange(r, 'id', 'a', 'b')).toBe(true);
    expect(ruleReadsChange(r, 'class', 'x', 'y')).toBe(true);
    expect(ruleReferences(['a:not(.x, .y)'], []).combinators).toBe(false);
  });

  it('cannot tell (`all`) under an escape, a namespace or another pseudo-class', () => {
    for (const s of [
      '.a\\:b',
      '[*|href]',
      '[xlink|href]',
      'p:lang(en)',
      'input:checked',
    ])
      expect(ruleReferences([s], []).all).toBe(true);
    expect(ruleReferences(['[a|="en"]'], []).all).toBe(false);
    expect(
      ruleReadsChange(ruleReferences(['p:lang(en)'], []), 'title', 'a', 'b'),
    ).toBe(true);
  });
});
