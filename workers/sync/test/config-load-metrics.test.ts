import { env as testEnv } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/types';
import { resetV1Schema } from './testdb';

// A run that cannot load its runtime config never reaches runSync. It must
// still report a `fluxtube.runs` point, or Grafana shows a gap that reads as
// "idle" rather than "failing".

const db = (testEnv as unknown as { DB: D1Database }).DB;
const OTLP = 'https://otlp.test';

interface PushedPoint {
  name: string;
  value: number;
  attributes: Record<string, string>;
}

interface OtlpBody {
  resourceMetrics: Array<{
    scopeMetrics: Array<{
      metrics: Array<{
        name: string;
        gauge: {
          dataPoints: Array<{
            asDouble: number;
            attributes: Array<{ key: string; value: { stringValue: string } }>;
          }>;
        };
      }>;
    }>;
  }>;
}

function stubOtlp(): PushedPoint[] {
  const pushed: PushedPoint[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== OTLP) throw new Error(`unexpected fetch in test: ${url.href}`);
      const body = JSON.parse(String(init?.body)) as OtlpBody;
      for (const rm of body.resourceMetrics) {
        for (const sm of rm.scopeMetrics) {
          for (const m of sm.metrics) {
            for (const dp of m.gauge.dataPoints) {
              pushed.push({
                name: m.name,
                value: dp.asDouble,
                attributes: Object.fromEntries(
                  dp.attributes.map((a) => [a.key, a.value.stringValue]),
                ),
              });
            }
          }
        }
      }
      return new Response('{}', { status: 200 });
    }),
  );
  return pushed;
}

function collectingCtx(): ExecutionContext & { drain: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
    passThroughOnException: () => {},
    drain: async () => {
      await Promise.allSettled(pending);
    },
  } as unknown as ExecutionContext & { drain: () => Promise<void> };
}

/** Env-managed config whose mapping does not parse, so loadRuntimeConfig throws. */
function brokenEnv(): Env {
  return {
    DB: db,
    MINIFLUX_URL: 'https://miniflux.test',
    MINIFLUX_API_TOKEN: 'mf-token',
    CATEGORY_PLAYLIST_MAPPING: 'not-json',
    YOUTUBE_CLIENT_ID: 'yt-cid',
    YOUTUBE_CLIENT_SECRET: 'yt-cs',
    YOUTUBE_REFRESH_TOKEN: 'yt-rt',
    MANUAL_TRIGGER_TOKEN: 'trigger',
    SYNC_LOG_LEVEL: 'error',
    INSTANCE_ID: 'test',
    GRAFANA_OTLP_URL: OTLP,
    GRAFANA_OTLP_USER: 'otlp-user',
    GRAFANA_OTLP_TOKEN: 'otlp-token',
  };
}

const controller = {
  scheduledTime: Date.now(),
  cron: '*/30 * * * *',
  noRetry: () => {},
} as unknown as ScheduledController;

beforeEach(async () => {
  await resetV1Schema(db);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('scheduled: config-load failure', () => {
  it('pushes fluxtube.runs{outcome="fatal_config"} and still rethrows', async () => {
    const pushed = stubOtlp();
    const ctx = collectingCtx();

    await expect(worker.scheduled(controller, brokenEnv(), ctx)).rejects.toThrow();
    await ctx.drain();

    const runs = pushed.filter((p) => p.name === 'fluxtube.runs');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.value).toBe(1);
    expect(runs[0]?.attributes['outcome']).toBe('fatal_config');
    expect(runs[0]?.attributes['instance_id']).toBe('test');
    // Counted by the missed-runs rule as a run that happened.
    expect(runs[0]?.attributes['trigger']).toBe('scheduled');
  });

  it('reports the running release as fluxtube.build.info', async () => {
    const pushed = stubOtlp();
    const ctx = collectingCtx();

    await expect(worker.scheduled(controller, brokenEnv(), ctx)).rejects.toThrow();
    await ctx.drain();

    const info = pushed.filter((p) => p.name === 'fluxtube.build.info');
    expect(info).toHaveLength(1);
    expect(info[0]?.value).toBe(1);
    expect(info[0]?.attributes).toEqual({
      instance_id: 'test',
      service: 'sync',
      trigger: 'scheduled',
      version: '0.0.0-dev',
    });
  });
});
