/**
 * absolutifyURLs scans `url(...)` in linear time; it must match exactly what the regular expression it replaced
 * matched, with the same groups.
 */
import { describe, it, expect } from 'vitest';
import { absolutifyURLs } from '../src/utils';

const REFERENCE = /url\((?:(')([^']*)'|(")(.*?)"|([^)]*))\)/gm;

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
      let filePath = path1 || path2 || path3;
      let maybeQuote = quote1 || quote2 || '';
      if (path3) {
        // P23: spaces and quotes inside `url( 'a' )`
        filePath = path3.trim();
        const q = filePath[0];
        if (
          (q === "'" || q === '"') &&
          filePath.length > 1 &&
          filePath[filePath.length - 1] === q
        ) {
          maybeQuote = q;
          filePath = filePath.slice(1, -1);
        }
      }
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
  ' ',
  'data:x,y',
  '//c/',
  'www.',
  'blob:z',
  '")',
  "')",
];

describe('absolutifyURLs url() scan', () => {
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
    for (const unit of ['url("a', 'url((', "url('a"]) {
      const css = unit.repeat(100_000);
      const t0 = performance.now();
      expect(absolutifyURLs(css, 'http://h/d/s.css')).toBe(css);
      expect(performance.now() - t0).toBeLessThan(500);
    }
  });
});
