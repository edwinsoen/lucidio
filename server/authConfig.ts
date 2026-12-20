import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export class AuthConfigError extends Error {
  constructor(message: string, public readonly details?: string) {
    super(message);
    this.name = 'AuthConfigError';
  }
}

export interface EnabledAuthConfig {
  enabled: true;
  publicOrigin: string;
  trustProxy: boolean | number;
  allowedEmails: ReadonlySet<string>;
}

export interface DisabledAuthConfig {
  enabled: false;
  trustProxy: boolean | number;
}

export type LoadedAuthConfig = EnabledAuthConfig | DisabledAuthConfig;

export interface ResolvedAuthSecrets {
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
}

export interface LoadAuthConfigOptions {
  filePath?: string;
  production?: boolean;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_LOCAL_AUTH_CONFIG_PATH = path.resolve(process.cwd(), 'server/auth-config.local.yaml');
const MIN_SESSION_SECRET_LENGTH = 32;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const validatedConfigCache = new Map<string, { mtimeMs: number; size: number; config: EnabledAuthConfig }>();

export function loadAuthConfig(options: LoadAuthConfigOptions = {}): LoadedAuthConfig {
  const env = options.env ?? process.env;
  const production = options.production ?? env.NODE_ENV === 'production';

  if (isTruthyEnv(env.LUCIDIO_AUTH_DISABLED)) {
    if (production) {
      throw new AuthConfigError('Authentication cannot be disabled in production', 'Remove LUCIDIO_AUTH_DISABLED when NODE_ENV=production.');
    }
    return { enabled: false, trustProxy: parseTrustProxyOverride(env.LUCIDIO_TRUST_PROXY) ?? false };
  }

  const filePath = options.filePath || env.LUCIDIO_AUTH_CONFIG || DEFAULT_LOCAL_AUTH_CONFIG_PATH;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new AuthConfigError(
      'Authentication config not found',
      'Copy server/auth-config.example.yaml to server/auth-config.local.yaml or set LUCIDIO_AUTH_CONFIG.'
    );
  }

  const originOverride = env.LUCIDIO_PUBLIC_ORIGIN?.trim() ?? '';
  const trustProxyOverride = env.LUCIDIO_TRUST_PROXY?.trim() ?? '';
  const cacheKey = `${filePath}|${originOverride}|${trustProxyOverride}`;
  const cached = validatedConfigCache.get(cacheKey);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.config;
  }

  let source: string;
  try {
    source = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new AuthConfigError('Unable to read auth config', errorMessage(error));
  }

  let parsed: unknown;
  try {
    parsed = YAML.parse(source);
  } catch (error) {
    throw new AuthConfigError('Unable to parse auth config YAML', errorMessage(error));
  }

  const config = validateAuthConfig(parsed, env);
  validatedConfigCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, config });
  return config;
}

export function resolveAuthSecrets(env: NodeJS.ProcessEnv = process.env): ResolvedAuthSecrets {
  const clientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim() ?? '';
  if (!clientId || isPlaceholder(clientId)) {
    throw new AuthConfigError('Missing Google OAuth client ID', 'Set environment variable GOOGLE_OAUTH_CLIENT_ID.');
  }

  const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() ?? '';
  if (!clientSecret || isPlaceholder(clientSecret)) {
    throw new AuthConfigError('Missing Google OAuth client secret', 'Set environment variable GOOGLE_OAUTH_CLIENT_SECRET.');
  }

  const sessionSecret = env.LUCIDIO_AUTH_SESSION_SECRET?.trim() ?? '';
  if (sessionSecret.length < MIN_SESSION_SECRET_LENGTH || isPlaceholder(sessionSecret)) {
    throw new AuthConfigError(
      'Invalid auth session secret',
      `Set environment variable LUCIDIO_AUTH_SESSION_SECRET to a random secret at least ${MIN_SESSION_SECRET_LENGTH} characters long.`
    );
  }

  return { clientId, clientSecret, sessionSecret };
}

export function isEmailAllowed(email: string, config: EnabledAuthConfig): boolean {
  return config.allowedEmails.has(email.trim().toLowerCase());
}

export function parseTrustProxyOverride(raw: string | undefined): boolean | number | undefined {
  if (raw === undefined || !raw.trim()) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  throw new AuthConfigError('Invalid auth config', 'LUCIDIO_TRUST_PROXY must be true, false, or a non-negative integer.');
}

function validateAuthConfig(value: unknown, env: NodeJS.ProcessEnv): EnabledAuthConfig {
  const root = asRecord(value, 'auth config');
  const auth = asRecord(root.auth, 'auth');

  const trustProxy = parseTrustProxyOverride(env.LUCIDIO_TRUST_PROXY)
    ?? parseTrustProxy(auth.trustProxy, 'auth.trustProxy');
  const rawOrigin = env.LUCIDIO_PUBLIC_ORIGIN?.trim() || stringValue(auth.publicOrigin, 'auth.publicOrigin');
  const publicOrigin = normalizePublicOrigin(rawOrigin);
  const allowlist = asRecord(auth.allowlist, 'auth.allowlist');
  const allowedEmails = parseAllowlistEmails(allowlist.emails);

  return { enabled: true, publicOrigin, trustProxy, allowedEmails };
}

function normalizePublicOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AuthConfigError('Invalid auth config', 'auth.publicOrigin must be a valid http:// or https:// origin.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AuthConfigError('Invalid auth config', 'auth.publicOrigin must use http:// or https://.');
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new AuthConfigError('Invalid auth config', 'auth.publicOrigin must not include a path, query, or hash.');
  }
  return parsed.origin;
}

function parseTrustProxy(value: unknown, label: string): boolean | number {
  if (value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  throw new AuthConfigError('Invalid auth config', `${label} must be a boolean or non-negative integer.`);
}

function parseAllowlistEmails(value: unknown): ReadonlySet<string> {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AuthConfigError('Invalid auth config', 'auth.allowlist.emails must be a non-empty list of email addresses.');
  }
  const allowedEmails = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const raw = value[index];
    if (typeof raw !== 'string' || !EMAIL_RE.test(raw.trim())) {
      throw new AuthConfigError('Invalid auth config', `auth.allowlist.emails[${index}] must be a valid email address.`);
    }
    allowedEmails.add(raw.trim().toLowerCase());
  }
  return allowedEmails;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AuthConfigError('Invalid auth config', `${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AuthConfigError('Invalid auth config', `${label} must be a non-empty string.`);
  }
  return value.trim();
}

function isPlaceholder(value: string): boolean {
  return /^<.+>$/.test(value) || /^YOUR_/i.test(value) || value.toLowerCase().includes('replace-me');
}

function isTruthyEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
