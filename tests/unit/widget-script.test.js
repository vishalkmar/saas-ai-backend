import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The embed script (modules 25.05, 25.07).
 *
 * ## Why this is tested in a DOM rather than through the API
 *
 * This file is the only code in the project that runs on somebody else's
 * website. Everything that can go wrong with it goes wrong *there* — a page
 * whose CSS reaches into the widget, a browser with `localStorage` disabled, a
 * page that already defines a global with the same name — and none of that is
 * visible from a request test.
 *
 * So it is loaded into a real DOM and pushed at the things that actually break
 * widgets in the wild.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = await readFile(path.resolve(here, '../../src/widget/widget.source.js'), 'utf8');

/** A page with the widget's script tag on it, and a stubbed network. */
function makePage({ key = 'pk_web_abcdefghijklmnopqrstuvwxyz', responses = {} } = {}) {
  const dom = new JSDOM(
    `<!doctype html><html><body><p>A customer's website</p></body></html>`,
    { url: 'https://shop.example.com/pricing', runScripts: 'outside-only', pretendToBeVisual: true },
  );

  const { window } = dom;
  const calls = [];

  window.fetch = vi.fn(async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });

    const match = Object.keys(responses).find((fragment) => String(url).includes(fragment));
    const reply = match ? responses[match] : { ok: true, data: {} };

    return {
      ok: reply.ok !== false,
      json: async () => (reply.ok === false ? { error: reply.error } : { data: reply.data }),
    };
  });

  /*
   * `document.currentScript` is how the widget finds its own key and the API it
   * came from. jsdom does not set it for a script executed this way, so it is
   * defined here exactly as a browser would.
   */
  const tag = window.document.createElement('script');
  tag.src = 'https://api.example.com/v1/widget/widget.js';
  tag.setAttribute('data-key', key);
  window.document.body.appendChild(tag);

  Object.defineProperty(window.document, 'currentScript', { value: tag, configurable: true });

  return { dom, window, calls };
}

const CONFIG = {
  data: {
    agentName: 'Support',
    appearance: {
      title: 'Ask us anything',
      subtitle: 'We usually reply straight away',
      greeting: 'Hello — what can I help you with?',
      placeholder: 'Type your question…',
      primaryColor: '#2563eb',
      position: 'right',
      launcherLabel: 'Chat',
      showBranding: true,
    },
  },
};

