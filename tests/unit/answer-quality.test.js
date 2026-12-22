import { describe, expect, it } from 'vitest';

import { DEFAULT_INSTRUCTIONS, instructionsFor } from '../../src/config/default-instructions.js';
import { buildSystemPrompt } from '../../src/config/prompts.js';
import { looksScriptRendered } from '../../src/lib/page-renderer.js';
import { answerTokens, wantsOverview } from '../../src/services/retrieval.service.js';

/** Better answers (2026-12-22): whole-site questions, app-shell pages, the recommended instructions. */

describe('questions about a whole site', () => {
  it.each([
    'show me all pages and along with the content',
    'list all routes of the website',
    'what is on each page',
    'sare pages ka content batao',
    'website ka poora content section wise',
    'how many pages does the site have',
    'site map please',
  ])('%s', (question) => expect(wantsOverview(question)).toBe(true));

  it.each(['what is the price of Kempinski?', 'how do I book a transfer', 'hello'])('not %s', (question) =>
    expect(wantsOverview(question)).toBe(false),
  );

  it('get room for a long answer', () => {
    expect(answerTokens('show me all pages', { maxTokens: 1024 })).toBe(4096);
    expect(answerTokens('give me the html code', { maxTokens: 1024 })).toBe(3072);
    expect(answerTokens('price?', { maxTokens: 1024 })).toBe(2048);
    expect(answerTokens('price?', { maxTokens: 3000 })).toBe(3000);
  });
});

describe('pages drawn by JavaScript', () => {
  const shell = '<html><head><script type="module" src="/assets/index.js"></script></head><body><div id="root"></div></body></html>';
  it('an empty app shell is opened in a browser', () => expect(looksScriptRendered(shell, 0)).toBe(true));
  it('a page with its text in the HTML is read as it is', () => {
    expect(looksScriptRendered(`<html><body><div id="root"><p>${'Real words. '.repeat(60)}</p></div><script></script></body></html>`, 720)).toBe(false);
  });
  it('a short page without scripts is not sent to a browser', () => {
    expect(looksScriptRendered('<html><body><h1>Contact</h1><p>Call us on 123 456 789 any day.</p></body></html>', 120)).toBe(false);
  });
});

describe('the recommended instructions', () => {
  it('are long enough to cover the cases, and carry the workspace name', () => {
    expect(DEFAULT_INSTRUCTIONS.split('\n').length).toBeGreaterThanOrEqual(500);
    const mine = instructionsFor('Holidays Seychelles');
    expect(mine).toContain('official AI assistant of Holidays Seychelles');
    expect(mine).not.toContain('{company}');
    // Code fences are written as fences, not escaped.
    expect(mine).toContain('```html');
    expect(mine).not.toContain('\\`');
  });

  it('never outrank the grounding rules, which still come last', () => {
    const prompt = buildSystemPrompt({ config: { systemPrompt: DEFAULT_INSTRUCTIONS, companyName: 'Acme' } });
    expect(prompt).toContain('official AI assistant of Acme');
    expect(prompt.trim().endsWith('Never write code that is not in CONTEXT.')).toBe(true);
    expect(prompt.indexOf('Answer using ONLY the numbered passages')).toBeGreaterThan(prompt.indexOf('# FINAL CHECKLIST'));
  });
});
