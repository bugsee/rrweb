/**
 * @vitest-environment jsdom
 */
// Bugsee P24: review of the SDK vendoring of P18-P23. (1) A URL attribute the serializer made absolute is not a
// redaction: a sliced revalidation re-checks it under the rule of now. (3) A textarea value a held batch carries is
// form state: `remaskHeld` resolves it by the input rules alone, as the immediate path does. (The blocked placeholder
// size cache (2) needs a real ResizeObserver: `recording-correctness.browser.test.ts`.)
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';
import { record } from '../../src';

const g = globalThis as unknown as { scheduler?: unknown };
let resolvers: Array<() => void> = [];
beforeEach(() => {
  resolvers = [];
  g.scheduler = {
    yield: () => new Promise<void>((resolve) => resolvers.push(resolve)),
  };
});
afterEach(() => {
  delete g.scheduler;
});
const tick = async () => {
  resolvers.shift()?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0)); // the observer callback
  for (let i = 0; i < 400 && resolvers.length; i++) await tick();
  await tick();
};

let events: eventWithTime[] = [];
let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  document.body.innerHTML = '';
});
const all = () => JSON.stringify(events);
const full = () => events.filter((e) => e.type === EventType.FullSnapshot);

function start(opts: Record<string, unknown> = {}) {
  events = [];
  stop = record({ emit: (e) => events.push(e), ...opts });
}

const rows = (n = 200) =>
  Array.from({ length: n }, (_, i) => `<p>row ${i}</p>`).join('');

describe('P24: a URL made absolute is not a redaction (sliced revalidation)', () => {
  const privateHref = (name: string, v: string, el: HTMLElement) =>
    name === 'href' && el.classList.contains('private') && v ? 'redacted' : v;

  it('re-checks a relative href serialized in the clear when the live attribute is emptied under a new rule', async () => {
    document.body.innerHTML = `<section id="s0"><a id="l" href="/private-SECRET">l</a>${rows()}</section>`;
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: privateHref,
    });
    const link = document.getElementById('l')!;
    for (let i = 0; i < 2000 && !record.mirror.hasNode(link); i++) await tick();
    expect(full()).toHaveLength(0);
    link.classList.add('private');
    link.setAttribute('href', '');
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('private-SECRET');
  });

  it('does the same for an iframe src kept as rr_src', async () => {
    document.body.innerHTML = `<section id="s0"><iframe id="f" src="/frame-SECRET"></iframe>${rows()}</section>`;
    const f = document.getElementById('f')!;
    Object.defineProperty(f, 'contentDocument', { get: () => null }); // cross-origin
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: (name: string, v: string, el: HTMLElement) =>
        name === 'src' && el.classList.contains('private') && v
          ? 'redacted'
          : v,
    });
    for (let i = 0; i < 2000 && !record.mirror.hasNode(f); i++) await tick();
    expect(full()).toHaveLength(0);
    f.classList.add('private');
    f.setAttribute('src', '');
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('frame-SECRET');
  });

  it('keeps a redaction the callback made when serializing (element-aware rule asked again)', async () => {
    document.body.innerHTML = `<section id="s0"><a id="l" class="private" href="/redacted-SECRET">l</a>${rows()}</section>`;
    start({
      sliceSnapshot: { budgetMs: 0 },
      // redacts while serializing; a later (loosened) answer must not reveal it
      maskAttributeFn: (name: string, v: string, el: HTMLElement) =>
        name === 'href' && el.classList.contains('private') ? 'redacted' : v,
    });
    const link = document.getElementById('l')!;
    for (let i = 0; i < 2000 && !record.mirror.hasNode(link); i++) await tick();
    link.classList.remove('private');
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('redacted-SECRET');
  });
});

