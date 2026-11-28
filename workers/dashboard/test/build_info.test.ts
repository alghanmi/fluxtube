import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { resetBuildInfoReport, scheduledHandler } from '../src/index';
import { resetV1Schema } from './support/schema';

// The nightly run and each isolate's first request report the release the
// dashboard Worker is running, so a dashboard left on an old release can be
// seen next to the sync Worker.

const db = (env as unknown as { DB: D1Database }).DB;
const OTLP = 'https://otlp.test';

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

interface Point {
  name: string;
  value: number;
  attributes: Record<string, string>;
}

function stubOtlp(): Point[] {
  const pushed: Point[] = [];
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

beforeEach(async () => {
  await resetV1Schema(db);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('dashboard fluxtube.build.info', () => {
  it('is pushed by the nightly run, even when the backup fails', async () => {
    const pushed = stubOtlp();
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p);
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    // No BACKUPS binding: generateBackup throws.
    await expect(
      scheduledHandler(
        { scheduledTime: Date.now(), cron: '15 4 * * *', noRetry: () => {} } as ScheduledController,
        {
          DB: db,
          INSTANCE_ID: 'example',
          GRAFANA_OTLP_URL: OTLP,
          GRAFANA_OTLP_USER: 'u',
          GRAFANA_OTLP_TOKEN: 't',
        } as unknown as Parameters<typeof scheduledHandler>[1],
        ctx,
      ),
    ).rejects.toThrow();
    await Promise.allSettled(pending);

    const info = pushed.filter((p) => p.name === 'fluxtube.build.info');
    expect(info).toHaveLength(1);
    expect(info[0]?.value).toBe(1);
    expect(info[0]?.attributes).toEqual({
      instance_id: 'example',
      service: 'dashboard',
      version: '0.0.0-dev',
      trigger: 'scheduled',
    });
  });

  describe('on the first request', () => {
    const otlpEnv = {
      DB: db,
      INSTANCE_ID: 'example',
      GRAFANA_OTLP_URL: OTLP,
      GRAFANA_OTLP_USER: 'u',
      GRAFANA_OTLP_TOKEN: 't',
    };

    function makeCtx(): { ctx: ExecutionContext; pending: Promise<unknown>[] } {
      const pending: Promise<unknown>[] = [];
      const ctx = {
        waitUntil: (p: Promise<unknown>) => {
          pending.push(p);
        },
        passThroughOnException: () => {},
      } as unknown as ExecutionContext;
      return { ctx, pending };
    }

    beforeEach(() => {
      resetBuildInfoReport();
    });

    it('is pushed once per isolate, tagged trigger=request', async () => {
      const pushed = stubOtlp();
      const first = makeCtx();
      const res = await worker.fetch(
        new Request('http://dashboard.test/api/health'),
        otlpEnv,
        first.ctx,
      );
      expect(res.status).toBe(200);
      await Promise.allSettled(first.pending);

      const second = makeCtx();
      await worker.fetch(new Request('http://dashboard.test/api/health'), otlpEnv, second.ctx);
      await Promise.allSettled(second.pending);

      const info = pushed.filter((p) => p.name === 'fluxtube.build.info');
      expect(info).toHaveLength(1);
      expect(info[0]?.attributes).toEqual({
        instance_id: 'example',
        service: 'dashboard',
        version: '0.0.0-dev',
        trigger: 'request',
      });
    });

    it('waits for a request that can ship it when OTLP is not configured', async () => {
      const pushed = stubOtlp();
      const bare = makeCtx();
      await worker.fetch(new Request('http://dashboard.test/api/health'), { DB: db }, bare.ctx);
      await Promise.allSettled(bare.pending);
      expect(pushed).toHaveLength(0);

      const configured = makeCtx();
      await worker.fetch(new Request('http://dashboard.test/api/health'), otlpEnv, configured.ctx);
      await Promise.allSettled(configured.pending);
      expect(pushed.filter((p) => p.name === 'fluxtube.build.info')).toHaveLength(1);
    });
  });
});
