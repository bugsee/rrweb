/**
 * absolutifyURLs scans `url(...)` in linear time; it must match exactly what the regular expression it replaced
 * matched, with the same groups.
 */
import { describe, it, expect } from 'vitest';
import { absolutifyURLs } from '../src/utils';

// rrweb 2.4.2 (#2088): CSS whitespace around the url, and an unquoted url holds no parenthesis, quote or whitespace
const REFERENCE =
  /url\([ \t\n\r\f]*(?:(')([^']*)'|(")(.*?)"|((?:\\.|[^\\()"'\t\n\r\f ])+))[ \t\n\r\f]*\)/g;

const viaRegexAbsolutify = (css: string) =>
  css.replace(
    REFERENCE,
    // the original callback, as in utils.ts before the scan replaced the regular expression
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
      if (!filePath) return origin;
      if (/^(?:[a-z+-]+:)?\/\//i.test(filePath) || /^www\..*/i.test(filePath))
        return `url(${maybeQuote}${filePath}${maybeQuote})`;
      if (/^(data:)([^,]*),(.*)/i.test(filePath) || /^blob:/i.test(filePath))
        return `url(${maybeQuote}${filePath}${maybeQuote})`;
      if (filePath[0] === '#')
        return `url(${maybeQuote}${filePath}${maybeQuote})`;
      if (filePath[0] === '/')
        return `url(${maybeQuote}http://h${filePath}${maybeQuote})`;
      const filePathNoHash = filePath.split('#')[0];
      const maybeHash = filePath.substring(filePathNoHash.length);
      const stack = 'http://h/d/s.css'.split('/');
      stack.pop();
      for (const part of filePathNoHash.split('/')) {
        if (part === '.') continue;
        else if (part === '..') stack.pop();
        else stack.push(part);
      }
      return `url(${maybeQuote}${stack.join('/')}${maybeHash}${maybeQuote})`;
    },
  );

const PIECES = [
  'url(',
  "'",
  '"',
  ')',
  '(',
  'a',
  'b/',
  '../',
  './',
  '#x',
  '/r',
  '\n',
  '\r',
  '\u2028',
  '\u00a0',
  '\t',
  '\f',
  '\\',
  ' ',
  '\\)',
  'data:x,y',
  '//c/',
  'www.',
  'blob:z',
  '")',
  "')",
];

describe('absolutifyURLs url() scan', () => {
  it.each([
    // #2088: whitespace and parentheses
    ['url( "aa().css" )', 'url("http://h/d/aa().css")'],
    ["url(\t'a(b).css'\f)", "url('http://h/d/a(b).css')"],
    ['url(\n"a" \r\n)', 'url("http://h/d/a")'],
    ['url( a\\)b.png )', 'url(http://h/d/a\\)b.png)'],
    ['url(" a.jpg ")', 'url("http://h/d/ a.jpg ")'],
    // P23: the older whitespace handling stays
    ["url( 'a.jpg' )", "url('http://h/d/a.jpg')"],
    ['url(  "/a.jpg"  )', 'url("http://h/a.jpg")'],
    ['url( a.jpg )', 'url(http://h/d/a.jpg)'],
    // not CSS whitespace, not a url this scan rewrites
    ['url(\u00a0"a.jpg")', 'url(\u00a0"a.jpg")'],
    ['url(a b)', 'url(a b)'],
    ['url( )', 'url( )'],
    ['url()', 'url()'],
    ['url("a\nb")', 'url("a\nb")'],
    ['url(a\\', 'url(a\\'],
    // an escape cannot take a line terminator, an unquoted url holds no quote, `.` stops at any line terminator
    ['url(a\\\n)', 'url(a\\\n)'],
    ["url(a'b)", "url(a'b)"],
    ['url("a\u2028b")', 'url("a\u2028b")'],
    ['url("a\u2029b")', 'url("a\u2029b")'],
    // a double-quoted url ends at the first `")`, not at a later one, and a line break before it ends the scan
    ['url("\nurl(")x")', 'url("\nurl("http://h/d/)x")'],
    ['url("a")x")', 'url("http://h/d/a")x")'],
  ])('%j -> %j', (input, expected) => {
    expect(absolutifyURLs(input, 'http://h/d/s.css')).toBe(expected);
  });

  it('matches the regular expression it replaced on random CSS', () => {
    let seed = 1;
    const rand = (n: number) => (
      (seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n
    );
    for (let t = 0; t < 20000; t++) {
      let css = '';
      const len = rand(14);
      for (let k = 0; k < len; k++) css += PIECES[rand(PIECES.length)];
      expect(absolutifyURLs(css, 'http://h/d/s.css'), JSON.stringify(css)).toBe(
        viaRegexAbsolutify(css),
      );
    }
  });

  it('stays linear on CSS with many unclosed url(', () => {
    for (const unit of [
      'url("a',
      'url((',
      "url('a",
      'url(  "a',
      'url(a ',
      'url(a\\',
    ]) {
      const css = unit.repeat(100_000);
      const t0 = performance.now();
      expect(absolutifyURLs(css, 'http://h/d/s.css')).toBe(css);
      expect(performance.now() - t0).toBeLessThan(500);
    }
  });
});