describe('P24: a held textarea value is form state', () => {
  const mutated = () =>
    events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.Mutation,
      )
      .flatMap((e) => (e.data as any).attributes as any[]);
  const valueOf = (el: Element) =>
    mutated()
      .filter((a) => a.id === record.mirror.getId(el))
      .map((a) => a.attributes.value)
      .pop();
  const maskValue = (name: string, v: string) =>
    name === 'value' ? 'ATTR-' + v.length : v;

  it('emits the unmasked value a held batch carries, as the immediate path does', async () => {
    document.body.innerHTML = `<textarea id="t">old</textarea><div id="d"></div>`;
    start({ sliceMutations: { budgetMs: 0 }, maskAttributeFn: maskValue });
    const t = document.getElementById('t')!;
    // immediate path: nothing held
    t.textContent = 'plain-one';
    await new Promise((r) => setTimeout(r, 20));
    const immediate = valueOf(t);
    expect(immediate).toBe('plain-one');
    // held: the batch is sliced (one part per 64 nodes), the textarea changes in it
    document.getElementById('d')!.innerHTML = rows(300);
    t.textContent = 'plain-two';
    await settle();
    expect(valueOf(t)).toBe('plain-two');
  });

  it('keeps a masked textarea masked when held', async () => {
    document.body.innerHTML = `<textarea id="t">old</textarea><div id="d"></div>`;
    start({
      sliceMutations: { budgetMs: 0 },
      maskAttributeFn: maskValue,
      maskInputOptions: { textarea: true },
    });
    const t = document.getElementById('t')!;
    document.getElementById('d')!.innerHTML = rows(300);
    t.textContent = 'secret-text';
    await settle();
    expect(all()).not.toContain('secret-text');
    expect(valueOf(t)).toBe('***********');
  });

  it('a masked region not covered by the input options is applied to a held textarea', async () => {
    document.body.innerHTML = `<div class="mk"><textarea id="t">old</textarea></div><div id="d"></div>`;
    start({
      sliceMutations: { budgetMs: 0 },
      maskTextClass: 'mk',
      maskAttributeFn: maskValue,
    });
    const t = document.getElementById('t')!;
    document.getElementById('d')!.innerHTML = rows(300);
    t.textContent = 'region-secret';
    await settle();
    expect(all()).not.toContain('region-secret');
  });

  it('still applies the attribute rule to an author value attribute when held', async () => {
    document.body.innerHTML = `<input id="i" value="old"><div id="d"></div>`;
    start({ sliceMutations: { budgetMs: 0 }, maskAttributeFn: maskValue });
    const i = document.getElementById('i')!;
    document.getElementById('d')!.innerHTML = rows(300);
    i.setAttribute('value', 'attr-secret');
    await settle();
    expect(all()).not.toContain('attr-secret');
    expect(valueOf(i)).toBe('ATTR-11');
  });

  const privateValue = (name: string, v: string, el: HTMLElement) =>
    name === 'value' && el.classList.contains('private') ? 'REDACTED' : v;

  it('an author value attribute set after a synthesized textarea value in one held batch keeps the attribute rule', async () => {
    document.body.innerHTML = `<textarea id="t">old</textarea><div id="d"></div>`;
    start({ sliceMutations: { budgetMs: 0 }, maskAttributeFn: privateValue });
    const t = document.getElementById('t')!;
    document.getElementById('d')!.innerHTML = rows(300);
    t.textContent = 'plain-content';
    t.setAttribute('value', 'attr-secret');
    await new Promise((resolve) => setTimeout(resolve, 0)); // the observer callback: the batch is captured, held
    t.classList.add('private'); // the rule of emission time
    await settle();
    expect(all()).not.toContain('attr-secret');
  });

  it('a typed value a move in place syncs is form state too (held = immediate)', async () => {
    const items = Array.from(
      { length: 100 },
      (_, i) => `<input id="in${i}" value="v${i}">`,
    ).join('');
    document.body.innerHTML = `<ul id="u">${items}</ul>`;
    start({
      sliceMutations: { budgetMs: 0 },
      moveInPlace: true,
      maskAttributeFn: privateValue,
    });
    await settle();
    const input = document.getElementById('in3') as HTMLInputElement;
    const u = document.getElementById('u')!;
    input.value = 'typed-plain';
    document.body.insertAdjacentHTML('beforeend', `<div>${rows(300)}</div>`); // the batch is held
    for (const li of Array.from(u.children).reverse()) u.appendChild(li);
    await new Promise((resolve) => setTimeout(resolve, 0)); // the observer callback: the batch is captured, held
    input.classList.add('private'); // the rule of emission time
    await settle();
    expect(
      JSON.stringify(
        events
          .filter((e) => e.type === 3 && (e.data as any).source === 0)
          .map((e) => (e.data as any).attributes),
      ),
    ).toContain('typed-plain');
    expect(all()).toContain('typed-plain');
    expect(all()).not.toContain('REDACTED');
  });

  it('a select value a move in place syncs is form state too (held = immediate)', async () => {
    const items = Array.from(
      { length: 100 },
      (_, i) =>
        `<select id="in${i}"><option value="a">A</option><option value="b">B</option></select>`,
    ).join('');
    document.body.innerHTML = `<ul id="u">${items}</ul>`;
    start({
      sliceMutations: { budgetMs: 0 },
      moveInPlace: true,
      maskAttributeFn: privateValue,
    });
    await settle();
    const input = document.getElementById('in3') as HTMLSelectElement;
    const u = document.getElementById('u')!;
    input.value = 'b';
    document.body.insertAdjacentHTML('beforeend', `<div>${rows(300)}</div>`); // the batch is held
    for (const li of Array.from(u.children).reverse()) u.appendChild(li);
    await new Promise((resolve) => setTimeout(resolve, 0)); // the observer callback: the batch is captured, held
    input.classList.add('private'); // the rule of emission time
    await settle();
    expect(
      JSON.stringify(
        events
          .filter((e) => e.type === 3 && (e.data as any).source === 0)
          .map((e) => (e.data as any).attributes),
      ),
    ).toContain('"value":"b"');
    expect(all()).toContain('"value":"b"');
    expect(all()).not.toContain('REDACTED');
  });
});

