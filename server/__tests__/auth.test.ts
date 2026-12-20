import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Server } from 'node:http';
import { createApp } from '../app.js';
import { deriveInitials, parseCookies, signToken, verifySignedToken } from '../auth.js';
import { AuthConfigError, isEmailAllowed, loadAuthConfig, resolveAuthSecrets, type EnabledAuthConfig } from '../authConfig.js';
import { loadModelCatalog } from '../modelCatalog.js';
import type { ProviderConfig } from '../providerConfig.js';
import type { ObjectStorageAdapter } from '../storage/storageAdapter.js';

const testLogger = { info() {}, warn() {}, error() {} };
const TEST_CLIENT_ID = '123456789-test.apps.googleusercontent.com';
const TEST_CLIENT_SECRET = 'test-google-client-secret';
const TEST_SESSION_SECRET = '0123456789abcdef0123456789abcdef-super-secret';
const catalog = loadModelCatalog();
const imageModel = catalog.models.find((model) => model.id === 'seedream-5-0-lite-260128')!;

function testProviderConfig(): ProviderConfig {
  return {
    providers: {
      byteplus: {
        modelArk: {
          baseUrl: 'https://example.test',
          apiKeyEnv: 'BYTEPLUS_MODELARK_API_KEY',
          modelEndpointIds: { [imageModel.id]: `endpoint-${imageModel.id}` }
        }
      }
    },
    storage: {
      provider: 'byteplus-tos',
      byteplusTos: {
        endpoint: 'https://tos.example.test',
        region: 'test-region',
        bucket: 'lucidio-test',
        accessKeyIdEnv: 'BYTEPLUS_TOS_ACCESS_KEY_ID',
        secretAccessKeyEnv: 'BYTEPLUS_TOS_SECRET_ACCESS_KEY',
        keyPrefix: 'generations',
        presignTtlSeconds: 900
      }
    }
  };
}

function testAuthConfig(overrides: Partial<EnabledAuthConfig> = {}): EnabledAuthConfig {
  return {
    enabled: true,
    publicOrigin: 'http://localhost:5188',
    trustProxy: false,
    allowedEmails: new Set(['alice@example.com', 'bob@example.com']),
    ...overrides
  };
}

const dummyStorage: ObjectStorageAdapter = {
  async putObject() { throw new Error('unused'); },
  async getObject() { throw new Error('unused'); },
  async deleteObject() { throw new Error('unused'); },
  async presignGet() { return { url: 'https://signed.example.test/obj', expiresAt: new Date(Date.now() + 60_000).toISOString() }; }
};

function generateRsaKey(kid: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  return { kid, publicKey, privateKey, jwk };
}

