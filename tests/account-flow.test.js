import test from 'node:test';
import assert from 'node:assert/strict';
import { signInAndActivate, shouldOpenAccountDialog } from '../src/features/cloud/accountFlow.js';

test('sign-in flow identifies Auth rejection separately from tracker-load failure', async () => {
  const authError = new Error('Invalid login credentials');
  await assert.rejects(signInAndActivate({ signIn: async () => { throw authError; } }, 'a@example.test', 'secret', async () => {}), (error) => error === authError && error.phase === 'authentication');

  const trackerError = new Error('Invalid path specified in request URL');
  await assert.rejects(signInAndActivate({ signIn: async () => ({ user: { id: 'u' } }) }, 'a@example.test', 'secret', async () => { throw trackerError; }), (error) => error === trackerError && error.phase === 'tracker-load');
});

test('account dialog opens for recovery callbacks on app routes without changing normal app startup', () => {
  assert.equal(shouldOpenAccountDialog({ pathname: '/app' }), false);
  assert.equal(shouldOpenAccountDialog({ pathname: '/app', search: '?recovery=1' }), true);
  assert.equal(shouldOpenAccountDialog({ pathname: '/app', recoveryMode: true }), true);
  assert.equal(shouldOpenAccountDialog({ pathname: '/app', recoveryError: true }), true);
  assert.equal(shouldOpenAccountDialog({ pathname: '/signin' }), true);
  assert.equal(shouldOpenAccountDialog({ pathname: '/app', search: '?account=1' }), true);
});