/** Run the script in the page and wait for its bootstrap request to settle. */
async function boot(page) {
  page.window.eval(SCRIPT);
  // The widget fetches its configuration before drawing anything.
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

const shadow = (window) => window.document.querySelector('[data-agent-widget]')?.shadowRoot;

let page;

beforeEach(() => {
  page = null;
});

afterEach(() => {
  page?.dom.window.close();
});

// =============================================================================

describe('the file itself', () => {
  it('stays small enough to sit on somebody’s landing page', () => {
    /*
     * A budget, not a measurement. The widget is loaded by every visitor to
     * every customer's site, often before their own content — and the reason it
     * has no dependencies is precisely so this number stays boring. A jump here
     * means something was imported that should not have been.
     */
    expect(SCRIPT.length).toBeLessThan(20_000);
  });

  it('uses no syntax a customer’s build step might not understand', () => {
    /*
     * ESLint enforces this properly (the `src/widget/**` block is pinned to
     * ES5, so modern syntax is a parse error). This is the same rule stated
     * where somebody editing the file will read it: a customer may pass this
     * through their own minifier, and a syntax error there breaks *their* page.
     */
    const body = SCRIPT.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

    expect(body).not.toMatch(/=>/);
    expect(body).not.toMatch(/\?\?/);
    expect(body).not.toMatch(/\?\./);
    expect(body).not.toMatch(/`/);
    expect(body).not.toMatch(/\bclass\s+\w/);
  });

  it('touches nothing on the page but its own global', () => {
    // A page may already have jQuery, React, another vendor's widget and three
    // analytics scripts.
    expect(SCRIPT).toMatch(/window\.AgentWidget/);
    expect(SCRIPT).not.toMatch(/window\.\$\s*=/);
    expect(SCRIPT).not.toMatch(/document\.write/);
  });
});

describe('booting', () => {
  it('draws a launcher and nothing else', async () => {
    page = makePage({ responses: { '/config': CONFIG } });
    await boot(page);

    const root = shadow(page.window);
    expect(root).toBeTruthy();
    expect(root.querySelector('.launcher').textContent).toBe('Chat');
    // Closed until somebody opens it: a panel that opens itself on every page
    // load is the thing people hate about these.
    expect(root.querySelector('.panel')).toBeNull();
  });

  it('keeps the host page’s CSS out', async () => {
    /*
     * The reason for a shadow root. `* { all: unset }` and a global `button {}`
     * rule are both common, and either would wreck the widget on exactly the
     * sites that are hardest to debug.
     */
    page = makePage({ responses: { '/config': CONFIG } });
    await boot(page);

    const host = page.window.document.querySelector('[data-agent-widget]');
    expect(host.shadowRoot).toBeTruthy();
    expect(host.shadowRoot.querySelector('style')).toBeTruthy();
    // Nothing of the widget is reachable from the page's own document.
    expect(page.window.document.querySelector('.launcher')).toBeNull();
  });

  it('sends the key to fetch its configuration', async () => {
    page = makePage({ responses: { '/config': CONFIG } });
    await boot(page);

    expect(page.calls[0].url).toContain('/v1/widget/config');
    expect(page.calls[0].url).toContain('pk_web_');
    // The API base comes from the script's own src, so a self-hosted deployment
    // works with the same snippet.
    expect(page.calls[0].url).toMatch(/^https:\/\/api\.example\.com\//);
  });

  it('says nothing on the page when the key is wrong', async () => {
    /*
     * A misconfigured widget must not put an error box on somebody's website in
     * front of their customers. The person who needs the message is the
     * developer who pasted the snippet, and they are looking at the console.
     */
    page = makePage({
      responses: {
        '/config': { ok: false, error: { message: 'This key is not authorised for this website.' } },
      },
    });

    const warn = vi.fn();
    page.window.console.warn = warn;

    await boot(page);

    expect(page.window.document.querySelector('[data-agent-widget]')).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not authorised'));
  });

  it('does nothing at all without a key', async () => {
    page = makePage({ key: '', responses: { '/config': CONFIG } });
    page.window.document.currentScript.removeAttribute('data-key');

    await boot(page);

    expect(page.calls).toHaveLength(0);
    expect(page.window.document.querySelector('[data-agent-widget]')).toBeNull();
  });

  it('will not install itself twice', async () => {
    page = makePage({ responses: { '/config': CONFIG } });
    await boot(page);
    await boot(page);

    // A customer with the snippet in both their header and their footer should
    // get one widget, not two.
    expect(page.window.document.querySelectorAll('[data-agent-widget]')).toHaveLength(1);
  });
});

describe('a conversation', () => {
  async function open() {
    page = makePage({
      responses: {
        '/config': CONFIG,
        '/chat': { data: { answer: 'Refunds take thirty days.', answered: true, citations: [] } },
      },
    });

    await boot(page);
    shadow(page.window).querySelector('.launcher').click();
    return shadow(page.window);
  }

  it('opens with the greeting', async () => {
    const root = await open();

    expect(root.querySelector('.head h2').textContent).toBe('Ask us anything');
    expect(root.querySelector('.msg.them').textContent).toContain('what can I help you with');
    // A dialog, and announced as one.
    expect(root.querySelector('.panel').getAttribute('role')).toBe('dialog');
    expect(root.querySelector('.log').getAttribute('aria-live')).toBe('polite');
  });

  it('sends a question and shows the answer', async () => {
    const root = await open();

    root.querySelector('.form input').value = 'How long do refunds take?';
    root.querySelector('.form').dispatchEvent(new page.window.Event('submit'));

    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    const chat = page.calls.find((call) => call.url.includes('/chat'));
    expect(chat.body.question).toBe('How long do refunds take?');
    expect(chat.body.key).toContain('pk_web_');
    // The browser's own id, so the conversation survives a page change.
    expect(chat.body.sessionId).toMatch(/^w-/);

    expect(root.querySelector('.msg.me').textContent).toBe('How long do refunds take?');
    expect([...root.querySelectorAll('.msg.them')].at(-1).textContent).toBe(
      'Refunds take thirty days.',
    );
  });

  it('shows the server’s own message when something is refused', async () => {
    page = makePage({
      responses: {
        '/config': CONFIG,
        '/chat': { ok: false, error: { message: 'Too many messages. Please wait a moment.' } },
      },
    });

    await boot(page);
    const root = shadow(page.window);
    root.querySelector('.launcher').click();

    root.querySelector('.form input').value = 'hello';
    root.querySelector('.form').dispatchEvent(new page.window.Event('submit'));

    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    // Inventing a friendlier message would hide the only clue a developer has.
    expect(root.querySelector('.msg.err').textContent).toContain('Too many messages');
  });

  it('closes on Escape, and on the close button', async () => {
    const root = await open();
    expect(root.querySelector('.panel')).toBeTruthy();

    root.querySelector('.close').click();
    expect(shadow(page.window).querySelector('.panel')).toBeNull();

    shadow(page.window).querySelector('.launcher').click();
    page.window.document.dispatchEvent(
      new page.window.KeyboardEvent('keydown', { key: 'Escape' }),
    );
    expect(shadow(page.window).querySelector('.panel')).toBeNull();
  });

  it('will not send an empty question', async () => {
    const root = await open();

    root.querySelector('.form input').value = '   ';
    root.querySelector('.form').dispatchEvent(new page.window.Event('submit'));

    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(page.calls.filter((call) => call.url.includes('/chat'))).toHaveLength(0);
  });
});

describe('a browser that will not store anything', () => {
  it('still works', async () => {
    /*
     * `localStorage` throws outright in a private window on some browsers, and
     * whenever a site is embedded in a third-party iframe with cookies blocked.
     * A widget that crashes there is worse than one that forgets.
     */
    page = makePage({
      responses: {
        '/config': CONFIG,
        '/chat': { data: { answer: 'Fine.', answered: true, citations: [] } },
      },
    });

    Object.defineProperty(page.window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('The operation is insecure.');
      },
    });

    await boot(page);
    const root = shadow(page.window);
    root.querySelector('.launcher').click();

    root.querySelector('.form input').value = 'hello';
    root.querySelector('.form').dispatchEvent(new page.window.Event('submit'));

    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    const chat = page.calls.find((call) => call.url.includes('/chat'));
    // A session id all the same — in memory for this page, which is better than
    // failing.
    expect(chat.body.sessionId).toMatch(/^w-/);
  });
});

describe('appearance', () => {
  it('uses the customer’s colour and wording', async () => {
    page = makePage({
      responses: {
        '/config': {
          data: {
            agentName: 'Nina',
            appearance: {
              ...CONFIG.data.appearance,
              primaryColor: '#16a34a',
              title: 'Northwind Support',
              launcherLabel: 'Need help?',
              position: 'left',
              showBranding: false,
            },
          },
        },
      },
    });

    await boot(page);
    const root = shadow(page.window);

    expect(root.querySelector('.launcher').textContent).toBe('Need help?');
    expect(root.querySelector('style').textContent).toContain('#16a34a');
    expect(root.querySelector('style').textContent).toContain('left: 20px');

    root.querySelector('.launcher').click();
    expect(shadow(page.window).querySelector('.head h2').textContent).toBe('Northwind Support');
    expect(shadow(page.window).querySelector('.brand')).toBeNull();
  });
});
