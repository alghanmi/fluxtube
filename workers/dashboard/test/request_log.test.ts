import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app, { scheduledHandler } from '../src/index';
import { signSession } from '../src/auth/session';
import { AdminPasskeyRepo } from '../src/repos/admin_passkey';
import { resetV1Schema, seedSessionPasskey, TEST_KEYCHAIN_JSON } from './support/schema';

// The dashboard Worker ships an audit trail of admin actions to Loki. These
// tests drive real routes with the GRAFANA_LOKI_* bindings set, capture the
// push, and check both what is logged and what must never be.

const db = (env as unknown as { DB: D1Database }).DB;
const HMAC_KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
const BEARER = 'operator-bearer-token';
const LOKI = 'https://loki.test';

type AppEnv = Parameters<typeof app.fetch>[1];

interface LokiPush {
  streams: Array<{ stream: Record<string, string>; values: Array<[string, string]> }>;
}

interface Captured {
  pushes: LokiPush[];
  raw: string[];
}

function stubLoki(): Captured {
  const captured: Captured = { pushes: [], raw: [] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== LOKI) throw new Error(`unexpected fetch in test: ${url.href}`);
      const body = String(init?.body);
      captured.raw.push(body);
      captured.pushes.push(JSON.parse(body) as LokiPush);
      return new Response(null, { status: 204 });
    }),
  );
  return captured;
}

function collectingCtx(): ExecutionContext & { drain: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  return {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
    passThroughOnException: () => {},
    props: {},
    drain: async () => {
      await Promise.allSettled(pending);
    },
  } as unknown as ExecutionContext & { drain: () => Promise<void> };
}

function testEnv(overrides: Record<string, unknown> = {}): AppEnv {
  return {
    DB: db,
    SESSION_SIGNING_KEY: HMAC_KEY,
    MANUAL_TRIGGER_TOKEN: BEARER,
    RP_ID: 'dashboard.test',
    INSTANCE_ID: 'example',
    D1_KEYCHAIN: TEST_KEYCHAIN_JSON,
    GRAFANA_LOKI_URL: LOKI,
    GRAFANA_LOKI_USER: 'loki-user',
    GRAFANA_LOKI_TOKEN: 'loki-token',
    ...overrides,
  } as unknown as AppEnv;
}

interface Line {
  event: string;
  level: string;
  [key: string]: unknown;
}

function lines(c: Captured): Line[] {
  return c.pushes.flatMap((p) =>
    p.streams.flatMap((s) => s.values.map(([, line]) => JSON.parse(line) as Line)),
  );
}

async function call(path: string, init: RequestInit, e: AppEnv = testEnv()): Promise<Response> {
  const ctx = collectingCtx();
  const res = await app.fetch(new Request(`https://dashboard.test${path}`, init), e, ctx);
  await ctx.drain();
  return res;
}

async function sessionCookie(): Promise<string> {
  await seedSessionPasskey(db);
  const token = await signSession(
    { sub: 'admin', credentialId: 'cred-1', issuedAt: Math.floor(Date.now() / 1000) },
    HMAC_KEY,
  );
  return `fluxtube_session=${token}`;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  let s = '';
  for (const b of new Uint8Array(buf)) s += b.toString(16).padStart(2, '0');
  return s;
}

