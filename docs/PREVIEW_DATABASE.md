# Separate Supabase database for preview testing

Status: **not set up yet.** Until it is, every Vercel preview uses the
production Supabase project, and anything written on a preview (sign-ups,
reports, activations, feedback, `FOUNDING50` orders) is written to live data.

This guide sets up a separate Supabase project for Vercel **Preview**
deployments: the same structure as production, **no production data**.

## Ground rules

- **Never copy production data.** Copy structure only (tables, indexes,
  constraints, row-level security policies, functions, triggers, grants).
  No rows from any table, no `auth.users`, no storage objects.
- **Never put production credentials in Preview.** The Preview environment
  gets the preview project's URL, anon key and service-role key as separate
  Preview-only entries in Vercel. A production service-role key on a preview
  bypasses row-level security on live data.
- **Do not paste database passwords or keys into terminals that log, into
  documentation, or into chat.** The PowerShell steps below read them with a
  masked prompt into a variable that disappears when the window closes.
- `STRIPE_TEST_ORDERS_SUPABASE_URL` is set **only** in Preview, and only
  after the Preview Supabase variables point to the new project.

## Why the schema has to be copied from production

The repository contains **no migrations or SQL**. The tables, policies and
auth settings exist only in the production project, so the dump from
production (structure only) is the source of truth. Committing that dump as
a migration would make future setups reproducible; because this repository
is public, review it first (see step 2) and decide separately.

## 1. Create the project

Supabase dashboard → New project, e.g. `archeloop-preview`, in the same
region as production. Note its project URL, anon key and service-role key
(Project Settings → API) and the database connection string (Project
Settings → Database). The free plan is sufficient for testing.

## 2. Copy the structure (no data)

