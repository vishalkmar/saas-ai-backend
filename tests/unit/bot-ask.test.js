import { describe, expect, it } from 'vitest';

import {
  choiceHandles,
  choiceMessage,
  dateBounds,
  dateMessage,
  parseDate,
  readChoice,
  readDate,
  readRating,
  suggestedDates,
  todayIn,
} from '../../src/lib/bot-ask.js';

/**
 * The choice, date and rating questions (2026-11-18), without a database.
 * "Today" is fixed so every case is about the rule, not the calendar.
 */

const TODAY = '2026-11-18'; // a Wednesday
const id = (value) => value;

describe('reading a typed date', () => {
  it.each([
    ['2026-12-25', '2026-12-25'],
    ['25/12/2026', '2026-12-25'],
    ['25-12-26', '2026-12-25'],
    ['25.12.2026', '2026-12-25'],
    ['3/4/2027', '2027-04-03'], // day first
    ['25 Dec 2026', '2026-12-25'],
    ['25th December', '2026-12-25'],
    ['Dec 25, 2027', '2027-12-25'],
    ['today', TODAY],
    ['Tomorrow', '2026-11-19'],
    ['yesterday', '2026-11-17'],
  ])('%s → %s', (input, expected) => {
    expect(parseDate(input, TODAY)).toBe(expected);
  });

  it('reads a date without a year as the next time it comes round', () => {
    expect(parseDate('20/11', TODAY)).toBe('2026-11-20');
    expect(parseDate('10/11', TODAY)).toBe('2027-11-10');
    expect(parseDate('5 Jan', TODAY)).toBe('2027-01-05');
  });

  it.each(['31/02/2027', '2026-13-01', '0/5/2026', 'next week', '', 'hello'])('refuses %s', (input) => {
    expect(parseDate(input, TODAY)).toBeNull();
  });
});

describe('a date question', () => {
  it('suggests the coming days inside its bounds, labelled as people say them', () => {
    expect(suggestedDates({ allow: 'future', suggestDays: 3 }, TODAY)).toEqual([
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
    ]);
    expect(suggestedDates({ allow: 'past', suggestDays: 2 }, TODAY)).toEqual(['2026-11-18', '2026-11-17']);
    expect(suggestedDates({ minDate: '2026-11-20', suggestDays: 2 }, TODAY)).toEqual([
      '2026-11-20',
      '2026-11-21',
    ]);

    const message = dateMessage({ question: 'When?', suggestDays: 3 }, id, TODAY);
    expect(message.items.map((item) => item.title)).toEqual(['Today', 'Tomorrow', 'Fri, 20 Nov']);
    expect(message.items[2].id).toBe('date:2026-11-20');
    expect(message.footer).toMatch(/type a date/);
  });

  it('keeps to the tighter of "future" and a minimum date', () => {
    expect(dateBounds({ allow: 'future', minDate: '2026-01-01' }, TODAY)).toEqual({ min: TODAY, max: null });
    expect(dateBounds({ allow: 'future', minDate: '2026-12-01' }, TODAY)).toEqual({
      min: '2026-12-01',
      max: null,
    });
  });

  it('takes a tapped date or a typed one, and refuses one out of range', () => {
    expect(readDate({}, { replyId: 'date:2026-11-21' }, TODAY)).toEqual({
      handle: 'next',
      value: '2026-11-21',
    });
    expect(readDate({ allow: 'future' }, { text: '01/01/2020' }, TODAY)).toMatchObject({
      handle: 'invalid',
      retry: true,
    });
    expect(readDate({ maxDate: '2026-12-31' }, { text: '2/1/2027' }, TODAY)).toMatchObject({
      handle: 'invalid',
    });
  });

  it('knows what today is in a given time zone', () => {
    // 20:00 UTC on the 18th is already the 19th in India.
    expect(todayIn('Asia/Kolkata', new Date('2026-11-18T20:00:00Z'))).toBe('2026-11-19');
    expect(todayIn('UTC', new Date('2026-11-18T20:00:00Z'))).toBe('2026-11-18');
  });
});

describe('a choice question', () => {
  const options = [
    { id: 'h', label: 'Hotel', value: 'hotel' },
    { id: 'e', label: 'Excursion' },
  ];

  it('has one outlet per option, "other" only when allowed, and "skipped"', () => {
    expect(choiceHandles({ options })).toEqual(['opt:h', 'opt:e', 'next', 'timeout']);
    expect(choiceHandles({ options, allowOther: true })).toEqual([
      'opt:h',
      'opt:e',
      'other',
      'next',
      'timeout',
    ]);
  });

  it('is buttons for three short options, a list otherwise', () => {
    expect(choiceMessage({ question: 'Q', options }, id).type).toBe('buttons');
    expect(
      choiceMessage(
        { question: 'Q', options: [...options, { id: 'x', label: 'Transfer' }, { id: 'y', label: 'Car' }] },
        id,
      ).type,
    ).toBe('list');
    expect(
      choiceMessage({ question: 'Q', options: [{ id: 'z', label: 'A label far too long for a button' }] }, id)
        .type,
    ).toBe('list');
  });

  it('matches a tap, the label, the value, or the number; stores the value', () => {
    expect(readChoice({ options }, { replyId: 'e' })).toEqual({ handle: 'opt:e', value: 'Excursion' });
    expect(readChoice({ options }, { text: '  hotel ' })).toEqual({ handle: 'opt:h', value: 'hotel' });
    expect(readChoice({ options }, { text: '2' })).toEqual({ handle: 'opt:e', value: 'Excursion' });
  });

  it('sends anything else to "other" when allowed, and otherwise asks again', () => {
    expect(readChoice({ options, allowOther: true }, { text: 'A villa' })).toEqual({
      handle: 'other',
      value: 'A villa',
    });
    expect(readChoice({ options }, { text: 'A villa' })).toMatchObject({ handle: 'invalid', retry: true });
    expect(readChoice({ options, allowOther: true }, { text: '' })).toMatchObject({ retry: true });
  });
});

describe('a rating question', () => {
  it.each([
    [{ replyId: 'rate:4' }, 4],
    [{ text: '5' }, 5],
    [{ text: '3/5' }, 3],
    [{ text: '⭐⭐' }, 2],
    [{ text: 'Excellent' }, 5],
  ])('%j → %i', (message, score) => {
    expect(readRating({}, message)).toMatchObject({ value: score });
  });

  it('routes a low score down its own path, and asks again on nonsense', () => {
    expect(readRating({ lowThreshold: 2 }, { text: '2' })).toEqual({ handle: 'low', value: 2 });
    expect(readRating({ lowThreshold: 2 }, { text: '3' })).toEqual({ handle: 'next', value: 3 });
    expect(readRating({}, { text: '9' })).toMatchObject({ retry: true });
  });
});
