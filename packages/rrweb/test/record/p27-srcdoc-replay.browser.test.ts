import * as fs from 'fs';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import { launchPuppeteer } from '../utils';

// Bugsee P27: `srcdoc` is never recorded, and a same-origin srcdoc iframe still replays from its serialized document
// (real Chromium: record the page, then play and seek the recording on a Replayer).
describe('srcdoc is not recorded, the iframe document still replays (real browser)', () => {
  vi.setConfig({ testTimeout: 60_000 });
  let browser: puppeteer.Browser;
  let code: string;
  beforeAll(async () => {
    browser = await launchPuppeteer();
    code = fs.readFileSync(
      path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
      'utf8',
    );
  });
  afterAll(async () => {
    await browser.close();
  });

  it('records the iframe document (masked), not the attribute, and replays it', async () => {
    const page = await browser.newPage();
    await page.goto('about:blank');
    await page.setContent(
      `<!DOCTYPE html><html><body><iframe id="f" srcdoc="<p id='p'>SRCDOC-VISIBLE</p><p class='m'>SRCDOC-MASKED</p><input id='i' value='SRCDOC-INPUT'>"></iframe></body></html>`,
    );
    await page.waitForFunction(
      () =>
        (document.getElementById('f') as HTMLIFrameElement).contentDocument
          ?.readyState === 'complete',
    );
    const result = await page.evaluate(async (src) => {
      // eslint-disable-next-line no-eval
      (0, eval)(src);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rrweb = (window as any).rrweb;
      const events: unknown[] = [];
      const stop = rrweb.record({
        emit: (e: unknown) => events.push(e),
        maskTextSelector: '.m',
        maskAllInputs: true,
      });
      await new Promise((r) => setTimeout(r, 300));
      (
        document.getElementById('f') as HTMLIFrameElement
      ).contentDocument!.getElementById('p')!.textContent = 'SRCDOC-LATER';
      await new Promise((r) => setTimeout(r, 300));
      stop();
      const recorded = JSON.stringify(events);
      let root = document.createElement('div');
      document.body.appendChild(root);
      const replayer = new rrweb.Replayer(events, {
        root,
        showWarning: false,
      });
      const frame = () =>
        root.querySelector('iframe[sandbox]') as HTMLIFrameElement;
      const innerFrame = () =>
        frame().contentDocument!.querySelector(
          'iframe',
        ) as HTMLIFrameElement | null;
      const state = () => {
        const f = innerFrame();
        const d = f?.contentDocument;
        return {
          inert: f ? f.hasAttribute('srcdoc') : null,
          text: d ? d.body?.textContent : null,
        };
      };
      replayer.play();
      await new Promise((r) => setTimeout(r, 1200));
      replayer.pause();
      const played = state();
      // a seek on a fresh replayer: the same document is built from the snapshot
      const root2 = document.createElement('div');
      document.body.appendChild(root2);
      const fresh = new rrweb.Replayer(events, {
        root: root2,
        showWarning: false,
      });
      fresh.pause(500);
      await new Promise((r) => setTimeout(r, 1000));
      root = root2;
      const seeked = state();
      return { recorded, played, seeked };
    }, code);
    expect(result.recorded).not.toContain('srcdoc');
    expect(result.recorded).not.toContain('SRCDOC-MASKED');
    expect(result.recorded).not.toContain('SRCDOC-INPUT');
    expect(result.recorded).toContain('SRCDOC-VISIBLE');
    expect(result.played.inert).toBe(false);
    expect(result.played.text).toContain('SRCDOC-LATER');
    expect(result.played.text).not.toContain('SRCDOC-MASKED');
    expect(result.seeked.inert).toBe(false);
    expect(result.seeked.text).toContain('SRCDOC-LATER');
    await page.close();
  });
});
