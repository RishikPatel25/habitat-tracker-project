# Supabase database security test plan

The Node tests in this repository inspect migration source and mock PostgREST
responses. They do **not** prove that PostgreSQL installed the grants, RLS
policies, function owner, or function body correctly. Run the checks below only
against a disposable local Supabase instance or a dedicated disposable test
project with synthetic accounts. Never point this plan at production or real
user data.

Use the project's public/anon key plus access tokens for two synthetic users.
Keep any test credentials in the test runner's environment; do not commit them
or add a service-role key to frontend configuration.

## Required database checks

1. Apply migrations `0001` and `0002` to the disposable database. Confirm RLS is
   enabled and forced, `authenticated` has SELECT only, and `PUBLIC`, `anon`,
   and `authenticated` have no table INSERT, UPDATE, or DELETE privileges.
2. As User A, call `save_my_tracker_document` with expected revision `0`; verify
   the returned row belongs to A and has revision `1`. Read it through
   PostgREST. Verify User B cannot read it.
3. As User A, save using the current revision and verify it increments by one.
   Retry using the stale revision and verify SQLSTATE `40001` / revision conflict
   without changing the row.
4. From concurrent requests for the same user and same expected revision, verify
   exactly one write succeeds and the other receives a revision conflict. Then
   verify the app's merge-and-retry flow can save at the new revision.
5. With User A's JWT, attempt direct INSERT, UPDATE, and DELETE through
   PostgREST; all must be rejected. Attempt to insert or update a row with User
   B's `user_id`; it must also be rejected. The save RPC has no user ID argument;
   submit a document containing a forged `user_id` field and verify the row key
   and returned row still belong to A.
6. Without a user JWT, attempt the save RPC and direct table mutations; verify
   they are rejected. Exercise invalid root values and malformed known snapshot
   containers through the RPC and verify the stored row/revision is unchanged.
7. In the disposable project only, delete synthetic User A through the Auth
   Admin API and verify the FK cascade removes A's tracker row while User B's
   row remains. There is intentionally no tracker-delete RPC or frontend
   deletion method in this change.

Record the Supabase version, migration result, role/JWT used for each check, and
observed HTTP/SQLSTATE outcomes. Do not treat the source assertions or mocked
tests as a substitute for these database checks.
