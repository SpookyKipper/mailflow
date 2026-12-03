import { afterEach, describe, expect, it } from 'vitest';
import { autoBackfillDisabled, backfillDays, backfillSearch, backfillSince } from './backfillPolicy.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const now = Date.parse('2026-03-10T12:00:00Z');

describe('DISABLE_AUTO_BACKFILL', () => {
  it.each([[undefined], [''], ['false'], ['0'], ['no'], ['off'], ['nonsense']])(
    'leaves automatic backfill on for %s',
    value => expect(autoBackfillDisabled({ DISABLE_AUTO_BACKFILL: value })).toBe(false),
  );
  it.each([['true'], ['TRUE'], [' true '], ['1'], ['yes'], ['on']])(
    'turns automatic backfill off for %s',
    value => expect(autoBackfillDisabled({ DISABLE_AUTO_BACKFILL: value })).toBe(true),
  );
});

describe('BACKFILL_DAYS', () => {
  it.each([[undefined], [''], ['0'], ['-5'], ['30 days'], ['abc']])(
    'is no window for %s, so the whole mailbox is covered',
    value => {
      expect(backfillDays({ BACKFILL_DAYS: value })).toBe(null);
      expect(backfillSince({ env: { BACKFILL_DAYS: value }, now })).toBe(null);
      expect(backfillSearch({ env: { BACKFILL_DAYS: value }, now })).toEqual({ all: true });
    },
  );
  it('reads a positive count of days', () => {
    expect(backfillDays({ BACKFILL_DAYS: ' 30 ' })).toBe(30);
    expect(backfillSince({ env: { BACKFILL_DAYS: '30' }, now })).toEqual(new Date(now - 30 * DAY_MS));
  });
  it('asks the server for mail since that date', () => {
    expect(backfillSearch({ env: { BACKFILL_DAYS: '7' }, now })).toEqual({ since: new Date(now - 7 * DAY_MS) });
  });
  it('reads the process environment when none is given', () => {
    const previous = process.env.BACKFILL_DAYS;
    process.env.BACKFILL_DAYS = '14';
    try {
      expect(backfillDays()).toBe(14);
    } finally {
      if (previous === undefined) delete process.env.BACKFILL_DAYS; else process.env.BACKFILL_DAYS = previous;
    }
  });
});

describe('the two settings together', () => {
  let previous;
  afterEach(() => {
    for (const [key, value] of Object.entries(previous || {})) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  it('a disabled automatic backfill still has a window a manual one can use', () => {
    previous = { DISABLE_AUTO_BACKFILL: process.env.DISABLE_AUTO_BACKFILL, BACKFILL_DAYS: process.env.BACKFILL_DAYS };
    process.env.DISABLE_AUTO_BACKFILL = 'true';
    process.env.BACKFILL_DAYS = '3';
    expect(autoBackfillDisabled()).toBe(true);
    expect(backfillSearch({ now })).toEqual({ since: new Date(now - 3 * DAY_MS) });
  });
});
