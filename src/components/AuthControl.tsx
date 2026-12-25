import { useEffect, useRef, useState } from 'react';
import { ChevronDown, LogIn, LogOut } from 'lucide-react';
import type { AuthUser } from '../types';
import type { AuthStatus } from '../app/useAuth';

export function AuthControl({
  status,
  authEnabled,
  user,
  authError,
  signingOut,
  onSignIn,
  onSignOut
}: {
  status: AuthStatus;
  authEnabled: boolean;
  user: AuthUser | null;
  authError: string;
  signingOut: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setAvatarFailed(false);
  }, [user?.picture]);

  useEffect(() => {
    if (!open) return;
    function handlePointer(event: PointerEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    window.addEventListener('pointerdown', handlePointer);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointer);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  if (!authEnabled) return null;

  if (status === 'loading') {
    return (
      <div className="auth-control">
        <span className="auth-pill loading" aria-busy="true">Checking…</span>
      </div>
    );
  }

  if (status === 'authenticated' && user) {
    return (
      <div className="auth-control" ref={ref}>
        <button
          type="button"
          className="auth-pill"
          aria-expanded={open}
          aria-label={`Account menu for ${user.email}`}
          onClick={() => setOpen((value) => !value)}
        >
          {user.picture && !avatarFailed ? (
            <img className="auth-avatar" src={user.picture} alt="" referrerPolicy="no-referrer" onError={() => setAvatarFailed(true)} />
          ) : (
            <span className="auth-avatar-fallback" aria-hidden="true">{user.initials}</span>
          )}
          <span className="auth-user-name">{user.name}</span>
          <ChevronDown size={14} strokeWidth={2.2} />
        </button>
        {open && (
          <div className="auth-menu">
            <div className="auth-menu-identity">
              <strong>{user.name}</strong>
              <span>{user.email}</span>
            </div>
            <button
              type="button"
              className="auth-menu-signout"
              disabled={signingOut}
              onClick={() => { setOpen(false); onSignOut(); }}
            >
              <LogOut size={14} />
              {signingOut ? 'Signing out…' : 'Sign out'}
            </button>
          </div>
        )}
      </div>
    );
  }

  const misconfigured = status === 'misconfigured';
  return (
    <div className="auth-control">
      <button
        type="button"
        className="auth-signin-button"
        disabled={misconfigured}
        title={misconfigured ? (authError || 'Authentication is not configured on the server.') : 'Sign in with Google'}
        onClick={onSignIn}
      >
        <LogIn size={14} strokeWidth={2.2} />
        <span>Sign in</span>
      </button>
    </div>
  );
}
