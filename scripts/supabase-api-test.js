import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTestEnvironment, TEST_PROJECT_REF } from './test-environment.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const envPath = resolve(root, '.env.test.local');
const accountVariables = [
  'RITUAL_API_TEST_USER_A_EMAIL', 'RITUAL_API_TEST_USER_A_PASSWORD',
  'RITUAL_API_TEST_USER_B_EMAIL', 'RITUAL_API_TEST_USER_B_PASSWORD',
];

function fail(message) {
  console.error(`Supabase API tests not started: ${message}`);
  process.exit(1);
}

let testConfig;
try {
  testConfig = parseTestEnvironment(await readFile(envPath, 'utf8'));
} catch (error) {
  fail(error.message);
}

const accountConfig = Object.fromEntries(accountVariables.map((name) => [name, process.env[name]]));
const missing = accountVariables.filter((name) => typeof accountConfig[name] !== 'string' || accountConfig[name].length === 0);
if (missing.length) fail(`set the local test account variables: ${missing.join(', ')}. No API request was made.`);
if (accountConfig.RITUAL_API_TEST_USER_A_EMAIL.trim().toLowerCase() === accountConfig.RITUAL_API_TEST_USER_B_EMAIL.trim().toLowerCase()) {
  fail('User A and User B must be separate pre-provisioned synthetic accounts. No API request was made.');
}

console.log(`Running live Supabase API tests against disposable project ${TEST_PROJECT_REF}.`);
const child = spawnSync(process.execPath, ['--test', 'tests/supabase-api.test.js'], {
  cwd: root,
  env: {
    ...process.env,
    SUPABASE_URL: testConfig.supabaseUrl,
    SUPABASE_ANON_KEY: testConfig.anonKey,
  },
  stdio: 'inherit',
});

if (child.error) fail('Node could not start the test runner. No credential values were printed.');
if (child.signal) fail('The API test runner was interrupted; inspect the disposable accounts for test markers and follow the cleanup guide.');
process.exitCode = child.status ?? 1;
