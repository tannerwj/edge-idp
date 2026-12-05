# Testing

End-to-end tests are the primary check: they boot a real Worker with a real
D1 database and drive real passkey ceremonies through a virtual
authenticator. Unit tests exist only for parsers and small algorithms. Mocks
are used only at the network and process edges.

Code references use the form `tests/file.mjs › section`. The behavior these
suites protect is explained in [THREAT_MODEL.md](THREAT_MODEL.md) and
[ARCHITECTURE.md](ARCHITECTURE.md).

## Before you commit

```bash
npm run typecheck && npm run gates && npm run db:check
npm test
npm run test:e2e
```

Add `npm run test:e2e:setup` and `npm run test:security` when you touch setup,
instance resolution (`src/instance.ts`, `src/setup.tsx`) or anything
security-related. CI installs Chromium and runs both typechecks, formatting, unit tests,
source gates, migration checks, generated asset consistency, portable bundle
size and the local browser, API, setup, security and smoke suites. The main
flow uses offline mode in CI. Run it without that flag to check external
integrations before release.

## Prerequisites

- `npm install`.
- Chromium for Playwright, once: `npx playwright install chromium`. Needed by
  `full.mjs`, `setup.mjs` and `tests/security/no-user-verification.mjs`.
- No Cloudflare login is needed for local suites: `cf dev` and `wrangler dev`
  run the Worker and D1 locally. `test:e2e:staging` and `npm run smoke` hit a
  deployed Worker; staging also needs a `cf` login scoped to the repo (see
  DEPLOY.md › 2) because it resets the staging database.
- Network access for the CIMD step in `full.mjs`, unless `E2E_OFFLINE=1`.

## Suites

| Command                    | What it runs                                           | Target                              |
| -------------------------- | ------------------------------------------------------ | ----------------------------------- |
| `npm test`                 | `tests/unit.test.ts` (vitest)                          | none                                |
| `npm run test:e2e`         | `tests/e2e/full.mjs`, then `api.mjs` and `catalog.mjs` | throwaway local (`cf dev`)          |
| `npm run test:e2e:setup`   | `tests/e2e/setup.mjs`                                  | throwaway portable (`wrangler dev`) |
| `npm run test:security`    | each `tests/security/*.mjs`                            | throwaway local or portable         |
| `npm run test:e2e:staging` | `tests/e2e/full.mjs` with `E2E_STAGE=staging`          | deployed staging Worker             |
| `npm run smoke`            | `tests/smoke/**/*.e2e.ts`                              | any deployed instance               |

Every script prints `ok` / `FAIL` lines and exits non-zero on any failure.

### Browser performance

Run `node tests/e2e/performance.mjs` for a local Chromium baseline. It measures a warm Worker with a fresh browser context on each navigation and reports the median of five runs. It covers sign-in, the launcher, account, admin overview, apps, audit and People, including a 500-person directory and a narrow viewport. The same run verifies directory pagination and cross-page search, then times a successful OIDC authorization, token exchange and UserInfo request. HTML bytes are decoded document bytes. Timings depend on the host and exclude real network latency.

### Unit (`npm test`)

Vitest with `environment: "node"`, including only `tests/unit.test.ts`. It
covers `timingSafeEqualHex`, `emailKey`, the upstream `newerVersion`
comparison, access-grant resolution, the bulk-invite parser and the backup
parser
(`vitest.config.ts`). Each case names a
failure the e2e suites can't see: unequal lengths in the constant-time
compare, non-ASCII email case folding, version ordering, grant leaks across
users, groups, audiences and public accounts, bulk-invite lines that
would invite the wrong address or a name with no address, and backup files
that aren't a version 1 backup or carry non-identifier column names or
nested values. Helpers that every e2e
ceremony already exercises (base64url, `sha256Hex`, `rpIdFromIssuer`) have no
unit tests.

