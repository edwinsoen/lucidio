import crypto from 'node:crypto';
import type express from 'express';
import { apiError, type AuthSessionResponse, type AuthUser } from './contracts.js';
import {
  AuthConfigError,
  isEmailAllowed,
  loadAuthConfig,
  parseTrustProxyOverride,
  resolveAuthSecrets,
  type EnabledAuthConfig,
  type LoadedAuthConfig,
  type ResolvedAuthSecrets
} from './authConfig.js';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const SESSION_COOKIE_NAME = 'lucidio_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const OAUTH_TX_COOKIE_NAME = 'lucidio_oauth_tx';
const OAUTH_TX_PATH = '/api/auth/google/callback';
const OAUTH_TX_TTL_SECONDS = 600;
const CLOCK_SKEW_SECONDS = 60;
const GOOGLE_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1000;
const MIN_JWKS_REFRESH_INTERVAL_MS = 30_000;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

type TokenPurpose = 'session' | 'oauth_tx';

interface SessionPayload {
  purpose: 'session';
  sub: string;
  email: string;
  name: string;
  picture?: string;
  iat: number;
  exp: number;
}

interface OAuthTxPayload {
  purpose: 'oauth_tx';
  state: string;
  nonce: string;
  codeVerifier: string;
  iat: number;
  exp: number;
}

export interface AuthOptions {
  loadConfig?: () => LoadedAuthConfig;
  resolveSecrets?: () => ResolvedAuthSecrets;
  fetch?: typeof fetch;
  now?: () => number;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
  production?: boolean;
}

export interface AuthHandler {
  resolveTrustProxy(): boolean | number;
  mountRoutes(app: express.Express): void;
  requireAuth: express.RequestHandler;
}

interface JwksCacheEntry {
  keys: Map<string, crypto.KeyObject>;
  expiresAt: number;
  fetchedAt: number;
}

type ResolvedState =
  | { status: 'enabled'; config: EnabledAuthConfig; secrets: ResolvedAuthSecrets }
  | { status: 'disabled' }
  | { status: 'error'; error: unknown };

