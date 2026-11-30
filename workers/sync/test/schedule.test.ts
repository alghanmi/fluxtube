import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PASS2_EVERY_N_RUNS,
  cronIntervalMinutes,
  decidePass2,
  parseEveryN,
} from '../src/schedule';

const HALF_HOUR = 30 * 60_000;
// 2026-01-01T00:00:00Z — a multiple of 2 h since the epoch.
const MIDNIGHT = Date.UTC(2026, 0, 1);

describe('parseEveryN', () => {
  it('defaults to 4 when unset, empty or invalid', () => {
    expect(DEFAULT_PASS2_EVERY_N_RUNS).toBe(4);
    for (const raw of [undefined, '', '  ', '0', '-2', '1.5', 'four']) {
      expect(parseEveryN(raw)).toBe(4);
    }
  });

  it('accepts a positive integer', () => {
    expect(parseEveryN('1')).toBe(1);
    expect(parseEveryN('4')).toBe(4);
    expect(parseEveryN(' 2 ')).toBe(2);
  });
});

describe('cronIntervalMinutes', () => {
  it('reads uniform every-M-minutes schedules', () => {
    expect(cronIntervalMinutes('*/30 * * * *')).toBe(30);
    expect(cronIntervalMinutes('*/15 * * * *')).toBe(15);
    expect(cronIntervalMinutes('* * * * *')).toBe(1);
  });

  it('rejects schedules without a fixed slot length', () => {
    expect(cronIntervalMinutes('*/7 * * * *')).toBeUndefined(); // 7 does not divide 60
    expect(cronIntervalMinutes('0,30 * * * *')).toBeUndefined();
    expect(cronIntervalMinutes('*/30 8-22 * * *')).toBeUndefined();
    expect(cronIntervalMinutes('15 4 * * *')).toBeUndefined();
    expect(cronIntervalMinutes('garbage')).toBeUndefined();
  });
});

describe('decidePass2', () => {
  it('N = 1 runs Pass 2 on every run', () => {
    for (let i = 0; i < 8; i++) {
      expect(decidePass2(MIDNIGHT + i * HALF_HOUR, '*/30 * * * *', 1).run).toBe(true);
    }
  });

  it('N = 4 on */30 runs Pass 2 once every 2 hours, on the even hour', () => {
    const runs = [];
    for (let i = 0; i < 8; i++) {
      runs.push(decidePass2(MIDNIGHT + i * HALF_HOUR, '*/30 * * * *', 4).run);
    }
    expect(runs).toEqual([true, false, false, false, true, false, false, false]);
  });

  it('ignores sub-slot offsets in the scheduled time', () => {
    expect(decidePass2(MIDNIGHT + 59_000, '*/30 * * * *', 4).run).toBe(true);
    expect(decidePass2(MIDNIGHT + HALF_HOUR + 1, '*/30 * * * *', 4).run).toBe(false);
  });

  it('falls back to every run on a schedule without a fixed interval', () => {
    const d = decidePass2(MIDNIGHT + HALF_HOUR, '0,30 * * * *', 4);
    expect(d).toMatchObject({ run: true, reason: 'unsupported_cron' });
  });
});
