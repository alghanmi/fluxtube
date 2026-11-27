/**
 * Decides whether a scheduled run includes Pass 2 (removal detection), from
 * the scheduled time alone so no state has to be kept between runs.
 *
 * With `PASS2_EVERY_N_RUNS = N` and a cron that fires every `M` minutes, the
 * schedule is cut into `M`-minute slots counted from the Unix epoch, and
 * Pass 2 runs in every slot whose index is a multiple of `N`. On the default
 * `*\/30` schedule with N = 4 (the default), that is the runs at 00:00,
 * 02:00, 04:00 … UTC, so a removal is noticed within 2 hours. N = 1 runs
 * Pass 2 on every run.
 *
 * The interval is read from the cron expression. Only the uniform form
 * `*\/M * * * *` (M dividing 60), or `* * * * *`, has a well-defined slot
 * length; for anything else the run always includes Pass 2, which is the
 * pre-existing behaviour and only costs quota.
 */

export interface Pass2Decision {
  run: boolean;
  /** Why the decision is what it is; logged on the run. */
  reason: 'every_run' | 'due' | 'not_due' | 'unsupported_cron';
  everyN: number;
  intervalMinutes?: number;
}

/**
 * Pass 2 cadence when `PASS2_EVERY_N_RUNS` is not set: every 4th scheduled
 * run, which on the default `*\/30` cron is once every 2 hours.
 */
export const DEFAULT_PASS2_EVERY_N_RUNS = 4;

/**
 * Parse the `PASS2_EVERY_N_RUNS` binding. Missing, empty, non-integer or
 * < 1 all mean the default, so a bad value can only delay removal
 * detection by the default interval, never stop it. Set "1" to run Pass 2
 * on every run.
 */
export function parseEveryN(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PASS2_EVERY_N_RUNS;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_PASS2_EVERY_N_RUNS;
}

/**
 * The cron's fixed interval in minutes, or `undefined` when the expression
 * is not a uniform every-M-minutes schedule.
 */
export function cronIntervalMinutes(cron: string): number | undefined {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return undefined;
  const [minute, ...rest] = fields;
  if (!rest.every((f) => f === '*')) return undefined;
  if (minute === '*') return 1;
  const match = /^\*\/(\d+)$/.exec(minute ?? '');
  if (match === null) return undefined;
  const m = Number(match[1]);
  // A step that does not divide 60 restarts at :00 every hour, so the gaps
  // between runs are uneven and slots would not line up with runs.
  if (!Number.isInteger(m) || m < 1 || 60 % m !== 0) return undefined;
  return m;
}

export function decidePass2(scheduledTime: number, cron: string, everyN: number): Pass2Decision {
  if (everyN <= 1) return { run: true, reason: 'every_run', everyN: 1 };
  const intervalMinutes = cronIntervalMinutes(cron);
  if (intervalMinutes === undefined) {
    return { run: true, reason: 'unsupported_cron', everyN };
  }
  // scheduledTime is the scheduled minute, not the (jittered) start time,
  // so the slot index is stable for a given tick.
  const slot = Math.floor(scheduledTime / (intervalMinutes * 60_000));
  const due = slot % everyN === 0;
  return { run: due, reason: due ? 'due' : 'not_due', everyN, intervalMinutes };
}
