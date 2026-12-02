export const TEST_PROJECT_REF = 'uwcvvcrlkcdtpvmaywuy';
export const TEST_PROJECT_URL = `https://${TEST_PROJECT_REF}.supabase.co`;

function decodeJwtPayload(value) {
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function parseTestEnvironment(contents) {
  const values = new Map();
  for (const [index, rawLine] of contents.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) throw new Error(`Invalid test environment entry on line ${index + 1}.`);
    const [, name, rawValue] = match;
    if (!['SUPABASE_URL', 'SUPABASE_ANON_KEY'].includes(name)) {
      throw new Error(`Unsupported test environment variable ${name}. Only test-project public Supabase settings are allowed.`);
    }
    if (values.has(name)) throw new Error(`Duplicate ${name} entry in .env.test.local.`);
    let value = rawValue.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values.set(name, value);
  }

  const url = values.get('SUPABASE_URL');
  if (url !== TEST_PROJECT_URL) {
    throw new Error(`SUPABASE_URL in .env.test.local must be exactly ${TEST_PROJECT_URL}.`);
  }

  const anonKey = values.get('SUPABASE_ANON_KEY');
  if (!anonKey || anonKey.length < 20) {
    throw new Error('Set SUPABASE_ANON_KEY in .env.test.local to the disposable project’s public anon/publishable key. Production .env.local is never used as a fallback.');
  }
  if (/^sb_secret_/i.test(anonKey)) {
    throw new Error('A Supabase secret/service-role key is not allowed in .env.test.local.');
  }

  const claims = decodeJwtPayload(anonKey);
  if (claims?.role && claims.role !== 'anon') {
    throw new Error('The test frontend key must be a public anon key, not a privileged database key.');
  }
  if (claims?.ref && claims.ref !== TEST_PROJECT_REF) {
    throw new Error('The public anon key in .env.test.local belongs to a different Supabase project.');
  }
  if (anonKey.split('.').length === 3 && !claims) {
    throw new Error('The JWT-shaped test key is malformed. Use the disposable project’s public anon key.');
  }

  return { supabaseUrl: url, anonKey };
}