The access-grant cases start from the ways resolution could leak access: a
grant for another user or a group the user isn't in, an app-group grant
reaching an ungrouped app, and a grant with no target matching an ungrouped
app (both sides `NULL`). Then roles: a role-less grant still grants access, and
roles from user, group and app-group grants are unioned and de-duplicated.
`claimsForClient` then starts from leaks across audiences: a client linked to
one app must never see another app's roles or the app list; with access but no
role it gets an empty list; an unlinked client gets the sorted app list
without roles, skipping apps that have no slug.

The `newerVersion` expected values were worked out by hand from MAJOR.MINOR.PATCH
ordering, not by running the code: numeric (not lexical) comparison, major
then minor then patch, equal is not newer, pre-release and build suffixes are
ignored, and anything that isn't a full three-part version never reports an
update.

The catalog regression measures the server-rendered list at 16 and 64 apps
and requires only the two shared dialogs on the initial page. It also verifies
the admin connection form, audience preview and explicit import. The restore
drill imports the reviewed backup into a fresh local database, signs in with
a restored credential and verifies a restored client's signed ID token and
role. `npm run smoke:local` exercises the deployed smoke tests against a
configured disposable Worker.

### Full flow (`tests/e2e/full.mjs`)

The main suite. It boots a throwaway `cf dev` instance on a random port in
8790–8889 with `http://localhost:<port>` as the issuer (localhost is a secure
context, so WebAuthn works over plain http), then drives Chromium with a
virtual authenticator through:

- seeding an admin, then enrollment and passkey sign-in;
- the step-up requirement for credential changes, and for sensitive admin
  actions: with the recheck aged out, creating an API token goes to the
  passkey prompt and comes back to the page (the suite rechecks before the
  MCP and settings sections so a slow run never trips the 5-minute window);
- enrollment links are fragment-only: the token is single-use and the old
  `/enroll/<token>` path is gone;
- the admin UI, including creating an app group and an app in it, granting a
  group a role through the Access dialog, and the launcher showing the section,
  opening tiles in a new tab, showing a favorited app under Favorites and filtering
  a seven-app launcher by name, including restoring empty sections when search is cleared;
- the same-origin guard;
- the OIDC authorization code flow, `prompt` and `max_age`;
- the regression that app tokens can't drive the admin API;
- MCP discovery, MCP via dynamic client registration (Cursor/Claude Code
  style), including code mode;
- that a dynamically registered client asking for `openid groups` gets
  `groups` but no `apps` or `roles` (it uses its own registration so the
  remembered-consent checks that follow are unaffected);
- public sign-up in a second browser with its own virtual authenticator: the
  "Create an account" link on an open app's sign-in, sign-up landing back in
  the app with a code, an ID token with the name and `public` group but no
  email, refusal at a members-only app (and of sign-up there), refusal to make
  the account an admin, and admission after "Make member";
- `apps_connect` with the Grafana template: the registered redirect URI, a
  secret pickup that works once (and the secret never appearing in the MCP
  result), a sign-in through the new client whose ID token carries only that
  app's role and no app list, and the same sign-in refused once its grants are
  removed;
- refresh token rotation and reuse detection, and revoking consent;
- API tokens;
- CIMD, using Claude Code's real metadata document;
- the audit trail, the maintenance cron, every settings tab rendering, email
  settings (a sender, the on switch, and a test message read back from the
  outbox), and the feedback and update notice;
- emailed invites: the dialog's email option, the link in the message
  working, Pending invites listing the person, Resend mailing a new link that
  retires the old one, Revoke killing it, and a bulk invite with one bad line;
- self-service email change: the switch in Settings › Email, the
  confirmation link to the new address, nothing changing until it's opened,
  the switch happening on confirm, the notice to the old address, and the
  link working once;
- sign-in help, alerts and webhooks: a signed webhook to a local receiver
  (its `x-edge-idp-signature` checked against the stored secret), admin
  alert emails, the "Lost your passkey?" link, the same answer for known and
  unknown addresses, an approval-mode request reaching the webhook, admin
  email and Overview, approving it emailing a working link, automatic mode
  emailing a member directly but still queueing an admin's request, and the
  "you're now an admin" notice;
