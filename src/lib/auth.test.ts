import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { authErrorMessage, consumeAuthErrorFromSearch, isAuthHttpError } from './auth';
import { ClientHttpError, isTransientClientError } from './retry';

describe('frontend auth helpers', () => {
  it('maps known authError codes and falls back cleanly', () => {
    assert.match(authErrorMessage('not_allowed'), /allowlist/i);
    assert.match(authErrorMessage('cancelled'), /cancelled/i);
    assert.match(authErrorMessage('not_configured'), /not configured/i);
    assert.equal(authErrorMessage(null), '');
    assert.match(authErrorMessage('unknown_code'), /Sign-in failed/i);
  });

  it('extracts authError while preserving unrelated query parameters', () => {
    assert.deepEqual(consumeAuthErrorFromSearch('?authError=not_allowed'), {
      code: 'not_allowed',
      cleanedSearch: ''
    });
    assert.deepEqual(consumeAuthErrorFromSearch('?project=p1&authError=cancelled&view=grid'), {
      code: 'cancelled',
      cleanedSearch: '?project=p1&view=grid'
    });
    assert.deepEqual(consumeAuthErrorFromSearch('?project=p1'), {
      code: null,
      cleanedSearch: '?project=p1'
    });
  });

  it('detects auth failures without misclassifying 403 csrf_rejected or retrying 503 auth_config_error', () => {
    assert.equal(isAuthHttpError(new ClientHttpError('Unauthorized', 401, 'auth_required')), true);
    assert.equal(isAuthHttpError(new ClientHttpError('Forbidden', 403, 'auth_forbidden')), true);
    assert.equal(isAuthHttpError(new ClientHttpError('Cross-origin rejected', 403, 'csrf_rejected')), false);
    assert.equal(isAuthHttpError(new ClientHttpError('Service Unavailable', 503, 'auth_config_error')), true);
    assert.equal(isTransientClientError(new ClientHttpError('Service Unavailable', 503, 'auth_config_error')), false);
    assert.equal(isTransientClientError(new ClientHttpError('Service Unavailable', 503)), true);
    assert.equal(isAuthHttpError(new ClientHttpError('Not Found', 404)), false);
    assert.equal(isAuthHttpError(new Error('Network error')), false);
  });
});
