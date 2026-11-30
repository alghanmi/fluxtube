// WebAuthn passkey ceremony routes.
//
// Register (only while admin_passkey is empty, AND only with proof of
// operator authority — see `claimAuthorized`):
//   POST /api/auth/passkey/register/begin   → options + challenge cookie
//   POST /api/auth/passkey/register/finish  → verifies, stores credential,
//                                             issues a one-time recovery code,
//                                             mints the initial session cookie
//
// Authenticate (subsequent boots):
//   POST /api/auth/passkey/authenticate/begin   → options + challenge cookie
//   POST /api/auth/passkey/authenticate/finish  → verifies, bumps sign_count,
//                                                 mints the session cookie
//
// Challenge flow: server generates a random challenge via
// @simplewebauthn/server, signs it into `fluxtube_challenge` cookie (5m TTL),
// and expects the same challenge back at /finish. Once a /finish response
// verifies, its challenge is recorded in `webauthn_challenge_used`, and a
// challenge already recorded there is refused: each challenge is good for
// one ceremony. The signature counter can't do that job on its own, because
// synced passkeys always report 0. Nothing is written for a response that
// fails to verify.
//
// User verification (PIN or biometric) is required on both ceremonies, so a
// passkey is never accepted on possession alone.
//
// All ceremony crypto lives inside @simplewebauthn/server; this module is
// glue: shape the options, thread the challenge through the cookie, land
// the credential in D1, mint the session.

import type { Hono } from 'hono';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import {
  CHALLENGE_MAX_AGE_SECONDS,
  CLAIM_MAX_AGE_SECONDS,
  challengeCookieHeader,
  clearChallengeCookieHeader,
  clearClaimCookieHeader,
  readChallengeCookie,
  readClaimCookie,
  signChallenge,
  verifyChallenge,
} from '../auth/challenge';
import { isOperatorBearer } from '../auth/require_auth';
import { sessionCookieHeader, signSession } from '../auth/session';
import { AdminPasskeyRepo } from '../repos/admin_passkey';
import { ConfigRepo } from '../repos/config';
import { WebauthnChallengeRepo } from '../repos/webauthn_challenges';
import { logFor } from '../request_log';

export interface WebauthnEnv {
  DB: D1Database;
  SESSION_SIGNING_KEY?: string;
  MANUAL_TRIGGER_TOKEN?: string;
  RP_ID?: string;
  RP_NAME?: string;
}

