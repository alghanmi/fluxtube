// Per-request structured logging for the dashboard Worker.
//
// A middleware builds one logger per request (shipping to Loki when the
// GRAFANA_LOKI_* bindings are set), and flushes it with ctx.waitUntil once
// the handler has answered. Route handlers reach it with `logFor(c.req.raw)`
// so their `attach*Routes` signatures stay unchanged. A request the
// middleware never saw (a route test that mounts one router on its own
// Hono app) gets a stdout-only logger.
//
// What is logged is an audit trail of admin actions: ceremony outcomes,
// credential and config edits, backups. Never log a credential, a
// challenge, a token, a recovery code or ciphertext. Failure lines carry a
// fixed reason code, never an upstream error message (WebAuthn library
// messages quote the challenge).

import type { Hono } from 'hono';
import { createLogger } from './logger';
import type { Logger } from './logger';
import { LokiSink } from './logsink';
import type { LogSink } from './logsink';

export interface LoggingEnv {
  INSTANCE_ID?: string;
  GRAFANA_LOKI_URL?: string;
  GRAFANA_LOKI_USER?: string;
  GRAFANA_LOKI_TOKEN?: string;
}

/**
 * Loki sink iff all three GRAFANA_LOKI_* bindings are set. Labels match the
 * sync Worker's stream apart from `service`, which tells the two apart. No
 * per-request label: one stream per request would multiply Loki streams for
 * no gain, since a request logs one or two lines.
 */
export function buildLokiSink(env: LoggingEnv): LogSink | undefined {
  if (!env.GRAFANA_LOKI_URL || !env.GRAFANA_LOKI_USER || !env.GRAFANA_LOKI_TOKEN) {
    return undefined;
  }
  return new LokiSink(
    {
      baseUrl: env.GRAFANA_LOKI_URL,
      userId: env.GRAFANA_LOKI_USER,
      apiToken: env.GRAFANA_LOKI_TOKEN,
      labels: {
        app: 'fluxtube',
        service: 'dashboard',
        env: 'production',
        instance_id: env.INSTANCE_ID ?? 'unknown',
        version: VERSION,
      },
    },
    warnToStderr,
  );
}

/** Logger for one invocation: stdout always, Loki when configured. */
export function buildLogger(env: LoggingEnv): { logger: Logger; shipping: boolean } {
  const sink = buildLokiSink(env);
  return { logger: createLogger('info', sink), shipping: sink !== undefined };
}

const requestLoggers = new WeakMap<Request, Logger>();
const fallbackLogger = createLogger('info');

/** The logger of the request being handled. */
export function logFor(request: Request): Logger {
  return requestLoggers.get(request) ?? fallbackLogger;
}

/** Register the middleware. Call before any route is attached. */
export function attachRequestLogging<E extends LoggingEnv>(app: Hono<{ Bindings: E }>): void {
  app.use('*', async (c, next) => {
    const { logger, shipping } = buildLogger(c.env);
    requestLoggers.set(c.req.raw, logger);
    try {
      await next();
    } finally {
      // Only touch executionCtx when there is something to ship: Hono's
      // getter throws when the runtime passed no context.
      if (shipping) logger.flush(c.executionCtx);
    }
  });
}

// console.warn directly so a failing sink can't recurse into itself.
function warnToStderr(event: string, fields?: Record<string, unknown>): void {
  console.warn(
    JSON.stringify({ ts: new Date().toISOString(), level: 'warn', event, ...(fields ?? {}) }),
  );
}