function signIdToken(privateKey: crypto.KeyObject, kid: string, claims: Record<string, unknown>, alg = 'RS256'): string {
  const header = Buffer.from(JSON.stringify({ alg, typ: 'JWT', kid })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = alg === 'none'
    ? ''
    : crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function setCookieList(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
}

function cookiePairFromSetCookies(cookies: string[], name: string): string | null {
  for (const cookie of cookies) {
    const first = cookie.split(';')[0]?.trim();
    if (first?.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('auth config', () => {
  it('loads and validates auth-config.example.yaml with env overrides', () => {
    const examplePath = path.resolve(process.cwd(), 'server/auth-config.example.yaml');
    const cfg = loadAuthConfig({
      filePath: examplePath,
      production: true,
      env: {
        LUCIDIO_PUBLIC_ORIGIN: 'https://studio.lucidio.example',
        LUCIDIO_TRUST_PROXY: '1'
      }
    });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.publicOrigin, 'https://studio.lucidio.example');
    assert.equal(cfg.trustProxy, 1);
    assert.equal(isEmailAllowed('ALICE@EXAMPLE.COM', cfg), true);
    assert.equal(isEmailAllowed('mallory@example.com', cfg), false);

    const secrets = resolveAuthSecrets({
      GOOGLE_OAUTH_CLIENT_ID: TEST_CLIENT_ID,
      GOOGLE_OAUTH_CLIENT_SECRET: TEST_CLIENT_SECRET,
      LUCIDIO_AUTH_SESSION_SECRET: 'random-secret-with-<angle>-chars-1234567890'
    });
    assert.equal(secrets.clientId, TEST_CLIENT_ID);
    assert.equal(secrets.clientSecret, TEST_CLIENT_SECRET);
  });

  it('fails closed when config file is missing', () => {
    const missingPath = path.join(os.tmpdir(), `lucidio-missing-auth-${Date.now()}.yaml`);
    assert.throws(() => loadAuthConfig({ filePath: missingPath, production: false, env: {} }), AuthConfigError);
  });

  it('allows LUCIDIO_AUTH_DISABLED in non-production and rejects it in production', () => {
    assert.equal(loadAuthConfig({ production: false, env: { LUCIDIO_AUTH_DISABLED: 'true' } }).enabled, false);
    assert.throws(
      () => loadAuthConfig({ production: true, env: { LUCIDIO_AUTH_DISABLED: 'true' } }),
      AuthConfigError
    );
  });

  it('rejects short/placeholder secrets and invalid publicOrigin paths', () => {
    assert.throws(
      () => resolveAuthSecrets({
        GOOGLE_OAUTH_CLIENT_ID: TEST_CLIENT_ID,
        GOOGLE_OAUTH_CLIENT_SECRET: TEST_CLIENT_SECRET,
        LUCIDIO_AUTH_SESSION_SECRET: 'too-short'
      }),
      AuthConfigError
    );
    assert.throws(
      () => resolveAuthSecrets({
        GOOGLE_OAUTH_CLIENT_ID: '<your-client-id>',
        GOOGLE_OAUTH_CLIENT_SECRET: TEST_CLIENT_SECRET,
        LUCIDIO_AUTH_SESSION_SECRET: TEST_SESSION_SECRET
      }),
      AuthConfigError
    );

    const examplePath = path.resolve(process.cwd(), 'server/auth-config.example.yaml');
    assert.throws(
      () => loadAuthConfig({ filePath: examplePath, env: { LUCIDIO_PUBLIC_ORIGIN: 'https://studio.example.com/subpath' } }),
      AuthConfigError
    );
  });
});

describe('signed tokens and cookies', () => {
  it('signs and verifies tokens while enforcing expiration and purpose isolation', () => {
    const nowSec = 1_700_000_000;
    const token = signToken(
      { purpose: 'session' as const, sub: '123', email: 'alice@example.com', name: 'Alice', iat: nowSec, exp: nowSec + 60 },
      TEST_SESSION_SECRET
    );

    const verified = verifySignedToken<{ purpose: 'session'; email: string; iat: number; exp: number }>(token, TEST_SESSION_SECRET, 'session', nowSec + 10);
    assert.equal(verified?.email, 'alice@example.com');
    assert.equal(verifySignedToken(token, TEST_SESSION_SECRET, 'session', nowSec + 60), null);
    assert.equal(verifySignedToken(token, TEST_SESSION_SECRET, 'oauth_tx', nowSec + 10), null);
    assert.equal(verifySignedToken(`${token}tampered`, TEST_SESSION_SECRET, 'session', nowSec + 10), null);
    assert.equal(deriveInitials('Alice Ada Lovelace', 'alice@example.com'), 'AL');
  });

  it('uses first-wins null-prototype parsing to prevent cookie shadowing', () => {
    const parsed = parseCookies('lucidio_session=host-token; lucidio_session=parent-shadow-token; __proto__=polluted');
    assert.equal(Object.getPrototypeOf(parsed), null);
    assert.equal(parsed.lucidio_session, 'host-token');
  });
});

describe('Google OAuth PKCE flow and default-deny API gating', () => {
  const key1 = generateRsaKey('google-key-1');
  const key2 = generateRsaKey('google-key-2');
  let activeKey = key1;
  let activeAlg = 'RS256';
  let jwksKeys = [key1.jwk];
  let currentNowMs = Date.now();
  let nextClaims: Record<string, unknown> = {};
  let expectedTokenRequest: { code?: string; codeVerifier?: string } = {};
  let currentAuthConfig = testAuthConfig({ trustProxy: 1 });
  let secretsAvailable = true;
  let server: Server;
  let baseUrl: string;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') {
      return new Response(JSON.stringify({ keys: jwksKeys }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'public, s-maxage=0, max-age=300' }
      });
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      const params = new URLSearchParams(String(init?.body ?? ''));
      expectedTokenRequest = {
        code: params.get('code') ?? undefined,
        codeVerifier: params.get('code_verifier') ?? undefined
      };
      assert.equal(params.get('client_id'), TEST_CLIENT_ID);
      assert.equal(params.get('client_secret'), TEST_CLIENT_SECRET);
      assert.equal(params.get('redirect_uri'), 'http://localhost:5188/api/auth/google/callback');
      const idToken = signIdToken(activeKey.privateKey, activeKey.kid, nextClaims, activeAlg);
      return new Response(JSON.stringify({ id_token: idToken, access_token: 'unused' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    throw new Error(`Unexpected fetch URL in auth test: ${url}`);
  };

  before(async () => {
    const app = createApp({
      catalog,
      config: testProviderConfig(),
      storageAdapter: dummyStorage,
      logger: testLogger,
      production: false,
      auth: {
        loadConfig: () => currentAuthConfig,
        resolveSecrets: () => {
          if (!secretsAvailable) throw new AuthConfigError('Missing Google OAuth client secret');
          return {
            clientId: TEST_CLIENT_ID,
            clientSecret: TEST_CLIENT_SECRET,
            sessionSecret: TEST_SESSION_SECRET
          };
        },
        fetch: mockFetch,
        now: () => currentNowMs
      }
    });
    server = app.listen(0);
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(() => {
    server.close();
  });

  async function runOAuthLogin(
    claimsOverride: Record<string, unknown>,
    options: { forwardedHttps?: boolean; alg?: string; tamperTx?: boolean; expireTx?: boolean } = {}
  ) {
    activeAlg = options.alg ?? 'RS256';
    const startHeaders: Record<string, string> = options.forwardedHttps ? { 'x-forwarded-proto': 'https' } : {};
    const startRes = await fetch(`${baseUrl}/api/auth/google/start`, { redirect: 'manual', headers: startHeaders });
    assert.equal(startRes.status, 302);
    const location = new URL(startRes.headers.get('location')!);
    assert.equal(location.origin, 'https://accounts.google.com');
    assert.equal(location.searchParams.get('client_id'), TEST_CLIENT_ID);
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
    const state = location.searchParams.get('state')!;
    const nonce = location.searchParams.get('nonce')!;
    const challenge = location.searchParams.get('code_challenge')!;
    const txCookies = setCookieList(startRes);
    let txCookie = cookiePairFromSetCookies(txCookies, 'lucidio_oauth_tx');
    assert(txCookie, 'expected lucidio_oauth_tx cookie');
    if (options.tamperTx) txCookie = `${txCookie}tampered`;
    if (options.expireTx) currentNowMs += 700_000;

    const nowSec = Math.floor(currentNowMs / 1000);
    nextClaims = {
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      azp: TEST_CLIENT_ID,
      sub: 'google-sub-1',
      email: 'Alice@Example.com',
      email_verified: true,
      name: 'Alice Example',
      picture: 'https://lh3.googleusercontent.com/a/alice',
      nonce,
      iat: nowSec,
      exp: nowSec + 300,
      ...claimsOverride
    };

    const callbackRes = await fetch(
      `${baseUrl}/api/auth/google/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
      {
        redirect: 'manual',
        headers: { cookie: txCookie, ...startHeaders }
      }
    );

    return { startRes, callbackRes, challenge, state, nonce, txCookies };
  }

  it('keeps /api/health and /api/auth/session public with no-store while gating all protected /api/* routes', async () => {
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await health.json(), { ok: true });

    const session = await fetch(`${baseUrl}/api/auth/session`);
    assert.equal(session.status, 200);
    assert.equal(session.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await session.json(), {
      ok: true,
      authEnabled: true,
      configured: true,
      authenticated: false
    });

    const gatedRequests: Array<[string, RequestInit?]> = [
      ['/api/models'],
      ['/api/generate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
      ['/api/references/upload?modelId=seedream-5-0-lite-260128', { method: 'POST', headers: { 'content-type': 'image/png' }, body: Buffer.from([1, 2, 3]) }],
      ['/api/generate/job-1/status'],
      ['/api/generate/job-1/events'],
      ['/api/media/presign', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
      ['/api/media/thumbnail', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }]
    ];

    for (const [route, init] of gatedRequests) {
      const res = await fetch(`${baseUrl}${route}`, init);
      assert.equal(res.status, 401, `expected 401 for ${route}`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = await res.json() as { code?: string };
      assert.equal(body.code, 'auth_required');
    }
  });

  it('completes PKCE OAuth, enforces allowlist revocation, rotates JWKS, and protects logout with CSRF checks', async () => {
    currentAuthConfig = testAuthConfig({ trustProxy: 1 });
    secretsAvailable = true;
    activeKey = key1;
    jwksKeys = [key1.jwk];

    const { callbackRes, challenge } = await runOAuthLogin({}, { forwardedHttps: true });
    assert.equal(callbackRes.status, 302);
    assert.equal(callbackRes.headers.get('location'), '/');

    assert.equal(expectedTokenRequest.code, 'auth-code-123');
    assert(expectedTokenRequest.codeVerifier);
    const derivedChallenge = crypto.createHash('sha256').update(expectedTokenRequest.codeVerifier).digest('base64url');
    assert.equal(derivedChallenge, challenge);

    const cookies = setCookieList(callbackRes);
    const sessionSetCookie = cookies.find((c) => c.startsWith('lucidio_session='));
    assert(sessionSetCookie, 'expected lucidio_session Set-Cookie');
    assert.match(sessionSetCookie, /HttpOnly/);
    assert.match(sessionSetCookie, /SameSite=Lax/);
    assert.match(sessionSetCookie, /Secure/, 'expected Secure cookie when X-Forwarded-Proto=https with trustProxy');
    const sessionCookie = cookiePairFromSetCookies(cookies, 'lucidio_session')!;

    const sessionRes = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: sessionCookie } });
    const sessionBody = await sessionRes.json() as { authenticated: boolean; user?: { email: string; initials: string } };
    assert.equal(sessionBody.authenticated, true);
    assert.equal(sessionBody.user?.email, 'alice@example.com');
    assert.equal(sessionBody.user?.initials, 'AE');

    const modelsRes = await fetch(`${baseUrl}/api/models`, { headers: { cookie: sessionCookie } });
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.headers.get('cache-control'), 'no-store');
    assert.equal((await modelsRes.json() as { ok: boolean; count: number }).count, 1);

    // Rejects cross-origin POST on gated route and on /api/auth/logout.
    const csrfRes = await fetch(`${baseUrl}/api/generate`, {
      method: 'POST',
      headers: { cookie: sessionCookie, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(csrfRes.status, 403);
    assert.equal((await csrfRes.json() as { code?: string }).code, 'csrf_rejected');

    const logoutCsrfRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: sessionCookie, origin: 'https://evil.example' }
    });
    assert.equal(logoutCsrfRes.status, 403);
    assert.equal((await logoutCsrfRes.json() as { code?: string }).code, 'csrf_rejected');

    // Removing email from allowlist immediately revokes existing stateless cookie.
    currentAuthConfig = testAuthConfig({ trustProxy: 1, allowedEmails: new Set(['bob@example.com']) });
    const revokedRes = await fetch(`${baseUrl}/api/models`, { headers: { cookie: sessionCookie } });
    assert.equal(revokedRes.status, 403);
    assert.equal((await revokedRes.json() as { code?: string }).code, 'auth_forbidden');
    assert.match(setCookieList(revokedRes).join(';'), /lucidio_session=;/);

    // Restore allowlist and test JWKS rotation to key2 after refresh interval.
    currentAuthConfig = testAuthConfig({ trustProxy: 1 });
    currentNowMs += 31_000;
    activeKey = key2;
    jwksKeys = [key2.jwk];
    const rotated = await runOAuthLogin({ email: 'bob@example.com', name: 'Bob Builder' });
    assert.equal(rotated.callbackRes.status, 302);
    assert.equal(rotated.callbackRes.headers.get('location'), '/');
    const bobCookie = cookiePairFromSetCookies(setCookieList(rotated.callbackRes), 'lucidio_session')!;

    // Logout still clears cookies even if OAuth env secrets are unavailable.
    secretsAvailable = false;
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: bobCookie, origin: 'http://localhost:5188' }
    });
    assert.equal(logoutRes.status, 200);
    assert.match(setCookieList(logoutRes).join(';'), /lucidio_session=;/);
    secretsAvailable = true;
  });

  it('rejects unallowlisted accounts, bad OIDC claims, alg:none, and tampered/expired oauth_tx cookies', async () => {
    currentAuthConfig = testAuthConfig({ trustProxy: 1 });
    secretsAvailable = true;

    const notAllowed = await runOAuthLogin({ email: 'mallory@example.com' });
    assert.equal(notAllowed.callbackRes.status, 302);
    assert.equal(notAllowed.callbackRes.headers.get('location'), '/?authError=not_allowed');
    assert.equal(cookiePairFromSetCookies(setCookieList(notAllowed.callbackRes), 'lucidio_session'), 'lucidio_session=');

    const invalidClaimCases: Array<[string, Record<string, unknown>, { alg?: string }?]> = [
      ['unverified email', { email_verified: false }],
      ['wrong nonce', { nonce: 'wrong-nonce' }],
      ['wrong aud', { aud: 'other-client.apps.googleusercontent.com' }],
      ['wrong azp', { azp: 'other-client.apps.googleusercontent.com' }],
      ['wrong iss', { iss: 'https://evil.example' }],
      ['expired id_token', { exp: Math.floor(currentNowMs / 1000) - 120 }],
      ['alg none', {}, { alg: 'none' }]
    ];
    for (const [label, claims, opts] of invalidClaimCases) {
      const res = await runOAuthLogin(claims, opts);
      assert.equal(res.callbackRes.status, 302, `expected redirect for ${label}`);
      assert.equal(res.callbackRes.headers.get('location'), '/?authError=oauth_failed', `expected oauth_failed for ${label}`);
    }

    const tamperedTx = await runOAuthLogin({}, { tamperTx: true });
    assert.equal(tamperedTx.callbackRes.headers.get('location'), '/?authError=invalid_state');

    const expiredTx = await runOAuthLogin({}, { expireTx: true });
    assert.equal(expiredTx.callbackRes.headers.get('location'), '/?authError=invalid_state');

    const badState = await fetch(`${baseUrl}/api/auth/google/callback?code=abc&state=invalid`, { redirect: 'manual' });
    assert.equal(badState.status, 302);
    assert.equal(badState.headers.get('location'), '/?authError=invalid_state');
  });
});