export function createAuthHandler(options: AuthOptions = {}): AuthHandler {
  const production = options.production ?? process.env.NODE_ENV === 'production';
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => Date.now());
  const logger = options.logger ?? console;
  let jwksCache: JwksCacheEntry | null = null;
  let jwksInflight: Promise<Map<string, crypto.KeyObject>> | null = null;

  function resolveConfig(): LoadedAuthConfig {
    const cfg = options.loadConfig ? options.loadConfig() : loadAuthConfig({ production });
    if (!cfg.enabled && production) {
      throw new AuthConfigError('Authentication cannot be disabled in production');
    }
    return cfg;
  }

  function resolveState(): ResolvedState {
    try {
      const config = resolveConfig();
      if (!config.enabled) return { status: 'disabled' };
      const secrets = options.resolveSecrets ? options.resolveSecrets() : resolveAuthSecrets();
      return { status: 'enabled', config, secrets };
    } catch (error) {
      return { status: 'error', error };
    }
  }

  function resolveTrustProxy(): boolean | number {
    try {
      return resolveConfig().trustProxy;
    } catch {
      try {
        return parseTrustProxyOverride(process.env.LUCIDIO_TRUST_PROXY) ?? false;
      } catch {
        return false;
      }
    }
  }

  function readVerifiedSession(req: express.Request, secrets: ResolvedAuthSecrets): SessionPayload | null {
    const raw = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME];
    if (!raw) return null;
    const payload = verifySignedToken<SessionPayload>(raw, secrets.sessionSecret, 'session', Math.floor(now() / 1000));
    if (!payload || typeof payload.email !== 'string' || typeof payload.sub !== 'string' || typeof payload.name !== 'string') {
      return null;
    }
    return payload;
  }

  function setSessionCookie(
    res: express.Response,
    req: express.Request,
    config: EnabledAuthConfig,
    secrets: ResolvedAuthSecrets,
    session: Omit<SessionPayload, 'purpose' | 'iat' | 'exp'>
  ) {
    const iat = Math.floor(now() / 1000);
    const token = signToken<SessionPayload>({
      purpose: 'session',
      ...session,
      iat,
      exp: iat + SESSION_TTL_SECONDS
    }, secrets.sessionSecret);
    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: SESSION_TTL_SECONDS * 1000,
      secure: isSecureRequest(config, req)
    });
  }

  function clearSessionCookie(res: express.Response, req: express.Request, config: EnabledAuthConfig | null) {
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: config ? isSecureRequest(config, req) : Boolean(req.secure)
    });
  }

  function clearOAuthTxCookie(res: express.Response, req: express.Request, config: EnabledAuthConfig | null) {
    res.clearCookie(OAUTH_TX_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      path: OAUTH_TX_PATH,
      secure: config ? isSecureRequest(config, req) : Boolean(req.secure)
    });
  }

  async function fetchGoogleJwks(forceRefresh: boolean): Promise<Map<string, crypto.KeyObject>> {
    const currentMs = now();
    if (jwksCache && !forceRefresh && currentMs < jwksCache.expiresAt) {
      return jwksCache.keys;
    }
    if (jwksCache && forceRefresh && currentMs - jwksCache.fetchedAt < MIN_JWKS_REFRESH_INTERVAL_MS) {
      return jwksCache.keys;
    }
    if (jwksInflight) return jwksInflight;

    const request = (async () => {
      const response = await fetchImpl(GOOGLE_JWKS_URL, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS)
      });
      if (!response.ok) {
        throw new Error(`Google JWKS request failed (${response.status})`);
      }
      const body = await response.json() as { keys?: Array<crypto.JsonWebKeyInput['key'] & { kid?: string; kty?: string; use?: string; alg?: string }> };
      const keys = new Map<string, crypto.KeyObject>();
      for (const jwk of body.keys ?? []) {
        if (!jwk.kid || jwk.kty !== 'RSA') continue;
        if (jwk.use && jwk.use !== 'sig') continue;
        if (jwk.alg && jwk.alg !== 'RS256') continue;
        try {
          keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
        } catch {
          // Ignore malformed keys and continue loading valid signing keys.
        }
      }
      if (!keys.size) {
        throw new Error('Google JWKS response contained no usable RSA keys');
      }

      const fetchedAt = now();
      const ttlMs = parseCacheControlMaxAgeMs(response.headers.get('cache-control')) ?? DEFAULT_JWKS_TTL_MS;
      jwksCache = { keys, fetchedAt, expiresAt: fetchedAt + ttlMs };
      return keys;
    })();

    jwksInflight = request;
    try {
      return await request;
    } finally {
      if (jwksInflight === request) jwksInflight = null;
    }
  }

  async function verifyGoogleIdToken(idToken: string, clientId: string, expectedNonce: string): Promise<{ sub: string; email: string; name: string; picture?: string }> {
    const parts = idToken.split('.');
    if (parts.length !== 3) throw new Error('Malformed Google ID token');
    const [headerB64, payloadB64, signatureB64] = parts;

    const header = parseBase64UrlJson<{ alg?: unknown; kid?: unknown }>(headerB64);
    if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
      throw new Error('Unsupported Google ID token header');
    }

    let keys = await fetchGoogleJwks(false);
    let key = keys.get(header.kid);
    if (!key) {
      keys = await fetchGoogleJwks(true);
      key = keys.get(header.kid);
    }
    if (!key) {
      throw new Error('Unknown Google ID token signing key');
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const signature = Buffer.from(signatureB64, 'base64url');
    if (!crypto.verify('RSA-SHA256', signingInput, key, signature)) {
      throw new Error('Invalid Google ID token signature');
    }

    const claims = parseBase64UrlJson<Record<string, unknown>>(payloadB64);
    if (!claims) throw new Error('Malformed Google ID token payload');

    const nowSec = Math.floor(now() / 1000);
    if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') {
      throw new Error('Invalid Google ID token issuer');
    }
    if (claims.aud !== clientId) {
      throw new Error('Invalid Google ID token audience');
    }
    if (claims.azp !== undefined && claims.azp !== clientId) {
      throw new Error('Invalid Google ID token authorized party');
    }
    if (typeof claims.exp !== 'number' || claims.exp <= nowSec - CLOCK_SKEW_SECONDS) {
      throw new Error('Google ID token expired');
    }
    if (typeof claims.iat !== 'number' || claims.iat > nowSec + CLOCK_SKEW_SECONDS) {
      throw new Error('Google ID token issued in the future');
    }
    if (typeof claims.nonce !== 'string' || !timingSafeStringEqual(claims.nonce, expectedNonce)) {
      throw new Error('Google ID token nonce mismatch');
    }
    if (claims.email_verified !== true) {
      throw new Error('Google account email is not verified');
    }

    const sub = typeof claims.sub === 'string' ? claims.sub.trim() : '';
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
    if (!sub || !email) {
      throw new Error('Google ID token missing subject or email');
    }
    const rawName = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : email.split('@')[0] || email;
    const rawPicture = typeof claims.picture === 'string' && /^https:\/\//i.test(claims.picture.trim()) ? claims.picture.trim() : undefined;

    return { sub, email, name: rawName, ...(rawPicture ? { picture: rawPicture } : {}) };
  }

  function mountRoutes(app: express.Express) {
    app.get('/api/auth/session', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const state = resolveState();
      if (state.status === 'error') {
        logger.warn(`[auth] session check failed due to auth config: ${safeAuthError(state.error)}`);
        const response: AuthSessionResponse = {
          ok: true,
          authEnabled: true,
          configured: false,
          authenticated: false,
          error: 'Authentication is not configured on the server.'
        };
        res.json(response);
        return;
      }
      if (state.status === 'disabled') {
        res.json({ ok: true, authEnabled: false, configured: true, authenticated: true } satisfies AuthSessionResponse);
        return;
      }

      const session = readVerifiedSession(req, state.secrets);
      if (!session) {
        res.json({ ok: true, authEnabled: true, configured: true, authenticated: false } satisfies AuthSessionResponse);
        return;
      }
      if (!isEmailAllowed(session.email, state.config)) {
        clearSessionCookie(res, req, state.config);
        res.json({
          ok: true,
          authEnabled: true,
          configured: true,
          authenticated: false,
          error: 'Your Google account is no longer on the allowlist for this workspace.'
        } satisfies AuthSessionResponse);
        return;
      }

      res.json({
        ok: true,
        authEnabled: true,
        configured: true,
        authenticated: true,
        user: toAuthUser(session)
      } satisfies AuthSessionResponse);
    });

    app.get('/api/auth/google/start', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const state = resolveState();
      if (state.status === 'error') {
        logger.warn(`[auth] google/start blocked by auth config: ${safeAuthError(state.error)}`);
        res.redirect(302, '/?authError=not_configured');
        return;
      }
      if (state.status === 'disabled') {
        res.redirect(302, '/');
        return;
      }

      const { config, secrets } = state;
      const oauthState = crypto.randomBytes(32).toString('base64url');
      const nonce = crypto.randomBytes(32).toString('base64url');
      const codeVerifier = crypto.randomBytes(32).toString('base64url');
      const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      const iat = Math.floor(now() / 1000);

      const txToken = signToken<OAuthTxPayload>({
        purpose: 'oauth_tx',
        state: oauthState,
        nonce,
        codeVerifier,
        iat,
        exp: iat + OAUTH_TX_TTL_SECONDS
      }, secrets.sessionSecret);

      res.cookie(OAUTH_TX_COOKIE_NAME, txToken, {
        httpOnly: true,
        sameSite: 'lax',
        path: OAUTH_TX_PATH,
        maxAge: OAUTH_TX_TTL_SECONDS * 1000,
        secure: isSecureRequest(config, req)
      });

      const redirectUrl = new URL(GOOGLE_AUTH_URL);
      redirectUrl.searchParams.set('client_id', secrets.clientId);
      redirectUrl.searchParams.set('redirect_uri', `${config.publicOrigin}${OAUTH_TX_PATH}`);
      redirectUrl.searchParams.set('response_type', 'code');
      redirectUrl.searchParams.set('scope', 'openid email profile');
      redirectUrl.searchParams.set('state', oauthState);
      redirectUrl.searchParams.set('nonce', nonce);
      redirectUrl.searchParams.set('code_challenge', codeChallenge);
      redirectUrl.searchParams.set('code_challenge_method', 'S256');
      redirectUrl.searchParams.set('prompt', 'select_account');

      res.redirect(302, redirectUrl.toString());
    });

    app.get('/api/auth/google/callback', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const state = resolveState();
      if (state.status === 'error') {
        logger.warn(`[auth] google/callback blocked by auth config: ${safeAuthError(state.error)}`);
        res.redirect(302, '/?authError=not_configured');
        return;
      }
      if (state.status === 'disabled') {
        res.redirect(302, '/');
        return;
      }

      const { config, secrets } = state;
      clearOAuthTxCookie(res, req, config);

      const googleError = typeof req.query.error === 'string' ? req.query.error : undefined;
      if (googleError) {
        res.redirect(302, googleError === 'access_denied' ? '/?authError=cancelled' : '/?authError=oauth_failed');
        return;
      }

      const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
      const returnedState = typeof req.query.state === 'string' ? req.query.state.trim() : '';
      const rawTx = parseCookies(req.headers.cookie)[OAUTH_TX_COOKIE_NAME];
      const tx = rawTx
        ? verifySignedToken<OAuthTxPayload>(rawTx, secrets.sessionSecret, 'oauth_tx', Math.floor(now() / 1000))
        : null;

      if (!code || !returnedState || !tx || !timingSafeStringEqual(returnedState, tx.state)) {
        res.redirect(302, '/?authError=invalid_state');
        return;
      }

      try {
        const tokenBody = new URLSearchParams({
          code,
          client_id: secrets.clientId,
          client_secret: secrets.clientSecret,
          redirect_uri: `${config.publicOrigin}${OAUTH_TX_PATH}`,
          grant_type: 'authorization_code',
          code_verifier: tx.codeVerifier
        });
        const tokenResponse = await fetchImpl(GOOGLE_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: tokenBody.toString(),
          signal: AbortSignal.timeout(GOOGLE_FETCH_TIMEOUT_MS)
        });
        if (!tokenResponse.ok) {
          logger.warn(`[auth] Google token exchange failed with HTTP ${tokenResponse.status}`);
          res.redirect(302, '/?authError=oauth_failed');
          return;
        }
        const tokenPayload = await tokenResponse.json() as { id_token?: unknown };
        if (typeof tokenPayload.id_token !== 'string' || !tokenPayload.id_token) {
          logger.warn('[auth] Google token response did not include id_token');
          res.redirect(302, '/?authError=oauth_failed');
          return;
        }

        const identity = await verifyGoogleIdToken(tokenPayload.id_token, secrets.clientId, tx.nonce);
        if (!isEmailAllowed(identity.email, config)) {
          clearSessionCookie(res, req, config);
          logger.warn('[auth] denied Google sign-in for unallowlisted account');
          res.redirect(302, '/?authError=not_allowed');
          return;
        }

        setSessionCookie(res, req, config, secrets, identity);
        res.redirect(302, '/');
      } catch (error) {
        logger.warn(`[auth] Google OAuth callback failed: ${safeAuthError(error)}`);
        res.redirect(302, '/?authError=oauth_failed');
      }
    });

    app.post('/api/auth/logout', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      let enabledConfig: EnabledAuthConfig | null = null;
      try {
        const cfg = resolveConfig();
        if (!cfg.enabled) {
          res.json({ ok: true });
          return;
        }
        enabledConfig = cfg;
      } catch {
        // Still clear cookies even if config/secrets are currently unavailable.
      }

      if (enabledConfig && !isAllowedRequestOrigin(req, enabledConfig.publicOrigin)) {
        res.status(403).json(apiError('Cross-origin request rejected', 'Request origin does not match configured publicOrigin.', 'csrf_rejected'));
        return;
      }

      clearSessionCookie(res, req, enabledConfig);
      clearOAuthTxCookie(res, req, enabledConfig);
      res.json({ ok: true });
    });
  }

  const requireAuth: express.RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const state = resolveState();
    if (state.status === 'error') {
      logger.warn(`[auth] API request blocked due to auth config: ${safeAuthError(state.error)}`);
      res.status(503).json(apiError('Authentication is not configured on the server.', undefined, 'auth_config_error'));
      return;
    }
    if (state.status === 'disabled') {
      next();
      return;
    }

    const { config, secrets } = state;
    if (MUTATING_METHODS.has(req.method.toUpperCase()) && !isAllowedRequestOrigin(req, config.publicOrigin)) {
      res.status(403).json(apiError('Cross-origin request rejected', 'Request origin does not match configured publicOrigin.', 'csrf_rejected'));
      return;
    }

    const session = readVerifiedSession(req, secrets);
    if (!session) {
      res.status(401).json(apiError('Sign in with Google to continue.', undefined, 'auth_required'));
      return;
    }

    if (!isEmailAllowed(session.email, config)) {
      clearSessionCookie(res, req, config);
      res.status(403).json(apiError('Your Google account is not authorized for this workspace.', undefined, 'auth_forbidden'));
      return;
    }

    next();
  };

  return { resolveTrustProxy, mountRoutes, requireAuth };
}