beforeEach(async () => {
  await resetV1Schema(db);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('dashboard Loki stream', () => {
  it('labels the stream app=fluxtube, service=dashboard, instance_id and version', async () => {
    const captured = stubLoki();
    await call('/api/auth/recovery', {
      method: 'POST',
      body: JSON.stringify({ recovery_code: 'wrong' }),
    });
    expect(captured.pushes).toHaveLength(1);
    expect(captured.pushes[0]?.streams[0]?.stream).toEqual({
      app: 'fluxtube',
      service: 'dashboard',
      env: 'production',
      instance_id: 'example',
      version: '0.0.0-dev',
    });
  });

  it('ships nothing when the Loki bindings are unset', async () => {
    const captured = stubLoki();
    await call(
      '/api/auth/recovery',
      { method: 'POST', body: JSON.stringify({ recovery_code: 'wrong' }) },
      testEnv({ GRAFANA_LOKI_URL: undefined }),
    );
    expect(captured.pushes).toHaveLength(0);
  });
});

describe('auth audit events', () => {
  it('logs a failed recovery attempt without the code', async () => {
    const captured = stubLoki();
    await call('/api/auth/recovery', {
      method: 'POST',
      body: JSON.stringify({ recovery_code: 'guess-1234' }),
    });
    expect(lines(captured)).toContainEqual(
      expect.objectContaining({ event: 'auth.recovery.fail', reason: 'invalid_recovery_code' }),
    );
    expect(captured.raw.join('')).not.toContain('guess-1234');
  });

  it('logs a successful recovery without the code', async () => {
    const code = 'the-real-recovery-code';
    await new AdminPasskeyRepo(db).insert({
      credentialId: 'cred-r',
      publicKey: 'pk',
      signCount: 0,
      transports: null,
      recoveryHash: await sha256Hex(code),
      createdAt: 1_700_000_000,
    });
    const captured = stubLoki();
    const res = await call('/api/auth/recovery', {
      method: 'POST',
      body: JSON.stringify({ recovery_code: code }),
    });
    expect(res.status).toBe(200);
    expect(lines(captured)).toContainEqual(
      expect.objectContaining({ event: 'auth.recovery.ok', passkeys_wiped: 1 }),
    );
    expect(captured.raw.join('')).not.toContain(code);
  });

  it('logs a refused claim', async () => {
    const captured = stubLoki();
    const res = await call('/api/auth/passkey/register/begin', { method: 'POST' });
    expect(res.status).toBe(401);
    expect(lines(captured)).toContainEqual(
      expect.objectContaining({
        event: 'auth.passkey.register.fail',
        reason: 'claim_not_authorized',
      }),
    );
  });

  it('logs a failed passkey login without the challenge', async () => {
    await seedSessionPasskey(db);
    stubLoki();
    const ctx = collectingCtx();
    const begin = await app.fetch(
      new Request('https://dashboard.test/api/auth/passkey/authenticate/begin', {
        method: 'POST',
      }),
      testEnv(),
      ctx,
    );
    expect(begin.status).toBe(200);
    const { challenge } = (await begin.json()) as { challenge: string };
    const cookie = (begin.headers.get('Set-Cookie') ?? '').split(';')[0] ?? '';

    const captured = stubLoki();
    const res = await call('/api/auth/passkey/authenticate/finish', {
      method: 'POST',
      headers: { Cookie: cookie },
      body: JSON.stringify({ id: 'not-a-registered-credential', response: {} }),
    });
    expect(res.status).toBe(404);
    expect(lines(captured)).toContainEqual(
      expect.objectContaining({
        event: 'auth.passkey.authenticate.fail',
        reason: 'unknown_credential',
      }),
    );
    expect(captured.raw.join('')).not.toContain(challenge);
  });
});

describe('admin action events', () => {
  it('logs a Miniflux instance create without its URL or token', async () => {
    const cookie = await sessionCookie();
    const captured = stubLoki();
    const res = await call('/api/miniflux/instances', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        displayName: 'Home',
        url: 'https://miniflux.example',
        apiToken: 'mf-secret-token',
      }),
    });
    expect(res.status).toBe(201);
    expect(lines(captured)).toContainEqual(
      expect.objectContaining({ event: 'miniflux_instance.create' }),
    );
    const raw = captured.raw.join('');
    expect(raw).not.toContain('mf-secret-token');
    expect(raw).not.toContain('miniflux.example');
  });

  it('logs a config save', async () => {
    const cookie = await sessionCookie();
    const captured = stubLoki();
    const res = await call('/api/config/sync_log_level', {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 'debug' }),
    });
    expect(res.status).toBe(200);
    expect(lines(captured)).toContainEqual(
      expect.objectContaining({ event: 'config.set', key: 'sync_log_level', value: 'debug' }),
    );
  });

  it('logs a denied YouTube connect', async () => {
    const cookie = await sessionCookie();
    const captured = stubLoki();
    const res = await call(
      '/api/auth/youtube/callback?error=access_denied',
      { headers: { Cookie: cookie } },
      testEnv({ YOUTUBE_CLIENT_ID: 'cid', YOUTUBE_CLIENT_SECRET: 'csecret' }),
    );
    expect(res.status).toBe(302);
    expect(lines(captured)).toContainEqual(
      expect.objectContaining({ event: 'youtube.oauth.denied', reason: 'access_denied' }),
    );
  });

  it('logs a manual backup failure', async () => {
    const captured = stubLoki();
    const res = await call('/api/backup/now', {
      method: 'POST',
      headers: { Authorization: `Bearer ${BEARER}` },
    });
    expect(res.status).toBe(500);
    expect(lines(captured)).toContainEqual(
      expect.objectContaining({ event: 'backup.run.fail', trigger: 'manual' }),
    );
  });

  it('logs the nightly backup outcome from the scheduled handler', async () => {
    const captured = stubLoki();
    const ctx = collectingCtx();
    await expect(
      scheduledHandler(
        { scheduledTime: Date.now(), cron: '15 4 * * *', noRetry: () => {} } as ScheduledController,
        testEnv() as unknown as Parameters<typeof scheduledHandler>[1],
        ctx,
      ),
    ).rejects.toThrow();
    await ctx.drain();
    expect(lines(captured)).toContainEqual(
      expect.objectContaining({ event: 'backup.run.fail', trigger: 'cron' }),
    );
  });
});
