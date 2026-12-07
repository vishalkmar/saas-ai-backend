import { describe, expect, it } from 'vitest';

import {
  bestMatch,
  pairsFromRows,
  pairsFromText,
  similarity,
  splitVariations,
} from '../../src/lib/qa-match.js';

/** Trained questions (2026-11-18): when a typed answer is sent word for word. */

describe('matching a visitor question to a trained one', () => {
  it.each([
    ['What are your timings?', 'what r ur timing'],
    ['What are your timings?', 'timmings kya hai'],
    ['Where is your office?', 'office kaha hai'],
    ['Where is your office?', 'where is ur ofice'],
    ['What is the price of the gold plan?', 'gold plan price'],
    ['How do I reset my password?', 'reset password'],
    ['Is parking available?', 'parking available hai kya'],
    ['Who are you?', 'who are you?'],
  ])('"%s" answers "%s"', (trained, asked) => {
    expect(similarity(trained, asked)).toBeGreaterThanOrEqual(0.8);
  });

  it.each([
    ['What are your timings?', 'What are your timings on Sunday?'],
    ['Do you deliver to Pune?', 'Do you deliver to Mumbai?'],
    ['What is the price of the gold plan?', 'What is the price of the silver plan?'],
    ['How do I reset my password?', 'How do I change my email?'],
    ['What is your refund policy?', 'What is your return policy?'],
    ['Plan 2024 price', 'Plan 2025 price'],
  ])('"%s" does not answer "%s"', (trained, asked) => {
    expect(similarity(trained, asked)).toBeLessThan(0.8);
  });

  it('checks the variations too, and picks the closest pair', () => {
    const entries = [
      { id: 1, question: 'What are your timings?', variations: ['When are you open?'] },
      { id: 2, question: 'Where are you located?', variations: ['address', 'office kaha hai'] },
    ];
    expect(bestMatch('when r u open', entries)).toMatchObject({
      entry: { id: 1 },
      matched: 'When are you open?',
    });
    expect(bestMatch('Address?', entries)).toMatchObject({ entry: { id: 2 }, score: 1 });
    expect(bestMatch('Do you sell gift cards?', entries)).toBeNull();
  });
});

describe('reading pairs in', () => {
  it('reads Q:/A: blocks with multi-line answers and variations', () => {
    const { pairs, skipped } = pairsFromText(
      [
        'Q: What are your timings?',
        'A: 10am to 7pm.',
        'Closed on Sundays.',
        'V: When are you open? | Opening hours',
        '',
        'Q: Where are you?',
        'A: MG Road, Pune.',
        '',
        'Q: A question with no answer',
      ].join('\n'),
    );
    expect(pairs).toEqual([
      {
        question: 'What are your timings?',
        answer: '10am to 7pm.\nClosed on Sundays.',
        variations: ['When are you open?', 'Opening hours'],
      },
      { question: 'Where are you?', answer: 'MG Road, Pune.', variations: [] },
    ]);
    expect(skipped).toBe(1);
  });

  it('reads one pair per line, split by a bar or a tab (a copy from a sheet)', () => {
    const { pairs } = pairsFromText('Timings? | 10 to 7 | Hours\nParking?\tYes, free');
    expect(pairs).toEqual([
      { question: 'Timings?', answer: '10 to 7', variations: ['Hours'] },
      { question: 'Parking?', answer: 'Yes, free', variations: [] },
    ]);
  });

  it('finds the columns by their header, in any order', () => {
    const { pairs } = pairsFromRows([
      ['Answer', 'Variations', 'Question'],
      ['10 to 7', 'Hours; When open', 'Timings?'],
      ['', '', 'No answer here'],
    ]);
    expect(pairs).toEqual([{ question: 'Timings?', answer: '10 to 7', variations: ['Hours', 'When open'] }]);
  });

  it('uses the first two columns when there is no header', () => {
    expect(pairsFromRows([['Timings?', '10 to 7']]).pairs).toEqual([
      { question: 'Timings?', answer: '10 to 7', variations: [] },
    ]);
  });

  it('drops blank and repeated variations, and the question itself', () => {
    expect(splitVariations('Hours | hours |  | Timings?', 'Timings?')).toEqual(['Hours']);
  });
});
