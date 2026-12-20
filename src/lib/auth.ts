import { ClientHttpError } from './retry';

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  not_allowed: 'This Google account is not on the allowlist for this workspace.',
  cancelled: 'Google sign-in was cancelled.',
  invalid_state: 'Sign-in session expired. Please try signing in again.',
  oauth_failed: 'Google sign-in failed. Please try again.',
  not_configured: 'Google authentication is not configured on the server.'
};

export function authErrorMessage(code: string | null | undefined): string {
  if (!code) return '';
  return AUTH_ERROR_MESSAGES[code] ?? 'Sign-in failed. Please try again.';
}

export function consumeAuthErrorFromSearch(search: string): { code: string | null; cleanedSearch: string } {
  const params = new URLSearchParams(search);
  const code = params.get('authError');
  if (!code) return { code: null, cleanedSearch: search };
  params.delete('authError');
  const next = params.toString();
  return { code, cleanedSearch: next ? `?${next}` : '' };
}

export function isAuthHttpError(error: unknown): error is ClientHttpError {
  if (!(error instanceof ClientHttpError)) return false;
  return error.status === 401 || error.code === 'auth_forbidden' || error.code === 'auth_config_error';
}