- email sign-in links and per-app policy: the switch, a link for a member
  but never an admin, the confirmation page naming the account, an `email`
  session, the notice to the person, `amr: ["otp"]` in an app's ID token, an
  app requiring a passkey sending that session back to sign in, and the link
  working once;
- back-channel logout: discovery advertising it, the code redemption
  recording the app sign-in, signing someone out everywhere posting a logout
  token that verifies against JWKS (`typ: logout+jwt`, `aud`, `sub`, the
  `events` claim, no `nonce`) to a local receiver, and the record being
  cleared; and Access revocation refused while the Cloudflare token is the
  one saved in settings;
- backup and restore: the download holding people, passkey public keys and
  groups but no sessions or Cloudflare token, and a restore bringing a
  deleted group back without touching existing people.

### OIDC API (`tests/e2e/api.mjs`)

Runs as the second half of `npm run test:e2e`. It needs no browser: it boots a
local instance on fixed port 18877, seeds a user, a confidential client, a
session, `family` and `friends` groups, an app group, three apps and four
grants straight into D1, then checks discovery, JWKS, `/authorize` validation,
the full code flow (PKCE mismatch, wrong secret, code reuse), the ID token
signature and claims, `/userinfo`, and a confidential client with
`require_pkce = 0`. The grants are chosen so the expected `apps` can be worked
out by hand: a group grant with a role on the app group, a user grant with
another role on one of its apps, an everyone grant without a role, and a grant
to a group the user isn't in. The client isn't linked to an app, like
Cloudflare Access, so it must get `apps` and no `roles`. Because the port is fixed, don't run two
copies at once.

### One-click install (`npm run test:e2e:setup`)

Runs the `wrangler.jsonc` template exactly as the Deploy to Cloudflare button
ships it (no `ISSUER`, no signing key, no users, only `SETUP_TOKEN`) with
`wrangler dev`, from a temp copy without `cloudflare.config.ts`. It checks
that:

- the issuer is derived from the host;
- the signing key is generated once, stored in D1, and stable across requests
  and restarts;
- `/login` sends a fresh install to `/setup`;
- a wrong token gets 401 and creates no user, and a cross-origin setup POST is
  refused;
- the right token leads to passkey enrollment and an admin account;
- `/setup` is gone (GET and POST) once a user exists, and setup is audited;
- Rotate now on the database-held key publishing a new key first and keeping
  the old one, with both rows encrypted and the old one marked to retire;
- after a passkey recheck (minting an API token is a sensitive admin action),
  there is no `execute` MCP tool without a Worker Loader; after a restart
  with one added, the signing key is unchanged and `execute` works and uses
  the derived issuer;
- an initialized database without its issuer pin fails closed (`/healthz` 500) and recovers when the pin is restored.

### Security regressions (`npm run test:security`)

Runs each `tests/security/*.mjs` script in turn and stops at the first
failure. They come from the October 2026 security reviews
(`docs/archive/2026-10-security-review/`, `docs/archive/2026-10-21-review/`).

