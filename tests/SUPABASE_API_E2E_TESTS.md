# Supabase API end-to-end tests

These opt-in tests make real HTTPS requests to the Supabase Auth and PostgREST
APIs. They are separate from `npm test` and must use only the disposable
project `uwcvvcrlkcdtpvmaywuy`. They never create or delete Auth users and never
use a service-role key.

## Prerequisites

1. In the Supabase Dashboard, confirm the project reference is
   `uwcvvcrlkcdtpvmaywuy`. Do not use production reference
   `fockxcnnwouwdhfptrmn`.
2. Create two synthetic, pre-provisioned users in the disposable project's
   Auth dashboard. Sign into each account once and create a tracker document
   using the app. The tests refuse to write if either account has no existing
   tracker row; this lets cleanup restore documents through the public save
   RPC without deleting rows.
3. Put only the disposable project's Project URL and public anon/publishable
   key in the ignored `.env.test.local`, using the documented local test setup.
   The test runner validates the exact project URL and rejects secret/service
   role keys before making any request.
4. Set these four process-local environment variables to the two synthetic
   accounts. Do not put real-user credentials here, commit them, or share them
   in chat:

   ```text
   RITUAL_API_TEST_USER_A_EMAIL
   RITUAL_API_TEST_USER_A_PASSWORD
   RITUAL_API_TEST_USER_B_EMAIL
   RITUAL_API_TEST_USER_B_PASSWORD
   ```

   The runner does not print their values. It logs in to the disposable Auth
   endpoint (the credentials are not sent to PostgREST) and keeps access/
   refresh tokens in in-memory storage.

## Run

From the repository root, run:

```powershell
npm run test:supabase-api
```

The command fails closed before making a request if `.env.test.local` is
missing, its URL is not exactly the disposable project URL, the public key is
missing/privileged, either account variable is absent, or both account emails
are the same. It does not fall back to `.env.local` and is not part of `npm
test`.

The test first authenticates both accounts, confirms each has an existing row,
and checks cross-user reads through PostgREST. It then appends uniquely named
notes while preserving each original document, verifies each user can save
and update their own row, checks that forged `user_id` document data does not
change row ownership, attempts direct INSERT/UPDATE/DELETE requests, and
submits a stale revision. It verifies the other user's document and revision
remain unchanged.

## Data preservation and cleanup

Before any write, the suite requires both synthetic users to already have a
tracker row and keeps an in-memory copy of each original JSON document. On
completion, it restores the original document through the authenticated save
RPC, which advances the revision but does not delete a row. The direct write
probes target an existing primary key for INSERT and fresh nonexistent UUIDs
for UPDATE/DELETE, so they cannot add or delete existing tracker rows.

Cleanup is conditional: the runner restores only when the current document
still matches a state written by this test run. If another client changed the
document, or a request/process was interrupted, automatic restore is refused
to protect that newer data. The test reports which synthetic account needs
manual cleanup without printing its email or tracker content. In that case,
sign into only that disposable account in the app, remove any note whose ID
starts with `rh-api-`, and save the tracker. If a forged `user_id` top-level
field remains after interruption, a normal app save serializes the supported
snapshot fields and removes that unknown field. Do not delete tracker rows to
clean up.

Do not use these tests concurrently with other sessions using the same
synthetic accounts. The concurrency database test is documented separately in
`SUPABASE_DATABASE_SECURITY_TESTS.md`.

## Scope and interpretation

These are live Auth/PostgREST API tests; they do not execute SQL or prove
catalog-level role grants. The migration and real-database tests remain
separate. They do not test email delivery, password recovery links, browser
guest migration, or production configuration. Never change production
environment variables or point this runner at production.