export function signToken<T extends { purpose: TokenPurpose }>(payload: T, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const body = `v1.${encoded}`;
  const signature = crypto.createHmac('sha256', deriveSigningKey(secret, payload.purpose)).update(body).digest('base64url');
  return `${body}.${signature}`;
}

export function verifySignedToken<T extends { purpose: TokenPurpose; iat: number; exp: number }>(
  token: string,
  secret: string,
  purpose: TokenPurpose,
  nowSec = Math.floor(Date.now() / 1000)
): T | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const [, encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;

  const expectedSig = crypto.createHmac('sha256', deriveSigningKey(secret, purpose)).update(`v1.${encoded}`).digest('base64url');
  if (!timingSafeStringEqual(providedSig, expectedSig)) return null;

  const parsed = parseBase64UrlJson<T>(encoded);
  if (!parsed || parsed.purpose !== purpose) return null;
  if (typeof parsed.exp !== 'number' || typeof parsed.iat !== 'number') return null;
  if (parsed.exp <= nowSec || parsed.iat > nowSec + CLOCK_SKEW_SECONDS) return null;
  return parsed;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  if (!header) return result;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    if (!name || result[name] !== undefined) continue;
    const rawValue = part.slice(separator + 1).trim();
    try {
      result[name] = decodeURIComponent(rawValue);
    } catch {
      result[name] = rawValue;
    }
  }
  return result;
}