/** Attach the four passkey ceremony routes to a Hono app. */
export function attachWebauthnRoutes(app: Hono<{ Bindings: WebauthnEnv }>): void {
  // ─── REGISTER ────────────────────────────────────────────────────────

  app.post('/api/auth/passkey/register/begin', async (c) => {
    const cfg = requireCryptoConfig(c.env);
    if (!cfg.ok) return c.json({ error: cfg.error }, 500);

    // Gate: refuse if the instance is already claimed.
    const count = await new AdminPasskeyRepo(c.env.DB).count();
    if (count > 0) {
      logFor(c.req.raw).warn('auth.passkey.register.fail', { reason: 'instance_already_claimed' });
      return c.json({ error: 'instance_already_claimed' }, 409);
    }

    // An empty admin_passkey table is not by itself permission to claim:
    // a fresh deploy and the window right after a recovery wipe would both
    // belong to whoever registers first. Require the operator Bearer token
    // or the claim ticket that a successful recovery just issued. /finish
    // needs no separate check — it requires the register challenge cookie,
    // which only this (gated) route mints.
    if (!(await claimAuthorized(c.req.raw, c.env, cfg.signingKey))) {
      logFor(c.req.raw).warn('auth.passkey.register.fail', { reason: 'claim_not_authorized' });
      return c.json({ error: 'claim_not_authorized' }, 401);
    }

    const options = await generateRegistrationOptions({
      rpName: cfg.rpName,
      rpID: cfg.rpID,
      // Single-tenant: user identity is a constant. Random user ID bytes
      // still helpful for authenticator UX (some show it in the picker).
      userName: 'admin',
      userDisplayName: 'FluxTube admin',
      attestationType: 'none',
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
      },
    });

    const token = await signChallenge(
      { purpose: 'register', value: options.challenge, issuedAt: nowSec() },
      cfg.signingKey,
    );

    return new Response(JSON.stringify(options), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': challengeCookieHeader(token),
      },
    });
  });

  app.post('/api/auth/passkey/register/finish', async (c) => {
    const fail = (reason: string, status: FailStatus, extra?: Record<string, string>): Response => {
      logFor(c.req.raw).warn('auth.passkey.register.fail', { reason });
      return c.json({ error: reason, ...(extra ?? {}) }, status);
    };
    const cfg = requireCryptoConfig(c.env);
    if (!cfg.ok) return fail(cfg.error, 500);

    // Guard the gate on the finish path too — a concurrent register that
    // sneaks past begin's check needs to still fail at finish.
    const repo = new AdminPasskeyRepo(c.env.DB);
    if ((await repo.count()) > 0) {
      return fail('instance_already_claimed', 409);
    }

    const cookieToken = readChallengeCookie(c.req.raw);
    const challenge = await verifyChallenge(cookieToken, cfg.signingKey, 'register');
    if (!challenge) return fail('challenge_missing_or_expired', 400);

    let body: RegistrationResponseJSON;
    try {
      body = (await c.req.json()) as RegistrationResponseJSON;
    } catch {
      return fail('invalid_json', 400);
    }

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: body,
        expectedChallenge: challenge,
        expectedOrigin: `https://${cfg.rpID}`,
        expectedRPID: cfg.rpID,
        requireUserVerification: true,
      });
    } catch (err) {
      // The library's message is returned to the caller but not logged:
      // it can quote the expected and received challenges.
      return fail('registration_verification_failed', 400, {
        message: err instanceof Error ? err.message : String(err),
      });
    }
    if (!verification.verified || !verification.registrationInfo) {
      return fail('registration_not_verified', 400);
    }
    if (!(await consumeChallenge(c.env.DB, 'register', challenge))) {
      return fail('challenge_already_used', 400);
    }

    const {
      credential: { id: credentialID, publicKey: credentialPublicKey, counter },
      credentialBackedUp,
    } = verification.registrationInfo;

    const recoveryCode = generateRecoveryCode();
    const recoveryHash = await sha256Hex(recoveryCode);

    await repo.insert({
      credentialId: credentialID,
      publicKey: uint8ToBase64Url(credentialPublicKey),
      signCount: counter,
      transports: body.response.transports ?? null,
      recoveryHash,
      createdAt: nowSec(),
    });
    // Durable record that this instance is D1-managed. The sync Worker used
    // to infer that from admin_passkey being non-empty, so a recovery wipe
    // silently flipped it back to the legacy env-binding config.
    await new ConfigRepo(c.env.DB).setPlain('config_mode', 'd1', nowSec());

    // Mint the initial session cookie so the browser is logged in already.
    const sessionToken = await signSession(
      { sub: 'admin', credentialId: credentialID, issuedAt: nowSec() },
      cfg.signingKey,
    );

    // Two separate Set-Cookie headers via Headers.append. Joining with
    // ", " looks natural but breaks cookie parsing — cookie values contain
    // commas (Expires=Wed, 08 Jul...) so browsers read the joined header
    // as ONE Set-Cookie and only honor the first cookie in the concat.
    // Silent session-cookie loss; login loops back to /login.
    // The recovery code is in the response body only; never log it.
    logFor(c.req.raw).warn('auth.passkey.register.ok', {
      credential_backed_up: credentialBackedUp ?? false,
    });

    const headers = new Headers({ 'Content-Type': 'application/json' });
    headers.append('Set-Cookie', clearChallengeCookieHeader());
    headers.append('Set-Cookie', clearClaimCookieHeader());
    headers.append('Set-Cookie', sessionCookieHeader(sessionToken));

    return new Response(
      JSON.stringify({
        credentialId: credentialID,
        recoveryCode,
        credentialBackedUp: credentialBackedUp ?? false,
      }),
      { status: 200, headers },
    );
  });

  // ─── AUTHENTICATE ───────────────────────────────────────────────────

  app.post('/api/auth/passkey/authenticate/begin', async (c) => {
    const cfg = requireCryptoConfig(c.env);
    if (!cfg.ok) return c.json({ error: cfg.error }, 500);

    const rows = await new AdminPasskeyRepo(c.env.DB).listAll();
    if (rows.length === 0) {
      return c.json({ error: 'no_registered_passkey' }, 404);
    }

    const options = await generateAuthenticationOptions({
      rpID: cfg.rpID,
      allowCredentials: rows.map((r) => ({
        id: r.credentialId,
        transports: (r.transports ?? undefined) as AuthenticatorTransportFuture[] | undefined,
      })),
      userVerification: 'required',
    });

    const token = await signChallenge(
      { purpose: 'authenticate', value: options.challenge, issuedAt: nowSec() },
      cfg.signingKey,
    );

    return new Response(JSON.stringify(options), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': challengeCookieHeader(token),
      },
    });
  });

  app.post('/api/auth/passkey/authenticate/finish', async (c) => {
    const fail = (reason: string, status: FailStatus, extra?: Record<string, string>): Response => {
      logFor(c.req.raw).warn('auth.passkey.authenticate.fail', { reason });
      return c.json({ error: reason, ...(extra ?? {}) }, status);
    };
    const cfg = requireCryptoConfig(c.env);
    if (!cfg.ok) return fail(cfg.error, 500);

    const cookieToken = readChallengeCookie(c.req.raw);
    const challenge = await verifyChallenge(cookieToken, cfg.signingKey, 'authenticate');
    if (!challenge) return fail('challenge_missing_or_expired', 400);

    let body: AuthenticationResponseJSON;
    try {
      body = (await c.req.json()) as AuthenticationResponseJSON;
    } catch {
      return fail('invalid_json', 400);
    }

    const repo = new AdminPasskeyRepo(c.env.DB);
    const stored = await repo.get(body.id);
    if (!stored) return fail('unknown_credential', 404);

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: body,
        expectedChallenge: challenge,
        expectedOrigin: `https://${cfg.rpID}`,
        expectedRPID: cfg.rpID,
        credential: {
          id: stored.credentialId,
          publicKey: base64UrlToUint8(stored.publicKey),
          counter: stored.signCount,
        },
        requireUserVerification: true,
      });
    } catch (err) {
      // The library's message is returned to the caller but not logged:
      // it can quote the expected and received challenges.
      return fail('authentication_verification_failed', 400, {
        message: err instanceof Error ? err.message : String(err),
      });
    }
    if (!verification.verified) {
      return fail('authentication_not_verified', 400);
    }
    if (!(await consumeChallenge(c.env.DB, 'authenticate', challenge))) {
      return fail('challenge_already_used', 400);
    }

    // Record the new counter. For authenticators that count (most hardware
    // keys) the library also rejects a counter that went backwards; synced
    // passkeys report 0, so single-use challenges above are the replay guard.
    await repo.updateSignCount(
      stored.credentialId,
      verification.authenticationInfo.newCounter,
      nowSec(),
    );

    const sessionToken = await signSession(
      { sub: 'admin', credentialId: stored.credentialId, issuedAt: nowSec() },
      cfg.signingKey,
    );

    logFor(c.req.raw).info('auth.passkey.authenticate.ok');

    // Two separate Set-Cookie headers — see register/finish for why joining
    // with ", " is a silent trap.
    const headers = new Headers({ 'Content-Type': 'application/json' });
    headers.append('Set-Cookie', clearChallengeCookieHeader());
    headers.append('Set-Cookie', sessionCookieHeader(sessionToken));

    return new Response(JSON.stringify({ credentialId: stored.credentialId }), {
      status: 200,
      headers,
    });
  });
}

