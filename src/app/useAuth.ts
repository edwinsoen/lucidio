import { useCallback, useEffect, useRef, useState } from 'react';
import type { AuthUser } from '../types';
import { api } from '../lib/api';
import { authErrorMessage, consumeAuthErrorFromSearch, isAuthHttpError } from '../lib/auth';
import { deleteModelCatalogCache } from '../lib/idb';

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated' | 'misconfigured';

export interface AuthState {
  status: AuthStatus;
  authEnabled: boolean;
  isAuthorized: boolean;
  user: AuthUser | null;
  authError: string;
  signingOut: boolean;
  signIn: () => void;
  signOut: () => Promise<void>;
  handleAuthFailure: (error: unknown) => boolean;
}

export function useAuth(): AuthState {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [authEnabled, setAuthEnabled] = useState(true);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authError, setAuthError] = useState('');
  const [signingOut, setSigningOut] = useState(false);
  const queryErrorRef = useRef('');
  const statusRef = useRef<AuthStatus>(status);
  statusRef.current = status;
  const sessionSeqRef = useRef(0);

  const refreshSession = useCallback(async () => {
    const seq = ++sessionSeqRef.current;
    try {
      const session = await api.authSession();
      if (seq !== sessionSeqRef.current) return;
      setAuthEnabled(session.authEnabled);
      if (!session.configured) {
        setStatus('misconfigured');
        setUser(null);
        setAuthError(session.error || 'Google authentication is not configured on the server.');
        return;
      }
      if (session.authenticated) {
        queryErrorRef.current = '';
        setStatus('authenticated');
        setUser(session.user ?? null);
        setAuthError('');
        return;
      }
      setStatus('unauthenticated');
      setUser(null);
      setAuthError(session.error || queryErrorRef.current || '');
    } catch (error) {
      if (seq !== sessionSeqRef.current) return;
      // Preserve an active authenticated session across transient network/server-restart blips.
      if (statusRef.current === 'authenticated') return;
      setStatus('unauthenticated');
      setUser(null);
      setAuthError(error instanceof Error ? error.message : 'Unable to check authentication status.');
    }
  }, []);

  useEffect(() => {
    const { code, cleanedSearch } = consumeAuthErrorFromSearch(window.location.search);
    if (code) {
      const message = authErrorMessage(code);
      queryErrorRef.current = message;
      setAuthError(message);
      const nextUrl = `${window.location.pathname}${cleanedSearch}${window.location.hash}`;
      window.history.replaceState(null, '', nextUrl);
    }

    void refreshSession();
    const onFocus = () => { void refreshSession(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshSession]);

  const signIn = useCallback(() => {
    window.location.assign(api.googleSignInUrl());
  }, []);

  const signOut = useCallback(async () => {
    if (signingOut) return;
    sessionSeqRef.current += 1;
    setSigningOut(true);
    try {
      await api.logout();
    } catch {
      // Clear local session view even if the server cookie was already absent.
    } finally {
      queryErrorRef.current = '';
      void deleteModelCatalogCache().catch(() => undefined);
      setUser(null);
      setStatus('unauthenticated');
      setAuthError('');
      setSigningOut(false);
    }
  }, [signingOut]);

  const handleAuthFailure = useCallback((error: unknown): boolean => {
    if (!isAuthHttpError(error)) return false;
    sessionSeqRef.current += 1;
    setUser(null);
    if (error.code === 'auth_config_error') {
      setStatus('misconfigured');
      setAuthError(error.message || 'Google authentication is not configured on the server.');
    } else {
      setStatus('unauthenticated');
      setAuthError(error.message || 'Sign in with Google to continue.');
    }
    return true;
  }, []);

  return {
    status,
    authEnabled,
    isAuthorized: status === 'authenticated',
    user,
    authError,
    signingOut,
    signIn,
    signOut,
    handleAuthFailure
  };
}