| Script                     | Instance        | What it proves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `d1-read-forgery.mjs`      | portable        | Read access to D1 alone can't reveal the generated signing key: `signing_keys.current` starts with `enc:v1:` and has no private `"d"` member, and JWKS exposes exactly one key. It prints no key or token.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `first-run-failure.mjs`    | portable        | If a dependency fails after the first-admin insert (simulated by dropping `audit_log`), the setup POST returns 500, no users or enrollment tokens remain, and `/setup` stays open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `identity-and-admin.mjs`   | local           | Members and public accounts can't change their own email, so the address stays free to invite; Make member needs a real email and stores it; a public account is refused at a members-only `/authorize`; `/end-session` won't redirect for a self-registered client or to an opaque (`javascript:`) target but does to an admin client's own origin; sensitive admin POSTs without a recent recheck go to `/login?reauth=1` and write nothing; an admin can't mint their own enrollment link even after a recheck; `/authorize` for `mcp` needs a recheck (`login_required` with `prompt=none`); the recheck window is a setting and changing it is audited; a DCR client asking only `openid` gets no email, groups or name; 60 concurrent sandbox calls still hit the 50-call limit; with recovery off, `/recover` answers 404 and records nothing; email sign-in links are off by default (404) and an unknown link signs nobody in; webhooks over plain http, to an IP literal, or with credentials in the URL are refused, and a restored backup can't bring one in; `/enroll` keeps `no-referrer`. |
| `no-user-verification.mjs` | local, Chromium | An authenticator without user verification can't enroll (options demand `userVerification: "required"`, the page shows an error, nothing is stored). Then a second account enrolls with verification and its authenticator stops verifying; a `navigator.credentials.get` wrapper forces `discouraged` so the browser never refuses first, and the server must: sign-in is refused (401) by default, accepted once `sign_in_uv` is `discouraged` (after the 10-second settings cache), and a passkey recheck is still refused. Made an admin, the same account is refused with `uv_required` until `admins_always_verify` is turned off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `public-accounts.mjs`      | local           | A public account (seeded with a real-looking email) can't redeem a code at an admin client that admits every member, the way Cloudflare Access's does, and gets no token; at a client open to the public it can, and its ID token carries no `email`, `email_verified` or `preferred_username`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `signing-keys.mjs`         | local           | Started with a `SETUP_TOKEN`: a secret-held key can't be rotated from the UI; moving it stores it encrypted (`enc:v1:`); restarted without `SIGNING_KEY_JWK`, the same `kid` signs from D1 and a token from before the move still verifies; rotating publishes the new key first and keeps the old one, new tokens carry the new `kid`, old tokens verify during the overlap, and once `retire_at` passes the old key leaves JWKS and its tokens stop verifying.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `token-boundaries.mjs`     | local           | A code or refresh token presented by the wrong client is rejected without being consumed; a group-restricted client's refresh is denied and its family revoked after the user leaves the group; an `offline_access`-only access token is rejected by `/userinfo` and carries no email; a read-only API token can't write through `execute`; the sandbox has no outbound network.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

"Local" means `startLocal` (`cf dev`, `cloudflare.config.ts`); "portable"
means `startPortable` (`wrangler dev`, `wrangler.jsonc`).

### Staging (`npm run test:e2e:staging`)

Runs `full.mjs` against the deployed `identity-staging` Worker, exercising
real D1, rate limiters, the sandbox loader and the edge. It wipes staging data
first and refuses any other stage. `api.mjs` is local-only and not part of
this run. The maintenance-cron step uses the local-only
`/cdn-cgi/local/scheduled` trigger, so it is skipped on staging. Deploy
staging first (`npm run staging:deploy`); see DEPLOY.md › Staging.

### Smoke (`npm run smoke`)

Read-only checks against a deployed instance, run by the `e2e` runner
(tester-army) with a single node "api" target (`e2e.config.ts`). It covers
discovery and OAuth metadata, admin routes failing closed, cross-origin form
posts, and asset caching.

- `npm run smoke` checks production, using the issuer from
  `cloudflare.config.ts`.
- `npm run smoke -- --stage=staging` checks staging.
- `E2E_BASE_URL=https://… npm run smoke` checks any URL.

The tests read the target from `E2E_BASE_URL` and throw without it, so always
go through `npm run smoke` (`scripts/smoke.mjs`). Runner telemetry is
disabled.

## Environment variables

| Variable       | Effect                                                                                                                                              |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `E2E_STAGE`    | `staging` makes `full.mjs` use the remote staging Worker instead of a local instance.                                                               |
| `E2E_OFFLINE`  | Skips the CIMD step (it fetches `https://claude.ai/oauth/claude-code-client-metadata`) and the assertion that the cron recorded upstream's version. |
| `E2E_KEEP`     | Keeps a local instance's temp project directory after the run, for debugging.                                                                       |
| `E2E_BASE_URL` | The smoke target. Set by `scripts/smoke.mjs`.                                                                                                       |