Needs the Supabase CLI (`npx supabase …` downloads it on first use) and
`psql` (or paste the file into the preview project's SQL editor).

```powershell
# Production connection string: Project Settings -> Database -> URI (production project)
$prod = Read-Host -MaskInput "Production database URI"
npx supabase db dump --db-url $prod --schema public -f preview-schema.sql
Remove-Variable prod
```

`supabase db dump` dumps **structure only** by default (data needs the
explicit `--data-only` flag - do not use it). It runs `pg_dump` in Docker,
so Docker Desktop must be running. Without Docker, a local `pg_dump` at
least as new as the server's Postgres version does the same:
`pg_dump $prod --schema-only --schema=public -f preview-schema.sql`.
Before applying, open
`preview-schema.sql` and check:

- it contains `CREATE TABLE`, `ALTER TABLE … ENABLE ROW LEVEL SECURITY`,
  `CREATE POLICY`, functions, triggers and grants;
- it contains **no `INSERT` / `COPY` statements** and no customer email
  addresses or other personal data (e.g. inside a policy or function);
- keep the file outside the repository (or delete it after use) unless you
  decide to commit it as a migration.

```powershell
# Preview connection string: Project Settings -> Database -> URI (NEW preview project)
$preview = Read-Host -MaskInput "PREVIEW database URI"
psql $preview -f preview-schema.sql
Remove-Variable preview
```

Double-check the second prompt is the **preview** project before running it.

## 3. Check the tables the code uses

All present in the dump; listed here so the result can be verified. Columns
are the ones the code reads or writes (production may have more, e.g. `id`,
`created_at`).

| Table | Columns used by the code | Notes |
| --- | --- | --- |
| `archeloop_orders` | `user_id`, `product`, `email`, `access_code`, `amount_due`, `status`, `stripe_session_id`, `stripe_customer_id`, `stripe_subscription_id`, `paid_at` | Access is granted by rows with `status` in `paid`, `private_access`, `founding_access` |
| `archeloop_reports` | `id`, `user_id`, `report_data`, `created_at` | |
| `archeloop_activations` | `id`, `user_id`, `activation_data`, `created_at` | |
| `archeloop_integrated_visions` | `user_id`, `email`, `journey_slug`, `vision_text`, `updated_at` | Needs a unique constraint on (`user_id`, `journey_slug`) - the code upserts on it |
| `archeloop_events` | `event_name`, `event_value` | |
| `archeloop_feedback` | `report_id`, `primary_loop`, `accuracy_score`, `most_accurate`, `least_accurate`, `recommend`, `testimonial_permission`, `email` | |
| `archeloop_waitlist` | (counted on the admin page) | |

In the preview project's SQL editor:

```sql
select table_name from information_schema.tables
where table_schema = 'public' order by 1;

select tablename, rowsecurity from pg_tables
where schemaname = 'public' order by 1;

select tablename, policyname, roles, cmd from pg_policies
where schemaname = 'public' order by 1, 2;
```

Run the last two in **production** too and compare: row-level security
flags and policies must match exactly.

## 4. Row-level security

Every table access in the code goes through the **server** with the
service-role key (`lib/supabaseServer.ts`), which bypasses row-level
security. The browser uses the anon key for **authentication only** - it
never queries tables. So:

- row-level security must be **enabled** on every `archeloop_*` table, as in
  production, so the public anon key cannot read or write them;
- copy production's policies exactly (the dump does); do not add permissive
  policies to make testing easier.

## 5. Authentication settings

Copy these from production (Authentication section of the dashboard):

- **Providers:** email / password enabled; the same "Confirm email" setting
  as production.
- **URL configuration:** Site URL = the stable branch preview URL; Redirect
  URLs include `https://<stable-branch-preview-url>/auth/confirm` (sign-up
  and password reset send users to `/auth/confirm`), and
  `http://localhost:3000/auth/confirm` if testing locally.
- **Email templates:** `app/auth/confirm/route.ts` verifies a `token_hash`
  and `type` from the link, which means production's "Confirm signup" and
  "Reset password" templates have been customised. Copy them **verbatim**
  from production; the default templates will not work with this route.
- **Email sending:** the preview project's built-in email service is
  rate-limited (a few emails per hour), which is enough for testing. Do not
  reuse production's custom SMTP credentials without deciding to.
- Sessions, password rules, rate limits: match production.

## 6. Seed data

**None is required.** Products and prices are defined in code, and no table
needs reference rows. Create test data through the preview itself:

- **Users:** sign up on the preview with addresses you control (e.g.
  `you+preview1@yourdomain`), never real customers' addresses.
- **Admin:** set the Preview `ADMIN_EMAILS` to one of those test addresses.
- **Entitlements:** either complete a Stripe **test-mode** checkout (needs
  the test webhook, step 8), or insert an order manually in the preview
  project's SQL editor:

  ```sql
  insert into archeloop_orders (user_id, product, email, amount_due, status)
  values ('<preview test user id>', 'integration', '<test address>', 0, 'paid');
  ```

## 7. Vercel Preview environment variables

Add as **Preview-only** entries (Settings → Environment Variables,
environment "Preview", ideally scoped to the branch). If a variable is
currently shared as "Production, Preview", split it - do not edit the
Production value.

| Variable | Preview value |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | preview project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | preview project anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | preview project service-role key |
| `STRIPE_SECRET_KEY` | Stripe **test-mode** secret key |
| `NEXT_PUBLIC_SITE_URL` | the stable branch preview URL |
| `ADMIN_EMAILS` | test address(es) |
| `STRIPE_TEST_ORDERS_SUPABASE_URL` | exactly the same value as the Preview `NEXT_PUBLIC_SUPABASE_URL` (enables test-mode orders from the webhook) |
| `STRIPE_WEBHOOK_SECRET` | the test endpoint's signing secret (step 8), only if testing the webhook |

`NEXT_PUBLIC_*` values are built into the deployment: redeploy the preview
after changing them.

## 8. Stripe test webhook (optional)

Purchase **verification** (for analytics) does not need a webhook. Order
creation does. Vercel Authentication blocks Stripe from reaching a
protected preview, and should stay enabled, so the simplest option is
**local**:

- run the app locally with the preview project's variables in an untracked
  `.env.local` (never committed), and forward test events with the Stripe
  CLI: `stripe listen --forward-to localhost:3000/api/stripe-webhook`, using
  the signing secret it prints as `STRIPE_WEBHOOK_SECRET` locally;
- `STRIPE_TEST_ORDERS_SUPABASE_URL` must equal the preview project URL there
  too, and `NEXT_PUBLIC_SITE_URL` must be `http://localhost:3000`.

A test webhook endpoint pointing at the protected preview would need Vercel's
automation bypass secret in the endpoint URL, which stores that secret in
Stripe; avoid unless decided otherwise.

## 9. Verify the isolation

1. On the preview, sign up with a test address; confirm the user appears in
   the **preview** project's Authentication → Users and **not** in production.
2. Complete a test-mode checkout (card `4242 4242 4242 4242`); with the
   webhook configured, an order appears in the preview project only.
3. Without `STRIPE_TEST_ORDERS_SUPABASE_URL`, the same webhook event is
   logged as `Stripe webhook ignored: test_mode_not_enabled` and writes
   nothing.
4. This release contains no Google measurement code. (When the separate
   tracking release is added, its purchase verification refuses
   `livemode: false` sessions and measurement is blocked on non-production
   hosts, so Stripe test events cannot create Google Ads conversions.)

## What this does not cover

- Promotional codes (`FOUNDING50`, `FOUNDINGFREE`) are retired; the
  hotfix (`3c5a2c6`) refuses every code before any order or Stripe session
  is created.
- The code cannot detect that a database is a copy of production; the
  separation depends on the Preview variables being set as above.

## 10. Review the schema export before storing it

The `pg_dump --schema-only` file can contain more than table definitions.
Before running, storing or (never without review) committing it:

- search it for `postgres://`, `password`, `secret`, `key`,
  `service_role`, `supabase.co`, `http` - function bodies, defaults or
  webhook triggers may embed production endpoints or credentials;
- remove or replace any database webhook / `pg_net` / `http` calls that
  point at production URLs;
- check there are no `COPY` / `INSERT` data statements (there must be none
  with `--schema-only`);
- keep it outside the repository and OneDrive; delete it once the preview
  is built.

Then compare objects in both projects (run in each SQL editor):

```sql
select extname, extversion from pg_extension order by 1;
select table_name from information_schema.tables where table_schema = 'public' order by 1;
select tablename, rowsecurity from pg_tables where schemaname = 'public' order by 1;
select tablename, policyname, cmd, roles from pg_policies where schemaname in ('public', 'storage') order by 1, 2;
select routine_name from information_schema.routines where routine_schema = 'public' order by 1;
select grantee, table_name, privilege_type from information_schema.role_table_grants
 where table_schema = 'public' and grantee in ('anon', 'authenticated') order by 2, 1, 3;
select id, public from storage.buckets;
```

## 11. Draft migrations (after explicit approval only)

`supabase/migrations_draft/` (not picked up by any tooling):

1. `20261223_01_order_uniqueness_and_payment_reviews.sql` - **prerequisite
   for releasing payment integrity**: read-only audit (Part A) first, then
   the unique index (alone), then the quarantine tables and functions.
2. `20261223_02_payment_ledger_shadow.sql` - only for `PAYMENTS_LEDGER=shadow`.

Run on the preview project only after it is confirmed isolated and the
owner approves; production needs a separate approval, before the release.

## 12. Environment variable matrix

No values here - only names, scope and purpose. **Never** put a live key, a
production service-role key or any production database value in Preview or
Local.

| Variable | Used by | Production | Preview | Local development | Status |
| --- | --- | --- | --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | auth, all data access | production project | preview project | preview project | existing |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | browser auth | production | preview | preview | existing |
| `SUPABASE_SERVICE_ROLE_KEY` | server data access (bypasses RLS) | production | preview | preview | existing |
| `STRIPE_SECRET_KEY` | checkout, webhook | live key | **test** key | **test** key | existing |
| `STRIPE_WEBHOOK_SECRET` | webhook signature | live endpoint secret | unset (no endpoint; Vercel Authentication) | the `whsec_` printed by `stripe listen` | existing |
| `NEXT_PUBLIC_SITE_URL` | Stripe success / cancel URLs | `https://www.archeloop.com` | branch alias URL | `http://localhost:3000` | existing |
| `ADMIN_EMAILS` | admin page | owner address | test address | test address | existing |
| `STRIPE_TEST_ORDERS_SUPABASE_URL` | webhook test-mode gate | **never set** | = preview `NEXT_PUBLIC_SUPABASE_URL` | = preview `NEXT_PUBLIC_SUPABASE_URL` | this release |
| `PAYMENTS_LEDGER` | ledger mode | unset (legacy) | unset; `shadow` only after migration 02 | same as Preview | this release |
| `VERCEL_ENV` | webhook gate | set by Vercel | set by Vercel | unset | system |
| `NEXT_PUBLIC_GOOGLE_TRACKING` | consent banner / Google tags | unset until approved | `on` | unset | tracking release (not in this branch) |
| `STRIPE_CATALOG_MODE` | Stripe Prices vs inline | unset (inline) | `prices` when testing the catalogue | same | proposed |
| `RESEND_API_KEY` | transactional email | production key | separate test key | test key | proposed |
| `EMAIL_FROM_ORDERS`, `EMAIL_FROM_ACCOUNT`, `EMAIL_REPLY_TO` | email senders | `orders@` / `account@mail.archeloop.com`, `info@archeloop.com` | same domain, test recipients only | same | proposed |
| `INVITE_TOKEN_SECRET` | HMAC for invitations | own secret | own secret | own secret | proposed (later) |
| `ADMIN_USER_IDS` | admin authorisation by user ID | owner user ID | test user ID | test user ID | proposed |

## 13. Local webhook testing with the Stripe CLI (test mode only)

Do not start until the preview project is confirmed isolated.

1. **Install** from the official releases only
   (github.com/stripe/stripe-cli/releases); verify the zip's SHA-256
   against `stripe-windows-checksums.txt` from the same release.
2. **Log in to test mode only**: `stripe login` opens the browser; approve
   access for the ArcheLoop account. The CLI's own keys are restricted test
   keys; never pass `--live` or a live key (`--api-key sk_live_...`).
   Check with `stripe config --list` that only test keys are present.
3. **Local env file**: create `.env.local` (already ignored by git - check
   `git check-ignore .env.local`) with the **Local** column above. Never
   copy production values into it.
4. **Forward events**:
   `stripe listen --forward-to localhost:3000/api/stripe-webhook`
   (add `--events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,customer.subscription.updated,customer.subscription.deleted,invoice.paid,invoice.payment_failed,charge.refunded,charge.dispute.created,charge.dispute.closed`).
   It prints a test signing secret once: put it into `.env.local` as
   `STRIPE_WEBHOOK_SECRET` yourself; do not paste it into chat, logs or
   files that are committed.
5. **Run** `npm run build && npm start` with that `.env.local`, sign in as
   a preview test user, buy with test card `4242 4242 4242 4242`, and
   trigger edge cases with `stripe trigger` / test clocks.
6. **Why it cannot reach production**: the test key cannot read or charge
   live objects; the webhook gate writes test-mode events only when
   `STRIPE_TEST_ORDERS_SUPABASE_URL` equals the configured database URL and
   the host is not production; the database URL is the preview project's;
   and this branch sends nothing to Google.
7. **Afterwards**: stop `stripe listen`; delete `.env.local` if no longer
   needed; `stripe logout` when testing is finished.
