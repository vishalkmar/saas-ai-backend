import { describe, expect, it } from 'vitest';

import { splitCode } from '../../src/parsers/chunk.js';
import { wantsCode } from '../../src/services/retrieval.service.js';
import { splitAnswer } from '../../src/services/public-api.service.js';

/** 2026-12-10: code questions, code passages and the API's code field. */

describe('wantsCode', () => {
  it.each([
    'Give me the landing page code',
    'landing page ka source code do',
    'show the html of the pricing page',
    'what is the markup of the hero section?',
  ])('recognises %s', (question) => expect(wantsCode(question)).toBe(true));

  it.each(['What are your prices?', 'Do you deliver on Sundays?'])('ignores %s', (question) =>
    expect(wantsCode(question)).toBe(false),
  );
});

describe('splitAnswer', () => {
  it('separates the explanation from each code block', () => {
    const { description, code } = splitAnswer(
      'The hero section:\n\n```html\n<section>\n  <h1>Hi</h1>\n</section>\n```\n\nIt shows the headline.\n\n```css\n.hero{}\n```',
    );
    expect(description).toBe('The hero section:\n\nIt shows the headline.');
    expect(code).toEqual([
      { language: 'html', content: '<section>\n  <h1>Hi</h1>\n</section>' },
      { language: 'css', content: '.hero{}' },
    ]);
  });

  it('leaves an answer without code alone', () => {
    expect(splitAnswer('We deliver every day.')).toEqual({ description: 'We deliver every day.', code: [] });
  });
});

describe('splitCode', () => {
  it('cuts long code on line boundaries and keeps every character', () => {
    const code = Array.from({ length: 400 }, (_, i) => `  <li>Item ${i}</li>`).join('\n');
    const parts = splitCode(code, 1000);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length <= 1000)).toBe(true);
    expect(parts.join('\n')).toBe(code);
  });
});
