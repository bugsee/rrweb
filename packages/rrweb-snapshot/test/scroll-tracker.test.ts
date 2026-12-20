/**
 * @vitest-environment jsdom
 */
import { describe, it, expect } from 'vitest';
import { ScrollTracker } from '../src/scroll-tracker';

// A pass reads every element it cannot prove unscrolled: those of a document that is not watched, one whose watch
// ended (an iframe re-observed would have a gap), and one whose watch began after the pass did (P28).
describe('ScrollTracker.mustRead', () => {
  const el = () => document.createElement('div');

  it('reads only the remembered elements of a document watched before the pass', () => {
    const t = new ScrollTracker();
    t.watch(document);
    const pass = t.pass();
    const a = el();
    const b = el();
    t.saw(a);
    expect(t.mustRead(a, pass, false)).toBe(true);
    expect(t.mustRead(b, pass, false)).toBe(false);
  });

  it('reads every element of a document that is not watched', () => {
    const t = new ScrollTracker();
    expect(t.mustRead(el(), t.pass(), false)).toBe(true);
  });

  it('reads every element of a document whose watch ended, also when it is watched again', () => {
    const t = new ScrollTracker();
    const unwatch = t.watch(document);
    expect(t.mustRead(el(), t.pass(), false)).toBe(false);
    unwatch();
    expect(t.mustRead(el(), t.pass(), false)).toBe(true);
    t.watch(document);
    expect(t.mustRead(el(), t.pass(), false)).toBe(true);
  });

  it('reads every element when the pass began before the watch', () => {
    const t = new ScrollTracker();
    const pass = t.pass();
    t.watch(document);
    expect(t.mustRead(el(), pass, false)).toBe(true);
  });
});