// ─── Helpers ────────────────────────────────────────────────────────────

/** Statuses a ceremony's /finish route answers a refusal with. */
type FailStatus = 400 | 404 | 409 | 500;

// Minimal WebAuthn transport union we care about — matches the strings the
// browser sends via `getTransports()`. Kept local so we don't pull in the
// full type surface just to satisfy tsc.
type AuthenticatorTransportFuture = 'ble' | 'internal' | 'nfc' | 'usb' | 'cable' | 'hybrid';

interface CryptoConfigOk {
  ok: true;
  rpID: string;
  rpName: string;
  signingKey: string;
}

interface CryptoConfigErr {
  ok: false;
  error: string;
}

function requireCryptoConfig(env: WebauthnEnv): CryptoConfigOk | CryptoConfigErr {
  if (!env.RP_ID) return { ok: false, error: 'rp_id_not_configured' };
  if (!env.SESSION_SIGNING_KEY) return { ok: false, error: 'session_signing_key_not_configured' };
  return {
    ok: true,
    rpID: env.RP_ID,
    rpName: env.RP_NAME ?? 'FluxTube',
    signingKey: env.SESSION_SIGNING_KEY,
  };
}

async function claimAuthorized(
  request: Request,
  env: WebauthnEnv,
  signingKey: string,
): Promise<boolean> {
  if (isOperatorBearer(request, { DB: env.DB, MANUAL_TRIGGER_TOKEN: env.MANUAL_TRIGGER_TOKEN })) {
    return true;
  }
  const ticket = await verifyChallenge(
    readClaimCookie(request),
    signingKey,
    'claim',
    nowSec(),
    CLAIM_MAX_AGE_SECONDS,
  );
  return ticket !== null;
}

/**
 * Marks a verified ceremony's challenge as used. False means it was used
 * before, i.e. the same signed response is being presented again.
 *
 * The cookie carrying the challenge is valid for CHALLENGE_MAX_AGE_SECONDS
 * from issue, and issue was no later than now, so keeping the row for that
 * long from now outlives every cookie that could still carry it.
 */
async function consumeChallenge(
  db: D1Database,
  purpose: 'register' | 'authenticate',
  challenge: string,
): Promise<boolean> {
  const now = nowSec();
  return new WebauthnChallengeRepo(db).consume({
    challenge,
    purpose,
    expiresAt: now + CHALLENGE_MAX_AGE_SECONDS,
    now,
  });
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Recovery code: 32 random bytes → base64url. Shown to the user once at
 * register/finish, hashed for storage. High entropy (~256 bits) — a single
 * lost code doesn't need a rotation or lockout policy.
 */
function generateRecoveryCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return uint8ToBase64Url(bytes);
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  let s = '';
  for (const b of new Uint8Array(buf)) s += b.toString(16).padStart(2, '0');
  return s;
}

function uint8ToBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToUint8(s: string): Uint8Array<ArrayBuffer> {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(padded);
  // Explicit ArrayBuffer backing so the return type narrows to
  // Uint8Array<ArrayBuffer>, which is what @simplewebauthn/server's
  // `credential.publicKey` field requires under TS 6's stricter typing.
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