describe('P24: the serializer names attributes as lowercase', () => {
  it('re-checks an SVG attribute set as HREF, which the serializer makes absolute as href', async () => {
    document.body.innerHTML = `<svg id="s0"><a id="l"></a></svg><section>${rows()}</section>`;
    const link = document.getElementById('l')!;
    link.setAttribute('HREF', '/svg-SECRET');
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: (name: string, v: string, el: Element) =>
        name.toLowerCase() === 'href' && el.classList.contains('private') && v
          ? 'redacted'
          : v,
    });
    for (let i = 0; i < 2000 && !record.mirror.hasNode(link); i++) await tick();
    expect(full()).toHaveLength(0);
    link.classList.add('private');
    link.setAttribute('HREF', '');
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('svg-SECRET');
  });
});

// Bugsee P25: gaps left in the sliced revalidation (issue #57).
describe('P25: sliced revalidation gaps', () => {
  const waitFor = async (el: Node) => {
    for (let i = 0; i < 2000 && !record.mirror.hasNode(el); i++) await tick();
    expect(record.mirror.hasNode(el)).toBe(true);
    expect(full()).toHaveLength(0);
  };

  it('drops a stale iframe rr_src when the src that made it is removed under a new rule', async () => {
    document.body.innerHTML = `<section id="s0"><iframe id="f" src="/frame-SECRET"></iframe>${rows()}</section>`;
    const f = document.getElementById('f')!;
    Object.defineProperty(f, 'contentDocument', { get: () => null }); // cross-origin
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: (name: string, v: string, el: HTMLElement) =>
        name === 'src' && el.classList.contains('private') && v
          ? 'redacted'
          : v,
    });
    await waitFor(f);
    f.classList.add('private');
    f.removeAttribute('src');
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('frame-SECRET');
  });

  it('applies the input rule of now to a captured clear value when the live value masks to itself', async () => {
    document.body.innerHTML = `<section id="s0"><input id="i" class="open" type="text">${rows()}</section>`;
    const input = document.getElementById('i') as HTMLInputElement;
    input.value = 'SECRET';
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskInputOptions: { text: true },
      unmaskInputSelector: '.open',
    });
    await waitFor(input);
    input.classList.remove('open');
    input.value = '*'; // the default mask maps `*` to `*`
    await settle();
    expect(full()).toHaveLength(1);
    expect(all()).not.toContain('SECRET');
  });

  it('still drops a captured value when the field is emptied', async () => {
    document.body.innerHTML = `<section id="s0"><input id="i" class="open" type="text">${rows()}</section>`;
    const input = document.getElementById('i') as HTMLInputElement;
    input.value = 'SECRET';
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskInputOptions: { text: true },
      unmaskInputSelector: '.open',
    });
    await waitFor(input);
    input.classList.remove('open');
    input.value = '';
    await settle();
    expect(all()).not.toContain('SECRET');
  });

  describe('a redaction is never replaced by a weaker one', () => {
    // each class is a mask of its own; `p` keeps a prefix, `mid` a length-changing middle, `rev` reverses (a transform),
    // `last` keeps a suffix, `full` shows nothing
    const rule = (v: string, el: HTMLElement) =>
      el.classList.contains('p')
        ? v.slice(0, 5) + '*'.repeat(v.length - 5)
        : el.classList.contains('mid')
        ? '\u2026' + v.slice(3, 9) + '\u2026'
        : el.classList.contains('rev')
        ? v.split('').reverse().join('')
        : el.classList.contains('last')
        ? '*'.repeat(v.length - 5) + v.slice(-5)
        : '*'.repeat(v.length);
    const attrFn = (name: string, v: string, el: HTMLElement) =>
      name === 'title' && v ? rule(v, el) : v;
    // [from, to, the raw value is changed to this between slices, what must not be emitted]
    const cases: Array<[string, string, string | null, string[]]> = [
      ['full', 'p', null, ['secre', 'secretvalue']], // full to partial
      ['p', 'full', null, ['secre', 'secretvalue']], // partial to full
      // a mask that shows the middle, and changes the length: the heuristic took it for a full redaction
      ['p', 'mid', null, ['retval', 'secretvalue']],
      // a mask that transforms: the reversed secret
      ['p', 'rev', null, ['eulav', 'secretvalue']],
      // the raw value changed since: the held redaction is of the old one, the rule of now forbids a prefix
      ['p', 'last', 'zzzzzzzzzzz', ['secre', 'secretvalue']],
    ];

    for (const [from, to, changeTo, forbidden] of cases) {
      const label = `${from} to ${to}${changeTo ? ', raw value changed' : ''}`;
      it(`attribute: ${label}`, async () => {
        document.body.innerHTML = `<section id="s0"><a id="l" class="${from}" title="secretvalue">l</a>${rows()}</section>`;
        start({ sliceSnapshot: { budgetMs: 0 }, maskAttributeFn: attrFn });
        const link = document.getElementById('l')!;
        await waitFor(link);
        link.className = to;
        if (changeTo) link.setAttribute('title', changeTo);
        await settle();
        expect(full()).toHaveLength(1);
        for (const f of forbidden) expect(all()).not.toContain(f);
      });

      it(`input value: ${label}`, async () => {
        document.body.innerHTML = `<section id="s0"><input id="i" class="${from}" type="text">${rows()}</section>`;
        const input = document.getElementById('i') as HTMLInputElement;
        input.value = 'secretvalue';
        start({
          sliceSnapshot: { budgetMs: 0 },
          maskInputOptions: { text: true },
          maskInputFn: (text: string, el: HTMLElement) => rule(text, el),
        });
        await waitFor(input);
        input.className = to;
        if (changeTo) input.value = changeTo;
        await settle();
        expect(full()).toHaveLength(1);
        for (const f of forbidden) expect(all()).not.toContain(f);
      });
    }
  });

  describe('a transforming mask is applied once to a clear value', () => {
    const reverse = (v: string) => v.split('').reverse().join('');
    const attrFn = (name: string, v: string, el: HTMLElement) =>
      name === 'title' && v && el.classList.contains('rev') ? reverse(v) : v;
    const inputFn = (text: string, el: HTMLElement) =>
      el.classList.contains('rev') ? reverse(text) : text;

    it('attribute: the element is an attribute root and in a walked subtree (one pass)', async () => {
      document.body.innerHTML = `<section id="s0"><a id="l" title="secretvalue">l</a>${rows()}</section>`;
      start({ sliceSnapshot: { budgetMs: 0 }, maskAttributeFn: attrFn });
      const link = document.getElementById('l')!;
      await waitFor(link);
      link.classList.add('rev');
      await settle();
      expect(full()).toHaveLength(1);
      expect(all()).not.toContain('secretvalue');
      expect(all()).toContain('eulavterces');
    });

    it('attribute: a second revalidation (after the Meta)', async () => {
      document.body.innerHTML = `<section id="s0"><a id="l" title="secretvalue">l</a>${rows()}</section>`;
      const link = document.getElementById('l')!;
      events = [];
      stop = record({
        emit: (e) => {
          events.push(e);
          if (e.type === EventType.Meta) link.setAttribute('data-m', '1'); // the sink changes the page
        },
        sliceSnapshot: { budgetMs: 0 },
        maskAttributeFn: attrFn,
      });
      await waitFor(link);
      link.classList.add('rev');
      await settle();
      expect(full()).toHaveLength(1);
      expect(all()).not.toContain('secretvalue');
    });

    it('input value: one pass, and a second revalidation (after the Meta)', async () => {
      document.body.innerHTML = `<section id="s0"><input id="i" type="text">${rows()}</section>`;
      const input = document.getElementById('i') as HTMLInputElement;
      input.value = 'secretvalue';
      events = [];
      stop = record({
        emit: (e) => {
          events.push(e);
          if (e.type === EventType.Meta) input.setAttribute('data-m', '1');
        },
        sliceSnapshot: { budgetMs: 0 },
        maskInputOptions: { text: true },
        maskInputFn: inputFn,
      });
      await waitFor(input);
      input.classList.add('rev');
      await settle();
      expect(full()).toHaveLength(1);
      expect(all()).not.toContain('secretvalue');
    });
  });

  describe('a revalidation with the rule and the raw value unchanged keeps what the rule made', () => {
    // a mask that is not idempotent: asked about its own output it gives something else
    const count = (v: string) => `[${v.length}]`;
    const reverse = (v: string) => v.split('').reverse().join('');
    for (const [label, fn, out] of [
      ['a length mask', count, '[11]'],
      ['a reversing mask', reverse, 'eulavterces'],
    ] as const) {
      it(`attribute, ${label}: an unrelated change re-checks the element's attributes`, async () => {
        document.body.innerHTML = `<section id="s0"><a id="l" title="secretvalue">l</a>${rows()}</section>`;
        start({
          sliceSnapshot: { budgetMs: 0 },
          maskAttributeFn: (name: string, v: string) =>
            name === 'title' && v ? fn(v) : v,
        });
        const link = document.getElementById('l')!;
        await waitFor(link);
        link.setAttribute('data-x', '1');
        await settle();
        expect(full()).toHaveLength(1);
        expect(all()).not.toContain('secretvalue');
        expect(all()).toContain(out);
        expect(all()).not.toContain(fn(out));
      });

      it(`input value, ${label}: an unrelated change re-checks the field`, async () => {
        document.body.innerHTML = `<section id="s0"><input id="i" type="text">${rows()}</section>`;
        const input = document.getElementById('i') as HTMLInputElement;
        input.value = 'secretvalue';
        start({
          sliceSnapshot: { budgetMs: 0 },
          maskInputOptions: { text: true },
          maskInputFn: (text: string) => fn(text),
        });
        await waitFor(input);
        input.setAttribute('data-x', '1');
        await settle();
        expect(full()).toHaveLength(1);
        expect(all()).not.toContain('secretvalue');
        expect(all()).toContain(out);
        expect(all()).not.toContain(fn(out));
      });
    }

    it('input value: a rule that reads the element does not relax a redaction when its class is removed', async () => {
      document.body.innerHTML = `<section id="s0"><input id="i" class="private" type="text">${rows()}</section>`;
      const input = document.getElementById('i') as HTMLInputElement;
      input.value = 'SECRET';
      start({
        sliceSnapshot: { budgetMs: 0 },
        maskInputOptions: { text: true },
        maskInputFn: (text: string, el: HTMLElement) =>
          el.classList.contains('private')
            ? '***'
            : (el as HTMLInputElement).value,
      });
      await waitFor(input);
      input.classList.remove('private');
      await settle();
      expect(full()).toHaveLength(1);
      expect(all()).not.toContain('SECRET');
    });
  });

  describe('what is held and is not what the rule of now makes of the live value is starred', () => {
    it('attribute: a held partial redaction the stricter rule does not recognise', async () => {
      // `lax` keeps the first and last group of a card number, `strict` redacts a whole number it recognises
      document.body.innerHTML = `<section id="s0"><a id="l" class="lax" title="4111 1111 1111 1111">l</a>${rows()}</section>`;
      start({
        sliceSnapshot: { budgetMs: 0 },
        maskAttributeFn: (name: string, v: string, el: HTMLElement) =>
          name !== 'title'
            ? v
            : el.classList.contains('lax')
            ? v.replace(/ \d{4} \d{4} /, ' **** **** ')
            : /^\d{4} \d{4} \d{4} \d{4}$/.test(v)
            ? '****'
            : v,
      });
      const link = document.getElementById('l')!;
      await waitFor(link);
      link.className = 'strict';
      await settle();
      expect(full()).toHaveLength(1);
      expect(all()).not.toContain('4111');
      expect(all()).not.toContain('1111');
    });

    it('attribute: a length mask and a raw value changed since capture', async () => {
      document.body.innerHTML = `<section id="s0"><a id="l" title="secret">l</a>${rows()}</section>`;
      start({
        sliceSnapshot: { budgetMs: 0 },
        maskAttributeFn: (name: string, v: string) =>
          name === 'title' && v ? `[${v.length}]` : v,
      });
      const link = document.getElementById('l')!;
      await waitFor(link);
      link.setAttribute('title', 'secrets!!');
      await settle();
      expect(full()).toHaveLength(1);
      expect(all()).not.toContain('secret');
      expect(all()).not.toContain('[3]'); // the rule applied to its own output
    });

    it('input value: a length mask and a value typed since capture', async () => {
      document.body.innerHTML = `<section id="s0"><input id="i" type="text">${rows()}</section>`;
      const input = document.getElementById('i') as HTMLInputElement;
      input.value = 'secret';
      start({
        sliceSnapshot: { budgetMs: 0 },
        maskInputOptions: { text: true },
        maskInputFn: (text: string) => `[${text.length}]`,
      });
      await waitFor(input);
      input.value = 'secrets!!';
      input.setAttribute('data-x', '1');
      await settle();
      expect(full()).toHaveLength(1);
      expect(JSON.stringify(full())).not.toContain('secret');
      expect(JSON.stringify(full())).not.toContain('[3]');
    });

    it('input value: a rule that reads the element, and a value typed since the redaction', async () => {
      document.body.innerHTML = `<section id="s0"><input id="i" class="private" type="text">${rows()}</section>`;
      const input = document.getElementById('i') as HTMLInputElement;
      input.value = 'SECRET';
      start({
        sliceSnapshot: { budgetMs: 0 },
        maskInputOptions: { text: true },
        maskInputFn: (text: string, el: HTMLElement) =>
          el.classList.contains('private')
            ? '***'
            : (el as HTMLInputElement).value.slice(0, -1),
      });
      await waitFor(input);
      input.classList.remove('private');
      input.value = 'SECRET!';
      await settle();
      expect(full()).toHaveLength(1);
      expect(JSON.stringify(full())).not.toContain('SECRET');
    });

    it('input value: a field no rule masks keeps its value when it changed since capture (not starred)', async () => {
      document.body.innerHTML = `<section id="s0"><input id="i" type="text">${rows()}</section>`;
      const input = document.getElementById('i') as HTMLInputElement;
      input.value = 'abc';
      start({ sliceSnapshot: { budgetMs: 0 } });
      await waitFor(input);
      input.value = 'abcd';
      input.setAttribute('data-x', '1');
      await settle();
      expect(full()).toHaveLength(1);
      expect(JSON.stringify(full())).not.toContain('"value":"*');
      expect(JSON.stringify(full())).toContain('"value":"abc');
    });

    it('input value: a clear value captured earlier when the live one is what a constant mask makes of every value', async () => {
      document.body.innerHTML = `<section id="s0"><input id="i" class="open" type="text">${rows()}</section>`;
      const input = document.getElementById('i') as HTMLInputElement;
      input.value = 'SECRET';
      start({
        sliceSnapshot: { budgetMs: 0 },
        maskInputOptions: { text: true },
        unmaskInputSelector: '.open',
        maskInputFn: () => '***',
      });
      await waitFor(input);
      input.classList.remove('open');
      input.value = '***';
      await settle();
      expect(full()).toHaveLength(1);
      expect(all()).not.toContain('SECRET');
    });
  });

  it('runs the input rule once for a field it revalidates', async () => {
    document.body.innerHTML = `<section id="s0"><input id="c" type="checkbox" value="v">${rows()}</section>`;
    let valueCalls = 0;
    start({
      sliceSnapshot: { budgetMs: 0 },
      maskAttributeFn: (name: string, v: string) => {
        if (name === 'value') valueCalls++;
        return v;
      },
    });
    const box = document.getElementById('c')!;
    await waitFor(box);
    valueCalls = 0;
    box.setAttribute('data-x', '1'); // the field is revalidated by the pass
    await settle();
    expect(full()).toHaveLength(1);
    // the pass reaches the field as an ancestor's attribute root and in the walk: checked once
    expect(valueCalls).toBe(1);
  });
});
