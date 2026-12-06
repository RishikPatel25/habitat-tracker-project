export async function signInAndActivate(client, email, password, activate) {
  let session;
  try { session = await client.signIn(email, password); }
  catch (error) { error.phase = 'authentication'; throw error; }
  try { await activate(session); }
  catch (error) { error.phase = 'tracker-load'; throw error; }
  return session;
}

export function shouldOpenAccountDialog({ pathname = '', search = '', recoveryMode = false, recoveryError = false } = {}) {
  const query = new URLSearchParams(search);
  return pathname === '/signin' || pathname === '/signin/' || query.has('account')
    || query.get('recovery') === '1' || recoveryMode || recoveryError;
}
