import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseTestEnvironment, TEST_PROJECT_REF, TEST_PROJECT_URL } from '../scripts/test-environment.js';

function publicTestJwt(ref = TEST_PROJECT_REF, role = 'anon') {
  const payload = Buffer.from(JSON.stringify({ ref, role })).toString('base64url');
  return `header.${payload}.signature`;
}

test('test environment accepts only the named disposable project and its anon key', () => {
  assert.deepEqual(parseTestEnvironment(`SUPABASE_URL=${TEST_PROJECT_URL}\nSUPABASE_ANON_KEY=${publicTestJwt()}\n`), {
    supabaseUrl: TEST_PROJECT_URL,
    anonKey: publicTestJwt(),
  });
});

test('test environment rejects the protected production project URL', () => {
  assert.throws(() => parseTestEnvironment('SUPABASE_URL=https://fockxcnnwouwdhfptrmn.supabase.co\nSUPABASE_ANON_KEY=some-public-key-that-is-long-enough'), /must be exactly/);
});

test('test environment rejects keys for another project, privileged keys, and unknown settings', () => {
  assert.throws(() => parseTestEnvironment(`SUPABASE_URL=${TEST_PROJECT_URL}\nSUPABASE_ANON_KEY=${publicTestJwt('fockxcnnwouwdhfptrmn')}`), /different Supabase project/);
  assert.throws(() => parseTestEnvironment(`SUPABASE_URL=${TEST_PROJECT_URL}\nSUPABASE_ANON_KEY=sb_secret_${'x'.repeat(30)}`), /secret\/service-role/);
  assert.throws(() => parseTestEnvironment(`SUPABASE_URL=${TEST_PROJECT_URL}\nSUPABASE_ANON_KEY=${publicTestJwt(TEST_PROJECT_REF, 'service_role')}`), /privileged database key/);
  assert.throws(() => parseTestEnvironment(`SUPABASE_URL=${TEST_PROJECT_URL}\nSUPABASE_ANON_KEY=${publicTestJwt()}\nDATABASE_URL=anything`), /Unsupported test environment variable/);
});

test('test credentials are explicitly ignored by Git', async () => {
  const gitignore = await readFile(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.match(gitignore, /^\.env\.test\.local$/m);
  assert.match(gitignore, /^\.env\.\*$/m);
});
