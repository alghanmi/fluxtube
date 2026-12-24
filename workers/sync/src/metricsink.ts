/**
 * Buffered metric sample queued for shipping to Grafana Cloud's OTLP/HTTP
 * gateway. Each sample becomes one data point on a gauge metric. Samples
 * with the same `name` are grouped into a single OTLP `metric` entry
 * sharing a `dataPoints` array.
 */
export interface MetricSample {
  /**
   * Dot-style metric name (`fluxtube.items.added`). Mimir's OTLP receiver
   * converts dots to underscores so PromQL queries use `fluxtube_items_added`.
   */
  name: string;
  value: number;
  ts: Date;
  /**
   * Optional per-point attributes, e.g. `{ outcome: 'success' }` on the
   * `fluxtube.runs` metric. Become Prometheus labels.
   */
  attributes?: Record<string, string>;
}

export interface MetricsSink {
  push(sample: MetricSample): void;
  flush(ctx: ExecutionContext): void;
}

export interface OtlpConfig {
  /**
   * Base URL of the Grafana Cloud OpenTelemetry gateway, e.g.
   * `https://otlp-gateway-prod-<region>.grafana.net/otlp`. The sink
   * appends `/v1/metrics` if the URL doesn't already end with it, so
   * both forms work.
   */
  baseUrl: string;
  userId: string;
  apiToken: string;
  /**
   * Resource-level attributes attached to every sample.
   * Conventionally `{ 'service.name': 'fluxtube', 'service.namespace':
   * 'production', 'service.instance.id': '<stable worker name>',
   * run_id: '<per-invocation uuid>' }`. Keep `service.instance.id` stable:
   * it becomes the Prometheus `instance` label, so a per-run value would
   * split every gauge into one single-sample series per run.
   */
  resourceAttributes: Record<string, string>;
}

/**
 * OTLP/HTTP JSON metrics sink for Grafana Cloud (Mimir-backed).
 *
 * Endpoint: `POST <baseUrl>/v1/metrics`, Basic auth `<userId>:<apiToken>`.
 * Payload follows the OpenTelemetry protocol JSON encoding for metrics —
 * see https://opentelemetry.io/docs/specs/otlp/#otlphttp.
 *
 * All metrics are emitted as gauges; cumulative counters would require
 * cross-invocation state which Workers can't carry cheaply. Aggregate
 * via `sum_over_time(metric[range])` in PromQL.
 *
 * Push is in-memory only; no network until `flush(ctx)`. Failures log a
 * warn callback but never throw — Grafana being down must not affect
 * the sync run.
 */
export class OtlpMetricsSink implements MetricsSink {
  private buffer: MetricSample[] = [];

  constructor(
    private readonly config: OtlpConfig,
    private readonly warn: (event: string, fields?: Record<string, unknown>) => void,
  ) {}

  push(sample: MetricSample): void {
    this.buffer.push(sample);
  }

  flush(ctx: ExecutionContext): void {
    if (this.buffer.length === 0) return;
    const samples = this.buffer;
    this.buffer = [];
    ctx.waitUntil(this.shipAndForget(samples));
  }

