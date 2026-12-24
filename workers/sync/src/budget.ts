/**
 * Per-run budget of external requests.
 *
 * Cloudflare caps the external requests one Worker invocation may make: 50 on
 * the Free plan, 10,000 by default on Paid. Past the cap every `fetch` fails,
 * and the log, metric and heartbeat pushes go last, so a run that spends
 * everything on its work leaves no trace. The API clients count each request
 * here, and the budget refuses one that would eat into what the pushes need.
 *
 * https://developers.cloudflare.com/workers/platform/limits/#subrequests
 */

/** The Workers Free plan's limit. Used when `EXTERNAL_REQUEST_LIMIT` is not set. */
export const DEFAULT_REQUEST_LIMIT = 50;

/** Lowest limit a run can still make progress with. */
export const MIN_REQUEST_LIMIT = 20;

/**
 * Requests kept back for the end of a run. A failed run needs four (log push,
 * metric push, two heartbeat pings); one is spare, because a redirect counts
 * as a request of its own.
 */
export const RESERVED_FOR_REPORTING = 5;

/** The run has no external request left to spend. Never about one video or playlist. */
export class RequestBudgetError extends Error {
  constructor() {
    super('external request budget for this run is used up');
    this.name = 'RequestBudgetError';
  }
}

export class RequestBudget {
  private spent = 0;

  constructor(readonly limit: number = Infinity) {}

  /** External requests counted so far, before the final pushes. */
  get used(): number {
    return this.spent;
  }

  /** Requests the run may still make without touching the reporting reserve. */
  get remaining(): number {
    return Math.max(0, this.limit - RESERVED_FOR_REPORTING - this.spent);
  }

  /** Count one request about to be made. Throws when none is left. */
  spend(): void {
    if (this.remaining < 1) throw new RequestBudgetError();
    this.spent++;
  }
}

/**
 * Parse the `EXTERNAL_REQUEST_LIMIT` binding. Missing, empty, non-integer or
 * too small all mean the Free plan's limit, which is safe on every plan.
 */
export function parseRequestLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_REQUEST_LIMIT;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= MIN_REQUEST_LIMIT ? n : DEFAULT_REQUEST_LIMIT;
}
