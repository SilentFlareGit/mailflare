# This installation

Upstream is [hieunc229/mailflare](https://github.com/hieunc229/mailflare). This fork adds a few things on
top and follows upstream automatically.

## Branches

| Branch     | What it holds                                   | Deployed |
|------------|-------------------------------------------------|----------|
| `main`     | An exact mirror of upstream `main`              | no       |
| `personal` | Upstream plus the changes below (default branch) | yes, by Cloudflare Workers Builds on every push |

## Automatic updates

`.github/workflows/upstream-sync.yml` runs every day at 10:00 Los Angeles time (and from the Actions tab with
**Run workflow**). It mirrors upstream onto `main`, merges it into `personal`, and pushes `personal` only if the
merged tree builds and adds no lint error, type error or failing test that upstream does not already have
(`scripts/upstream-sync-check.sh`; upstream is not always green itself). A merge conflict or a failing check
pushes nothing; the run fails and GitHub emails the repository owner.

Setup, once:

- Repository secret `MAILFLARE_UPDATE_TOKEN`: a fine-grained token for this repository with **Contents** and
  **Workflows** read/write.
- `personal` is the default branch (scheduled workflows run from the default branch only).
- Disable upstream's **Dashboard Update** workflow (`deploy-update.yml`) in the Actions tab, and leave the
  Worker's `GITHUB_UPDATE_TOKEN` unset: that workflow replaces the whole tree with upstream and would drop the
  changes below.
- The Workers Builds deploy command applies pending D1 migrations before deploying:
  `npx wrangler d1 migrations apply DB --remote && npx wrangler deploy`.

Optional repository variables: `UPDATE_SOURCE_REPOSITORY`, `UPSTREAM_BRANCH`, `MIRROR_BRANCH`, `DEPLOY_BRANCH`.

## Changes on top of upstream

### Postmark sending

A `postmark` choice per domain on the Domains page (`src/lib/email/postmark-api.ts`).

- Worker secret `POSTMARK_SERVER_TOKEN` (required); variable `POSTMARK_MESSAGE_STREAM` (default `outbound`).
- Sender domains are verified in Postmark itself; this server cannot check them, so the Domains page shows no
  verification state for Postmark.
- The stored Message-ID is `<MessageID@mtasv.net>`, the one Postmark puts on delivered mail, so replies thread.
- Postmark refuses messages over 10 MB, so files that would take the encoded message past that go as download
  cards (`POSTMARK_MESSAGE_LIMIT_BYTES` in `src/lib/email/attachment-limits.ts`).

### Mailboxes created on first mail

Mail to an address on an opted-in domain that no mailbox, alias or catch-all claims creates that mailbox and
is delivered to it (`src/lib/mailboxes/auto-create.ts`). Worker variables:

- `AUTO_CREATE_MAILBOX_DOMAINS`: comma-separated hostnames.
- `AUTO_CREATE_MAILBOX_OWNER`: login email of the account that owns new mailboxes.
- `AUTO_CREATE_MAILBOX_DAILY_LIMIT`: new mailboxes per domain per 24 hours (default 20; `0` turns it off).
  Past it, mail to new addresses bounces; existing mailboxes keep receiving.

Block rules still run first, `name+tag@` goes to `name@`, disabled mailboxes stay disabled, and each creation
is in the audit log (`mailbox.auto_create`).

### Sign-in through Cloudflare Access

The login page offers **Sign in with Cloudflare or a backup email code**, which goes to
`/api/auth/access`, and passkeys (see "Cloudflare Access and passkeys only" below for what was removed). A Cloudflare Access application guards only that path. Its login screen offers the
identity providers the application allows: here a Cloudflare account (members of this account) and a one-time
code emailed to the backup address. After Access lets the browser through, the route checks Access's signed
token itself (RS256 against the team's published keys, issuer, audience and lifetime;
`src/lib/auth/cloudflare-access.ts`), maps the identity to a Mailflare account and starts an ordinary session.
The rest of the site is not behind Access, so passkeys keep working when Access does not.

Worker variables, all required to show the button:

- `CF_ACCESS_TEAM_DOMAIN`: the Zero Trust team domain, `https://<team>.cloudflareaccess.com`.
- `CF_ACCESS_AUD`: the Application Audience (AUD) tag of the Access application.
- `CF_ACCESS_LOGIN_USERS`: comma-separated `access-identity=mailflare-login-email` pairs. An identity that is not
  listed cannot sign in even when Access lets it through.

An Access sign-in counts as a full sign-in: it does not ask for the account's second factor.

### Cloudflare Access and passkeys only

`PASSWORD_SIGN_IN` in `src/lib/fork/sign-in.ts` is `false`. `guardPasswordSignIn`, called first in the Worker's
`fetch` (`worker.ts`), then:

- sends `/` (the landing page) to `/login`, which sends a signed-in browser on to the inbox;
- sends `/register`, `/forgot-password` and `/reset-password` to `/login`;
- answers 403 (`password_sign_in_disabled`) on `/api/auth/login`, `/api/auth/register`, `/api/auth/device`
  (email and password sign-in for the mobile apps) and `/api/auth/password-reset/*`.

The login page shows only the Access button and **Sign in with a passkey**, and Settings > Security hides the
Password section. Upstream's routes and the tests that drive them are untouched; set the constant to `true` to
bring everything back.

Adding a passkey asks the signed-in user to confirm it is them first (a step-up). An account without a password
could only do that with a passkey it already has, so a phone without one could never add its own. The step-up
dialog for a new passkey therefore also offers **Confirm with Cloudflare or a backup email code**, a full page
load of `/api/auth/access?step_up=passkey.add`. Behind Access, the route checks the token as for a sign-in,
requires the browser's current session to belong to the same account, mints an ordinary `passkey.add` step-up
grant bound to that session (10 minutes, single use) and returns to `/settings/security#passkey-grant=<grant>`,
where the passkey dialog opens and creates the passkey with it. The grant travels in the fragment, which is never
sent to a server, and is useless without the session cookie. If the device already holds a passkey for the
account (for example one synced through Google Password Manager), the dialog says so instead of failing
silently.

### Custom domain only

`wrangler.jsonc` sets `workers_dev` and `preview_urls` to `false`, so the Worker answers only at
`mail.silentflare.com` (a Workers Custom Domain, attached in Cloudflare, with `APP_URL` set to it). Passkeys are
bound to that hostname. To bring the workers.dev address back, remove those two lines and deploy.

### No pricing buttons

`SHOW_PRICING` in `src/lib/fork/pricing.ts` is `false`, which hides every link to the licence and pricing page:
the **Upgrade** button in the top bar, **Licenses** in the admin menu and on the admin overview, and the
licence buttons on the Branding page and the Accounts "Pro or Team required" notice. `/licenses` still opens if
typed in. Set it to `true` to bring them back.

### No AI assistant

`SHOW_ASSISTANT` in `src/lib/fork/assistant.ts` is `false`, which hides the AI email assistant: the top-bar button
and panel never appear (`/api/agent/availability` answers false), **Agent** is hidden in the admin menu and on
the admin overview, and **MCP credentials** (servers the assistant connects to) in Settings. The server side is
off through upstream's own switch, `agent_enabled = false` on the `app_settings` row `default` in D1 (what the hidden
Agent page's toggle writes), which stops chat, automatic reply drafts and assistant jobs. It is not forced in code
because upstream's tests drive the assistant and the upstream sync must keep them passing; a backup restored from
before the switch was turned off turns it back on. `wrangler.jsonc` has no
`ai` binding, so the Worker cannot call Workers AI. Drafts the assistant already wrote can still be reviewed and
sent. The `/mcp` server for external MCP clients is not the assistant and stays on. To bring the assistant back,
set `SHOW_ASSISTANT` to `true`, turn the switch on in Admin > Agent, and restore `"ai": { "binding": "AI", "remote": true }` in `wrangler.jsonc`.

### Migration from mailroom

`scripts/migrate-from-mailroom.mjs` copies mail from the earlier mailroom Worker (its D1 database and R2
bucket) into mailflare. See the script's header for usage.
