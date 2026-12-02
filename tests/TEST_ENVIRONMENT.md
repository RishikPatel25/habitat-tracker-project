# Local Supabase test environment

The disposable project is `uwcvvcrlkcdtpvmaywuy`. Its local configuration is
kept in the ignored `.env.test.local` file. The file is prefilled with only
that project's URL; add the **public anon/publishable key from this test
project** to `SUPABASE_ANON_KEY` before starting the app. Do not copy the key
from production and never use a service-role/secret key.

Start the app with the isolated test configuration:

```powershell
npm run start:test
```

Open `http://127.0.0.1:4173/app`. The test launcher reads only
`.env.test.local`, requires the exact disposable project URL and a public key,
overrides inherited Supabase environment variables, and refuses privileged
keys. It does not fall back to `.env.local` if the test key is missing or
invalid.

For existing production-configured local development, use:

```powershell
npm start
```

That command retains the existing `.env.local` behavior. Do not rename,
overwrite, or copy test credentials into `.env.local`. Stop the test server
with `Ctrl+C` before starting the other environment.

`npm run build` and the Vercel deployment configuration are unchanged. The
static production build does not read `.env.test.local`; that file is ignored
by Git and is not included in the published asset bundle.