export function deriveInitials(name: string, email: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[words.length - 1][0]}`.toUpperCase();
  }
  if (words.length === 1 && words[0].length >= 2) {
    return words[0].slice(0, 2).toUpperCase();
  }
  const localPart = email.split('@')[0]?.replace(/[^A-Za-z0-9]/g, '') ?? '';
  return (localPart.slice(0, 2) || 'U').toUpperCase();
}

function isSecureRequest(config: EnabledAuthConfig, req: Pick<express.Request, 'secure'>): boolean {
  return config.publicOrigin.startsWith('https://') || Boolean(req.secure);
}

function toAuthUser(session: SessionPayload): AuthUser {
  return {
    email: session.email,
    name: session.name,
    ...(session.picture ? { picture: session.picture } : {}),
    initials: deriveInitials(session.name, session.email)
  };
}

function deriveSigningKey(secret: string, purpose: TokenPurpose): Buffer {
  return crypto.createHmac('sha256', secret).update(`lucidio:${purpose}:v1`).digest();
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function parseBase64UrlJson<T>(encoded: string): T | null {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as T : null;
  } catch {
    return null;
  }
}

function parseCacheControlMaxAgeMs(header: string | null): number | null {
  if (!header) return null;
  const match = header.match(/(?:^|[,\s])max-age=(\d+)/i);
  if (!match) return null;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(Math.max(seconds, 60), 86_400) * 1000;
}

function isAllowedRequestOrigin(req: express.Request, publicOrigin: string): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  return origin === publicOrigin;
}

function safeAuthError(error: unknown): string {
  if (error instanceof AuthConfigError) return error.details ? `${error.message}: ${error.details}` : error.message;
  return error instanceof Error ? error.message : String(error);
}
