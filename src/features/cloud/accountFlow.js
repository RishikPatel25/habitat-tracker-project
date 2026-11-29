export async function signInAndActivate(client, email, password, activate) {
  let session;
  try { session = await client.signIn(email, password); }
  catch (error) { error.phase = 'authentication'; throw error; }
  try { await activate(session); }
  catch (error) { error.phase = 'tracker-load'; throw error; }
  return session;
}