## Harness (`tests/e2e/instances.mjs`)

Each suite gets its own throwaway instance, so tests never touch your
`.dev.vars` or local database and leave nothing behind.

- **`startLocal`** and **`startPortable`** build a temp project copy:
  `src`, `migrations`, `node_modules` and `scripts` are symlinked; the config
  file, `package.json` and `tsconfig.json` are copied; and `.dev.vars` is
  written from the given vars. `startLocal` uses `cloudflare.config.ts` with
  `cf dev`, a fresh key from `scripts/gen-key.mjs`, and D1 state in the copy's
  `.wrangler/state`. `startPortable` uses `wrangler.jsonc` with
  `wrangler dev`.
- A server counts as up when `/healthz` answers OK, with a 90-second deadline.
- `startLocal` takes extra `vars` (for example `SETUP_TOKEN`) and returns
  `restart(fn)`, which stops the dev server, rewrites `.dev.vars` from
  `fn(initialVars)` and starts it again on the same D1 state.
- **`outbox()`** (local instances) returns the emails the simulated `EMAIL`
  binding was asked to send, parsed from the dev server's log: `from`, `to`,
  `subject`, and the plain-text body read from the file the simulator wrote
  (`outboxFrom`). Suites take links out of that text, so invite, sign-in and
  recovery flows are tested end to end without a mail server. Remote
  (staging) runs skip email steps.
- **`startRemote`** is the staging-only path. It refuses any stage other than
  `staging`, requires `/healthz` to be up (otherwise run
  `npm run staging:deploy`), then deletes every row from every table except
  `d1_migrations`, `instance_settings`, `_cf_*` and `sqlite_*`, with foreign
  keys deferred. Because it deletes data, never point it at production.
- Suites pick random ports in separate ranges (full 8790–8889, setup
  8890–8989, security scripts 9100–10399) so they can run side by side;
  `api.mjs` uses 18877.

## Why the tests do non-obvious things

- `authorizeInBrowser` (`full.mjs`) waits for the browser to settle on the
  redirect target after capturing the callback URL. The test redirect hosts
  don't resolve, so Chromium finishes the redirect as a late `chrome-error://`
  navigation that otherwise interrupts the test's next `page.goto`. In the
  public sign-up step even that wasn't enough: about 1 run in 3 (before and
  after the 2026-10-21 fixes) a further `chrome-error://` navigation arrived
  after the test had moved on and interrupted its next `goto`, so that `goto`
  retries once when, and only when, it was interrupted that way
  (`gotoSettled`).

**Issuer and hosts.**

- `api.mjs` uses its local origin as the issuer because the Worker redirects
  any other host to the issuer (canonical-host rule), and a fake https issuer
  couldn't be served locally.
- `authorizeInBrowser` captures the redirect back to the client by watching
  the browser's outgoing request, because the test client hosts don't exist
  and the request fires before DNS fails. It uses `waitForSelector` rather
  than `page.$` for the consent form, because over a real network the
  previous redirect can commit after `goto` resolves, then waits for `load` so
  the browser has finished failing on the client host before the next step.
- The DCR client registers `http://localhost/callback` and authorizes with
  `http://localhost:53682/callback`, proving the loopback any-port rule.
- MCP code mode re-enters the Worker through the sandbox entrypoint, whose
  `env` is the raw one, so `full.mjs` checks that an invite link created
  inside `execute` still uses this instance's issuer. `setup.mjs` repeats the
  check on an install with no `ISSUER` set.

**Passkey autofill races.**

- With a virtual authenticator, conditional mediation (passkey autofill) may
  complete sign-in on its own before the passkey button is clicked, which is
  the real behavior on a device with one passkey. The tests click the button
  with a short timeout and ignore a failed click; either path is fine.
- The `prompt=login` check runs in a separate tab and closes it afterwards.
  The sign-in page arms autofill, which the virtual authenticator completes
  and redirects away from; closing the tab cancels it so it can't race the
  next step.

**Tokens and codes.**

