import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTestEnvironment, TEST_PROJECT_REF } from './test-environment.js';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const testEnvPath = resolve(projectRoot, '.env.test.local');

try {
  const contents = await readFile(testEnvPath, 'utf8');
  const config = parseTestEnvironment(contents);

  // Override any inherited shell settings before importing the server. Both
  // values are required, so server.js cannot fall back to production .env.local.
  process.env.SUPABASE_URL = config.supabaseUrl;
  process.env.SUPABASE_ANON_KEY = config.anonKey;
  console.log(`Starting Ritual Habit with disposable Supabase project ${TEST_PROJECT_REF}.`);
  await import('../server.js');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