  private async shipAndForget(samples: MetricSample[]): Promise<void> {
    const url = this.endpointUrl();
    const credentials =
      typeof btoa === 'function'
        ? btoa(`${this.config.userId}:${this.config.apiToken}`)
        : Buffer.from(`${this.config.userId}:${this.config.apiToken}`).toString('base64');

    const body = JSON.stringify(buildOtlpPayload(samples, this.config.resourceAttributes));

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Basic ${credentials}`,
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '<no body>');
        this.warn('otlp_push_failed', {
          status: res.status,
          body: text.slice(0, 200),
        });
      }
    } catch (err) {
      this.warn('otlp_push_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private endpointUrl(): string {
    const trimmed = this.config.baseUrl.replace(/\/+$/, '');
    return trimmed.endsWith('/v1/metrics') ? trimmed : `${trimmed}/v1/metrics`;
  }
}

/**
 * Build the OTLP/HTTP JSON payload from buffered samples. Samples sharing
 * the same `name` are grouped into one metric with multiple `dataPoints`.
 * Exported for tests; not part of the public sink interface.
 */
export function buildOtlpPayload(
  samples: MetricSample[],
  resourceAttributes: Record<string, string>,
): OtlpPayload {
  const byName = new Map<string, MetricSample[]>();
  for (const sample of samples) {
    const list = byName.get(sample.name);
    if (list === undefined) {
      byName.set(sample.name, [sample]);
    } else {
      list.push(sample);
    }
  }

  const metrics: OtlpMetric[] = [];
  for (const [name, points] of byName) {
    metrics.push({
      name,
      gauge: {
        dataPoints: points.map((p) => ({
          timeUnixNano: toNanoTimestamp(p.ts),
          asDouble: p.value,
          attributes: toAttributes(p.attributes),
        })),
      },
    });
  }

  return {
    resourceMetrics: [
      {
        resource: { attributes: toAttributes(resourceAttributes) },
        scopeMetrics: [
          {
            scope: { name: '@fluxtube/sync' },
            metrics,
          },
        ],
      },
    ],
  };
}

/**
 * Values of the `outcome` label on `fluxtube.runs`. `fatal_config` is a
 * run that could not load its runtime config, so it never reached
 * `runSync`; the other `fatal_*` values are a `runSync` that threw.
 */
export type RunOutcome =
  'success' | 'fatal_config' | 'fatal_invalid_grant' | 'fatal_quota_exhausted' | 'fatal_other';

/**
 * Push the gauge samples that summarise one `runSync` invocation onto
 * the sink: 11 fixed gauges, plus the backlog gauges when the summary
 * carries them (one `fluxtube.playlist.items` / `fluxtube.tracked.rows`
 * sample per playlist, one `fluxtube.unread.entries` per category, and
 * the `fluxtube.pass2.pending_removals` / `fluxtube.pairs.skipped`
 * scalars). All samples share the same timestamp so they line up on the
 * dashboard's time axis. `outcome` labels the `fluxtube.runs` gauge.
 *
 * `fluxtube.tracked.rows` and `fluxtube.pass2.pending_removals` measure
 * what Pass 2 found, so they are left out of a run that skipped Pass 2
 * (`pass2_ran: false`, see `PASS2_EVERY_N_RUNS`): a 0 there would read as
 * "nothing pending" when nothing was checked. Rules and panels over them
 * use a window longer than the Pass 2 interval.
 */
export function emitRunMetrics(
  sink: MetricsSink,
  summary: RunMetricsInput,
  outcome: RunOutcome,
  ts: Date,
  commonAttributes?: Record<string, string>,
): void {
  const push = (name: string, value: number, attributes?: Record<string, string>): void => {
    // Merge commonAttributes (e.g. instance_id) with per-metric attributes.
    // These become series labels on the Prometheus side, which is what a
    // dashboard's label_values() template variable actually queries.
    // Resource attributes only land on target_info, not on individual
    // metric series, so they can't drive template variables.
    const merged: Record<string, string> | undefined =
      commonAttributes || attributes
        ? { ...(commonAttributes ?? {}), ...(attributes ?? {}) }
        : undefined;
    sink.push({ name, value, ts, ...(merged ? { attributes: merged } : {}) });
  };

  push('fluxtube.items.added', summary.added);
  push('fluxtube.items.marked_read', summary.marked_read);
  push('fluxtube.items.skipped_tracked', summary.skipped_tracked);
  push('fluxtube.items.skipped_existing_in_playlist', summary.skipped_existing_in_playlist);
  push('fluxtube.items.skipped_unavailable', summary.skipped_unavailable);
  push('fluxtube.items.skipped_shorts', summary.skipped_shorts);
  push('fluxtube.errors.entry', summary.entry_errors);
  push('fluxtube.errors.removal', summary.removal_errors);
  push('fluxtube.quota.used', summary.quota_used);
  push('fluxtube.run.duration_seconds', summary.duration_ms / 1000);
  push('fluxtube.runs', 1, { outcome });

  for (const [playlistId, n] of Object.entries(summary.playlist_items ?? {})) {
    push('fluxtube.playlist.items', n, { playlist_id: playlistId });
  }
  const pass2Ran = summary.pass2_ran !== false;
  if (pass2Ran) {
    for (const [playlistId, n] of Object.entries(summary.tracked_rows ?? {})) {
      push('fluxtube.tracked.rows', n, { playlist_id: playlistId });
    }
  }
  for (const [category, n] of Object.entries(summary.unread_entries ?? {})) {
    push('fluxtube.unread.entries', n, { category });
  }
  if (pass2Ran && summary.pass2_pending_removals !== undefined) {
    push('fluxtube.pass2.pending_removals', summary.pass2_pending_removals);
  }
  if (summary.pairs_skipped !== undefined) {
    push('fluxtube.pairs.skipped', summary.pairs_skipped);
  }
  if (summary.deferred !== undefined) push('fluxtube.items.deferred', summary.deferred);
  if (summary.requests_used !== undefined) {
    push('fluxtube.requests.used', summary.requests_used);
  }
}

/**
 * Push `fluxtube.build.info` = 1, labelled with the Worker (`service`) and
 * the release it is running (`version`). `service.version` alone is a
 * resource attribute, which lands on `target_info` rather than on a metric
 * series, so it cannot be compared against `fluxtube_deploys{version}` or
 * across Workers. This gauge can.
 */
export function emitBuildInfo(
  sink: MetricsSink,
  service: 'sync' | 'dashboard',
  version: string,
  ts: Date,
  commonAttributes: Record<string, string>,
): void {
  sink.push({
    name: 'fluxtube.build.info',
    value: 1,
    ts,
    attributes: { ...commonAttributes, service, version },
  });
}

/**
 * Same as a `RunSummary` from sync.ts. Re-declared here to keep this
 * module free of imports from the sync core so it can be unit-tested
 * without dragging in D1 / Worker globals.
 */
export interface RunMetricsInput {
  added: number;
  marked_read: number;
  skipped_tracked: number;
  skipped_existing_in_playlist: number;
  skipped_unavailable: number;
  skipped_shorts: number;
  entry_errors: number;
  removal_errors: number;
  quota_used: number;
  duration_ms: number;
  // Backlog gauges. Optional so a caller with only the run counters (for
  // example a partial summary from an aborted run) can still emit.
  playlist_items?: Record<string, number>;
  tracked_rows?: Record<string, number>;
  unread_entries?: Record<string, number>;
  pass2_pending_removals?: number;
  pairs_skipped?: number;
  deferred?: number;
  requests_used?: number;
  /**
   * False when the run left out Pass 2. Omitted means it ran, for callers
   * without the field.
   */
  pass2_ran?: boolean;
}

function toAttributes(attrs: Record<string, string> | undefined): OtlpAttribute[] {
  if (attrs === undefined) return [];
  return Object.entries(attrs).map(([key, value]) => ({
    key,
    value: { stringValue: value },
  }));
}

function toNanoTimestamp(date: Date): string {
  return `${date.getTime()}000000`;
}

// ── OTLP/HTTP JSON schema (subset) ───────────────────────────────────────────
// https://opentelemetry.io/docs/specs/otlp/#otlphttp

interface OtlpAttribute {
  key: string;
  value: { stringValue: string };
}

interface OtlpDataPoint {
  timeUnixNano: string;
  asDouble: number;
  attributes: OtlpAttribute[];
}

interface OtlpMetric {
  name: string;
  gauge: { dataPoints: OtlpDataPoint[] };
}

interface OtlpScopeMetrics {
  scope: { name: string };
  metrics: OtlpMetric[];
}

interface OtlpResourceMetrics {
  resource: { attributes: OtlpAttribute[] };
  scopeMetrics: OtlpScopeMetrics[];
}

export interface OtlpPayload {
  resourceMetrics: OtlpResourceMetrics[];
}
