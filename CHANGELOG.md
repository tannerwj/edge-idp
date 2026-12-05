# Changelog

What changed in each version, for people running their own copy. How to
update: [DEPLOY.md › Staying up to date](DEPLOY.md#staying-up-to-date).

## 2.7.1 — Unreleased

- The People directory shows up to 50 people per page. In larger lists, use Search to find a person by name, email or group across all pages of the selected filter.
- Audit log filters wrap on narrow screens so all categories fit without horizontal page scrolling.
- Sharing an invite now tells the operator when the browser cannot share or copy the link.

## 2.7.0 — 2026-11-23

- Feedback now names the local recipient and shows a confirmation and reply history. Admins can open Local feedback inbox under Manage, preview an edited summary and forward it to the project.
- The private maintainer console has its own sign-in and a read-only feed for agents. Configure separate Cloudflare Access audiences on the receiver as described in DEPLOY.md. The legacy private sign-in bookmark continues to work during the transition.

## 2.6.2 — 2026-11-23

- Open Feedback from the main navigation to submit a report or follow its replies. Maintainers review shared reports, reply and group duplicates on the feedback app.
- Apply IdP migration 0029. Maintainer operators should deploy the IdP first, then bind the feedback Worker to its private `MaintainerAuthority` entrypoint as described in DEPLOY.md.

## 2.6.1 — 2026-11-23

- New upstream feedback previews show the project receiver at `edge-idp-feedback.tannerwj.dev`. Existing 2.6.0 installations can keep using their original receiver. Before upgrading an installation with outstanding shares, pin its original `FEEDBACK_INBOX_URL` to continue polling those receipts.

## 2.6.0 — 2026-11-23

- Members and assistants can file local feedback, track replies and safely retry submissions. Operators can triage reports from MCP activity. Active reports stay in the inbox until addressed.
- Operators can review and share individual summaries with a configured private maintainer service. Maintainer replies and linked issues appear beside the original report. The optional service groups duplicate reports across installations.

Apply migrations 0027 and 0028 before updating the IdP Worker. Local feedback uses existing bindings. The optional maintainer Worker has its own database and migration.

## 2.5.0 — 2026-11-21

- Follow access decisions in My requests, read the reviewer's note, open an approved app and request an extension. Admins see pending requests on Overview and can optionally email decisions.
- View downstream sign-out receipts on Account and admin session pages. Temporary failures retry through the existing hourly cron. Receipts are retained for 30 days.
- Connected apps and admin token management show the allowed actions and app names, including in disconnect or revoke confirmations. Changing a connection’s approved permissions also retires its previous MCP credentials.
- Disconnect immediately revokes existing MCP OAuth access tokens, refresh tokens and outstanding authorization codes. Reconnecting issues fresh credentials.

Apply migrations 0024–0026 before deploying. Assistants with a previously recorded disconnect may need to refresh an access token once.

## 2.4.0 — 2026-11-21

- Test an app connection from Onboarding, invite a member to that app, and see enrollment and first client sign-in. Sign-in failures display a searchable support reference.
- Preview who gains or loses launcher access, app roles and sign-in eligibility before applying grant or membership changes.
- Prevent simultaneous passkey autofill and button sign-ins from replacing the browser session twice.
- Rotate confidential client secrets with a 24-hour overlap. See the first authentication with the replacement and retire the previous secret early. Immediate rotation remains available.
- Mark individual apps requestable. Members can request access and admins can approve permanently or through a chosen UTC date.
- Limit an OAuth assistant or API token to inspecting connections or inviting existing members for selected apps. The same restrictions apply inside MCP code mode.

**Upgrade:** Apply migrations 0021–0023 before deploying. The new features use the existing Worker and D1 bindings. Each first-party authorization request also records a callback check in the retention-limited audit log.

## 2.3.0 — 2026-11-21

**Upgrade:** Apply migration 0020 before deploying to record passkey checks.
Callers of `apps_connect` should redeem a pickup only when `status` is
`created`. A retry returns the installed configuration with a null pickup.
Use the explicit client secret rotation action when replacing a credential.

- Preview and connect an app in Admin → Connect or through MCP. Creation,
  linking, initial grants and secret pickup commit together. Reconnecting
  preserves the installed credential and redirects.
- Inspect any person's access to any app, including hidden tiles and denied
  sign-ins, in People → App access or with `access_explain`.
- Cloudflare imports show policy conditions and require an explicit launcher
  audience. Review the people covered before adding the tile.
- The app catalog loads the selected editor on demand.
- Preview backup changes and receive per-table restore counts and reasons.
- Test a named spare passkey from Account & security. The account page records
  the check and explains the instance's recovery options.

- Fixed launcher search for people with seven or more apps. The home screen
  also reads only a passkey count and sync indicator for its security card.
- The app access editor now labels the all-members grant explicitly. Public
  accounts remain outside that grant. The app form and MCP tool descriptions
  now explain which grants control linked clients and how roles appear in tokens.
- Updated Hono to 4.13.19.

## 2.2.0 — 2026-10-22

### Upgrade notes

- **Apply migrations 0014–0019 before deploying** (`npm run db:migrate`, or
  automatically under Workers Builds). All are additive; the previous version
  keeps running on the new schema.
- **Email is admin-only** unless you turn on self-service changes in
  Settings › Email. Members can no longer change their own address from
  Account & security.
- **Sensitive admin actions ask for a passkey recheck** (5 minutes by
  default; Settings › Sign-in & security can lengthen or turn it off). This
  includes connecting an AI tool with admin MCP access.
- **MCP `users_make_member` now requires `email`.**
- **Old `/enroll/<token>` links are gone.** Every link is `/enroll#<token>`;
  `scripts/seed-admin.mjs` prints the new form.
- **Admin settings moved** into tabs under `/admin/settings/…`. Old anchors
  (`#cloudflare`, `#about`) now live at `/admin/settings/cloudflare` and
  `/admin/settings/about`.

### Added

- **Settings, one tab per area**, with status badges: general, sign-in &
  security, email, notifications, client onboarding, identity & keys,
  backup, Cloudflare, about.
- **Optional email** through Cloudflare Email Service: emailed invites and
  new enrollment links, a pending-invites list with resend and revoke, bulk
  invite, self-service email change with a confirmation link, and a test
  message.
- **Lost passkeys**: off, a "Lost your passkey?" request an admin approves,
  or an emailed one-hour link straight away (never for admins).
- **Alerts** for chosen events by email to admins and to webhooks (Discord,
  Slack, ntfy, or signed JSON), and **security notices** to the person
  affected.
- **Email sign-in links** for members (off by default, never admins), with a
  confirmation page, a notice on every use, and `amr: ["otp"]` in tokens.
- **Per-app sign-in policy**: require a passkey sign-in or a recent sign-in.
- **Sign-in verification settings**: relax Face ID / Touch ID / PIN for
  sign-in, while admins always verify (optional).
- **Sign-out that reaches apps**: OIDC back-channel logout, and optional
  Cloudflare Access session revocation, when someone is disabled, deleted,
  reset or signed out everywhere; "Sign out everywhere" on Account &
  security.
- **Signing-key rotation** from the UI or on a schedule for database-held
  keys, and moving a secret-held key into the database.
- **Backup and restore** of people, passkeys' public keys, groups, apps,
  grants, clients, webhooks and settings.
- MCP: `invites_list`, `invites_revoke`, `recovery_requests_list`,
  `recovery_requests_resolve`, `clients_sign_in_policy`; `send_email` on
  `users_create` and `users_enrollment_link`.

### Security

Fixes from the October 2026 review (`docs/archive/2026-10-21-review/`):
members could assert any unused email as verified; public accounts could
claim real addresses; step-up didn't cover admin actions; `/end-session` was
an open redirect; the sandbox call cap could be exceeded with concurrent
calls; and smaller hardening (ID-token scopes for third-party clients,
setup-token strength, a cap on unused dynamic registrations).

### Changed

- Faster: one user-access load per token request, sessions and users in one
  query, no table scans for the audit page or the hourly audit trim, new
  indexes, a minified bundle on the one-click path.
- CI pins actions by commit, runs `npm audit` and checks migrations are
  additive.

## 2.1.0 and earlier

See the git history.