- A failed client-authentication or PKCE attempt must not burn the
  authorization code. `api.mjs` redeems the same code with the right verifier
  after a PKCE mismatch, and `token-boundaries.mjs` does the same after a
  wrong-client attempt.
- `api.mjs` verifies the ID token signature against the live `/jwks` with
  `jose`: real crypto, no mocks.
- The code-reuse check in `api.mjs` authenticates with `client_secret_post`
  and asserts rejection, so on its own it doesn't prove `client_secret_post`
  succeeds.
- Confidential clients may omit PKCE; the database stores that as an empty
  `code_challenge`. `token-boundaries.mjs` seeds such a code directly, while
  the browser flows always use PKCE.

**Expected server errors.** Both browser suites fail if the server log
contains `ERROR` or `Uncaught`, except for known lines:

- `full.mjs` allows "execute is not available inside execute": the recursion
  check makes the sandbox RPC throw on purpose and workerd logs it
  (`EXPECTED_ERRORS`).
- `setup.mjs` allows "existing installation needs an explicit ISSUER before
  upgrade": it deletes the issuer pin on purpose to prove that an initialized
  portable database without a pin fails closed (`/healthz` 500), then
  restores it (`unexpectedLogErrors`).

**Template coupling.** `setup.mjs` adds the Worker Loader on its second boot
by string-replacing `"triggers": { "crons": ["17 * * * *"] },` in the copied
`wrangler.jsonc`, the template's documented opt-in. If that exact text
changes in the template, the suite throws "couldn't add worker_loaders to the
template".

**Smoke assertions.**

- A 404 on an admin route counts as a broken route. Anonymous requests must
  get a 302 to `/login?next=<path>` (same-origin `next`) so admin content
  never renders. `/admin/` must 301 to `/admin`, and the trailing slash is
  normalized before the auth check.
- Static asset URLs carry `?v=<10-hex content hash>`; assets are `immutable`
  and HTML is `no-store`.
- claude.ai only uses Client ID Metadata Documents when the metadata has both
  `client_id_metadata_document_supported: true` and `none` in
  `token_endpoint_auth_methods_supported`, so both are asserted.
- `/authorize` with an unknown client or unregistered redirect URI must fail
  as a 400 page, never a redirect. The unregistered-redirect check uses a
  client id that doesn't exist, so it hits `invalid_client` first; its only
  point is that nothing ever redirects to `evil.test`.
- A sibling subdomain counts as same-site, so `SameSite=Lax` alone would let
  it post forms here; the same-origin guard must refuse such a POST with 403
  before any handler runs (also checked in `full.mjs › same-origin guard`).

The catalog suite also runs a local relying party through a real invite, passkey enrollment and OIDC code exchange. It exercises support-reference search, duplicate invitations and requests, grant expiry, client secret rollover, and app-scoped OAuth and API tokens through direct and sandboxed tools. Browser failures include the most recent main-page navigation status and an allowlisted route. Invite failures include an allowlisted flash reason.

The full browser flow checks an already-issued MCP access token after disconnect and again after reconnect. The logout receiver returns a temporary failure before accepting a scheduled retry. Catalog workflows exercise duplicate requests, decision notes, UTC expiry, extension approval and denial, and readable assistant scopes.

The catalog suite exercises scoped assistant feedback, sandbox submission, idempotency, per-credential visibility and admin triage. The feedback integration suite starts an IdP and an independent intake Worker on loopback with real D1 databases. Wrangler applies both schemas before startup. Test fixtures use Node SQLite on those temporary databases so fixture reads and writes do not start additional Worker emulators alongside the two under test. It verifies that the admin preview sends nothing, then exercises delivery failure, scheduled retry, receipt privacy, duplicate linking and the member-visible reply. The console tests use the private service binding between Workers and cover one-time launch, origin checks, stale step-up and underlying session revocation. The standalone rehearsal stops the IdP, exercises the console and agent audiences independently and checks feed pagination and write isolation. Run it directly with `node tests/e2e/feedback.mjs` or through `npm run test:e2e`.
