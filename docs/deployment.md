# Deployment runbook

Everything needed to run add-blog as a fleet of blogs: one shared Worker script, and one
`[env.NAME]` block in `wrangler.toml` per site. That file is the current list of sites.

Sections 1 to 4 are both a record of how the existing sites were set up and the runbook
for the next one.

## Adding a site, in order

This order needs only one deploy, and the admin address is never live without a login.

1. Check that the domain is an active zone in this Cloudflare account, with no A, AAAA or
   CNAME record on the two hostnames the site will use (§2).
2. Create its D1 database and R2 bucket (§1).
3. Create the Access application for its admin hostname (§4). It doesn't need the Worker
   to exist.
4. Copy a recent site's whole `[env.NAME]` block and change its values (§3), and add the
   name to the `site` matrix in `deploy.yml`.
5. Check it with `npx wrangler deploy --env <site> --dry-run` and `npm test`, then open a
   pull request. **Merging deploys every site, and makes the new one public at once.**
6. Add the owner's `authors` row (§1). Until it exists, every admin and MCP request is
   refused, even after a successful login.
7. Run the checks in §6, add the rate-limiting rule (§1), and set the site's title and
   description, since search engines can already find it.

---

## What deploys today

`.github/workflows/deploy.yml` runs on every push to `main`. It runs the tests first
(`test.yml`); if they fail, nothing is migrated or deployed on any site. It then runs
once per entry in its `site` matrix. For each site it first runs `wrangler d1 migrations apply DB --env <site>
--remote` — applying any `migrations/NNNN_*.sql` that site's D1 hasn't had yet — then
`wrangler deploy --env <site>`. If a migration fails, that site's deploy is skipped and
its previous Worker version keeps serving. It skips cleanly if `CLOUDFLARE_API_TOKEN`
and `CLOUDFLARE_ACCOUNT_ID` are not set as repository secrets.

Sites answer only on their custom domains: `workers_dev` is `false` in `wrangler.toml`
for every site, and so is `preview_urls`, except for `blogtest`.

**Previews (`blogtest` only).** `.github/workflows/preview.yml` gives each pull request
its own preview, `pr-<number>`, comments the link on the PR, updates it on every push and
deletes it when the PR closes. PRs from forks and Dependabot get none, because they can't
read the secrets. It migrates the preview database, then runs
`wrangler preview --env blogtest`. All previews share one database and bucket
(`blogtest-blog-preview`, `blogtest-blog-media-preview`), separate from `blogtest`'s own,
so a branch's migration affects every other preview, and stays after the PR closes. See
[architecture.md](architecture.md)'s "Preview mode" for how one hostname serves both surfaces.

**`blogtest` is private, live site included.** Its Access application
"blogtest-blog - Cloudflare Workers" is set to all traffic, so `blogtest.gcameron.com`
and every preview need a login. Edit that application rather than recreating it: its AUD
is the previews' `ACCESS_AUD`. `blogtest-admin.gcameron.com` keeps its own application,
which takes precedence there and which the live `ACCESS_AUD` and the MCP connector rely
on. Anything a signed-out visitor sees can only be checked on the other sites.

`main = "src/index.js"` is set as of Phase 2, so every push deploys the hostname
router — see [architecture.md](architecture.md) for what the router does. A *new* site
needs its D1 database, R2 bucket (§1) and Access application (§4) before its first
deploy; those stay owner-driven, per-site steps, for the reasons in the note below.

> [!NOTE]
> Whoever is applying `wrangler.toml`/`.assetsignore`/`.github/workflows/` changes,
> the CF-touching part — actually running `wrangler`, adding a zone, setting a
> secret — stays a deliberate, owner-run step, per site. The config in this repo can
> be authored by anyone; what it does to the real Cloudflare account still needs a
> human decision each time.

---

## 1. Create the resources (per site)

Each site gets its own database and bucket — never shared, per the single-tenant
decision in [implementation-plan.md](implementation-plan.md):

```bash
# D1
npx wrangler d1 create <site>-blog --location weur
# → note the database_id, goes in [[env.<site>.d1_databases]]

# R2
npx wrangler r2 bucket create <site>-blog-media --location weur
```

**Choose the location now: neither can be moved later.** `weur` is Western Europe. Without
`--location`, Cloudflare picks somewhere near whoever ran the command, which for an agent
or a CI job is often North America. A bucket's location hint only counts the first time
its name is used, so deleting it and creating it again under the same name doesn't move it.

**A bucket in the EU *jurisdiction* needs an extra line.** That is a different choice from
a location: it guarantees that the data stays in the EU (`--jurisdiction eu`, or "Specify
jurisdiction" in the dashboard). Its binding must say `jurisdiction = "eu"` (see
`[[env.bigquestions.r2_buckets]]`), or the deploy can't find the bucket. Any other command
has to name it too: without `--jurisdiction eu`, `wrangler r2 bucket info` reports that the
bucket doesn't exist.

**The schema is applied by the deploy, not by hand** (#20). A new site's D1 only has to
*exist* (and its `database_id` be in `wrangler.toml`) before its first deploy: the
workflow's `wrangler d1 migrations apply` step finds an empty database and applies
every file in `migrations/` in order, recording each in the database's own
`d1_migrations` table. Every later deploy applies only what's new. Don't apply a
migration with `wrangler d1 execute --file=` any more — wrangler wouldn't know it had
run, and would try to apply it again (and fail) on the next deploy. To see where a site
stands: `npx wrangler d1 migrations list DB --env <site> --remote`.

**Only numbered migrations go in `migrations/`.** Every `.sql` file there is applied to
every production database on the next deploy — demo content lives in
`scripts/seed.sql` for that reason.

**Writing a new migration.** Name it `NNNN_what_it_does.sql`, next number up. It will run
on every site *before* that deploy's code goes live, while the previous Worker version
is still serving — so it must be safe under the old code as well as the new:
additive changes (new tables, new nullable/defaulted columns, new `settings` rows) are.
For anything that drops, renames or rebuilds, split it: ship the code that stops using
the old shape first, and the migration that removes it in a later release. The notes
below are the history of 0003–0009 and still apply to what each one does.

**0003 is a rebuild, not a plain `ALTER TABLE ADD COLUMN` like 0002** — SQLite can't
widen a `CHECK` constraint in place, so it creates a new `audit_log`, copies every
existing row into it, drops the old table, and renames. No data is lost (every column
is copied as-is before the drop), but it's a different risk shape than an additive
column add — worth running it on its own, confirming the row count matches after
(`SELECT COUNT(*) FROM audit_log`), rather than batching it with unrelated changes.

**0004 (Phase 6, MCP) is additive only** — a new `mcp_sessions` table plus one new
`settings` row (`style_guide`, empty by default). Nothing existing is touched, so
there's no row-count check to make afterwards the way 0003 needed one.

**0007 (menu/About-page admin option, #4/#6/#8) is additive only** — two new
`settings` rows (`nav_config`, `about_content`), seeded so the admin Settings page
shows real defaults on first load. `resolveNavConfig` merges under its own defaults
if this row is ever missing, so it's a nicety, not a hard dependency — but a
brand-new site still needs it applied to get real values instead of the fallback.

**0008 (collections — custom content types) is additive only** — two new columns on
`posts` (`post_type`, `type_fields`), a new index, and one new `settings` row
(`collections`, seeded to `'[]'`, meaning the feature is off until an owner adds one).
**`post_type` deliberately has no `CHECK` constraint** — unlike 0003, which rebuilt
`audit_log` from scratch specifically because SQLite cannot widen a `CHECK` in place,
0008 never wants to widen one: the set of valid `post_type` values is meant to grow
per-site, whenever an owner adds a new collection through the Settings UI, not
per-migration. A `CHECK (post_type IN (...))` would need a full table rebuild (same
shape as 0003) for every new collection any site ever adds — the opposite of what an
owner-configurable feature should cost. `post_type` is validated in application code
instead (`src/validate.js`'s `validatePostType`, checked against that site's own
`collections` registry), the same place `slug`, `visibility` and every other
"constrained but not `CHECK`-constrained" column in this schema is already validated.
See [architecture.md](architecture.md) §3 and
[vibecode-migration.md](vibecode-migration.md) for the full design rationale.

**0009 (view counts, #18) is additive only** — a new `post_views` table (one row per
post per UTC day, a count, nothing about visitors) and its index. Unlike the other
migrations, the Worker tolerates running before it: `POST /api/pagecounter` swallows the
missing-table error (a lost count, still a `204`), and `GET /api/admin/stats` reports
`views: null` instead of failing. Counting only happens while the site's
`analytics_enabled` setting is on — `scripts/seed.sql` seeds it `true`, so a site
seeded from that file starts counting as soon as both are in place; untick "Count page
views" in Settings to stop. Before or alongside it, add the rate-limiting rule below.

**Rate-limit `/api/pagecounter` (per site, Cloudflare dashboard).** It's the one route that
writes to D1 with no identity, so a scripted flood could use up the account's D1 write
allowance — on the Workers Free plan that's shared by every site here, and running out
stops admin saves, scheduled publishing and imports everywhere until the daily reset.
In each site's zone: **Security → WAF → Rate limiting rules → Create rule** — match
`http.request.uri.path eq "/api/pagecounter"`, count by IP, e.g. 30 requests per 10
seconds, action **Block**. (Adding `http.request.method eq "POST"` is optional.) A normal reader sends one
request per page. The free plan includes one such rule per zone.

**0011 (reader feedback, #73) is additive only** — a new `feedback_recent` table holding
a fingerprint of each message for 24 hours.

**Reader feedback needs a Queue, on every site.** Every `[env.NAME]` block binds
`FEEDBACK_QUEUE` to the Queue `add-blog-feedback` (previews: `add-blog-feedback-preview`),
even where feedback is off, so deleting the Queue would break every site's deploy.
`wrangler deploy` can look the Queue up first, so give `CLOUDFLARE_API_TOKEN` the account
permission **Queues: Read**. Each site also binds `FEEDBACK_LIMIT`, a rate limiter, instead of using
a second dashboard rule: the free plan has only one per zone, taken by the rule above.
A new site copies both blocks, with its own unused `namespace_id`: sites that share one
share a counter.

Ordering between a migration and the code that needs it is now handled by the deploy
workflow (migrations first, per site). Before #20 it was a manual step, and forgetting
it — #19's code shipping ahead of 0008 — broke three live sites: a live Worker querying
a table or column that doesn't exist yet is a 500, not a graceful fallback.

Once the site's first deploy has applied the schema, seed the first owner so there is an
identity that can log in. The email must match exactly the identity Access will present,
and the name is the byline readers see on posts:

```sql
INSERT INTO authors (id, email, name, role, created_at)
VALUES (lower(hex(randomblob(16))), 'you@gcameron.com', 'Your Name', 'owner',
        strftime('%Y-%m-%dT%H:%M:%SZ','now'));
```

## 2. DNS

Nothing to do by hand here. `routes` entries with `custom_domain = true` (§3) make
Cloudflare create the DNS record and issue the certificate automatically — Custom
Domains don't support wildcards or paths, so the pattern is a bare hostname
(`blog.gcameron.com`, not `blog.gcameron.com/*`; a `/*` pattern is rejected at deploy
time, not silently accepted).

Three prerequisites this doesn't remove, all before the first deploy:

- **The domain must already be an active zone in the Cloudflare account** (nameservers
  pointed at Cloudflare). A `routes` entry for a hostname with no zone behind it fails the
  deploy outright.
- **Neither hostname may already have an A, AAAA or CNAME record.** A newly registered or
  transferred domain can come with parking records, and these block the Custom Domain.
- **`CLOUDFLARE_API_TOKEN` must cover the zone**: "All zones", or a list that includes it.

## 3. `wrangler.toml` — one shared Worker, one `[env.NAME]` block per site

This repo deploys the same `src/index.js` to multiple independent sites — see the
comment at the top of `wrangler.toml`. Top-level keys (`main`, `compatibility_date`,
`[assets]`) are shared by every site; everything site-specific lives in that site's
`[env.NAME]` block, deployed with `wrangler deploy --env NAME`
(`.github/workflows/deploy.yml` does this once per entry in its `site` matrix, on
every push).

```toml
main = "src/index.js"                 # Phase 2 — shared by every site
compatibility_date = "2026-07-01"
compatibility_flags = ["global_fetch_strictly_public"]  # Phase 7 — see below

[assets]
directory = "."
binding = "ASSETS"                    # Phase 2 — required: see the run_worker_first note below
run_worker_first = true               # Phase 2 — required: see below

# --- one block like this per site --------------------------------------

[env.mysite]
name = "mysite-blog"                    # the Worker's name; created on first deploy
routes = [                              # bare hostnames only, see §2
  { pattern = "mysite.com",            custom_domain = true },  # or blog.mysite.com
  { pattern = "blog-admin.mysite.com", custom_domain = true },
]

[[env.mysite.d1_databases]]             # this site's own database
binding = "DB"
database_name = "mysite-blog"
database_id = "<id from §1>"

[[env.mysite.r2_buckets]]               # this site's own bucket
binding = "MEDIA"
bucket_name = "mysite-blog-media"
# jurisdiction = "eu"                   # only for a bucket in the EU jurisdiction, see §1

[[env.mysite.queues.producers]]         # reader feedback (#73) — shared by every site
binding = "FEEDBACK_QUEUE"
queue = "add-blog-feedback"

[[env.mysite.ratelimits]]               # reader feedback
name = "FEEDBACK_LIMIT"
namespace_id = "<next unused number>"   # unique per site: grep namespace_id wrangler.toml
simple = { limit = 3, period = 60 }

[env.mysite.assets]                     # repeated on every site, see below
directory = "."
binding = "ASSETS"
run_worker_first = true
not_found_handling = "404-page"

[env.mysite.vars]
PUBLIC_HOST = "mysite.com"              # must match routes exactly
ADMIN_HOST  = "blog-admin.mysite.com"
ACCESS_TEAM_DOMAIN = "..."              # from §4 (not secrets, see §5)
ACCESS_AUD         = "..."

[env.mysite.triggers]                   # publishes scheduled posts (src/cron.js)
crons = ["*/5 * * * *"]                 # leave this table out to turn that off
```

If a real block in `wrangler.toml` has something this example lacks, the real block is
right. Keep `[env.mysite.triggers]` after the vars: a TOML table header applies to every
key that follows it, so a var placed below it silently stops being a var.

**`[assets] binding = "ASSETS"` and `run_worker_first = true` are not optional.**
Without `run_worker_first`, Cloudflare serves a matching static file *before* the
Worker ever runs — which means the admin-path 404 guard in `src/index.js` would never
execute for a request to `/admin/index.html`, because that file exists in the bundle.
This is the one setting that makes the whole Phase 2 security model actually take
effect rather than being dead code; it was found by running the router locally against
real static assets, not by reading the config format.

**`compatibility_flags = ["global_fetch_strictly_public"]` is also not optional**, for a
similar "silently wrong, not broken" reason. Without it, a Worker's own `fetch()` call
to a hostname that shares a Cloudflare zone with *any* Worker on the account — not
necessarily this one — gets rerouted internally to whatever Worker owns that hostname,
instead of reaching the real public internet (Cloudflare error 1042's cause; see
[Custom Domains: Worker to Worker communication](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#worker-to-worker-communication)).
Found 2026-08-05 running the WordPress importer (Phase 7, `src/admin-import.js`)
against `gcameron.com`: its media-fetch step got HTML back instead of the WordPress
media it asked for, with no error — the response was a normal `200`, just from the
wrong place. `blog.gcameron.com` and `blog-admin.gcameron.com` are on the
`gcameron.com` zone; fetching anything else on that zone (like the apex domain's own
content) from inside this Worker needs this flag to behave like an ordinary outbound
HTTP request would from anywhere else.

**This flag alone did not fix the importer.** The identical failure reproduced against
`laax.ski` — not even in this Cloudflare account — which ruled out every Cloudflare
routing theory. Confirmed root cause (see
[implementation-plan.md](implementation-plan.md)'s Phase 7 section): SiteGround's own
AI Anti-Bot Protection, challenging the importer's fetches as bruteforce/DoS-shaped
traffic. Nothing in `wrangler.toml` fixes that — it's a hosting-level setting on each
site's own SiteGround account.

**Adding a new site** never needs a code change — that's the point of keeping the domain
out of `src/`. The steps are at the top of this page.

Two smaller items that also live in `wrangler.toml`, shared across all sites:

- `[assets] not_found_handling = "404-page"`, so `404.html` is actually served on an
  unmatched path, instead of a bare Workers 404. Set on the top-level `[assets]` block
  and repeated on every `[env.NAME.assets]` block, same reasoning as `run_worker_first`
  above — nothing here is inherited across environments. Phase 2 makes this moot for
  paths the Worker handles, but it still matters for unmatched static paths.
- `docs/`, `.claude/` and `.gitignore` are in `.assetsignore` (since #20), so the
  repository's own Markdown and tooling config are not served by the blog.

`src`, `migrations` and `scripts` are already in `.assetsignore` as of Phase 2, so
Worker source and SQL files are never uploaded into the public asset bundle.

## 4. Cloudflare Zero Trust Access

**Do this before a site's first deploy.** The Worker only checks logins once
`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set, so a site deployed without them has an admin
address with no login. Each site has its own application, in the same Zero Trust team.

Protect the admin hostname:

1. **Zero Trust → Access → Applications → Add an application → Self-hosted.**
2. Application domain: `blog-admin.mysite.com`. Leave the path empty so the policy
   covers `/mcp` and the API as well as the UI.
3. Session duration: 24 hours is a reasonable default for an editing tool.
4. **Policy — Allow.** Start with `Emails` listing the editors, or
   `Emails ending in @mysite.com`. Keep it explicit; avoid a bare "everyone in the
   organisation" policy on a surface that can publish to the open internet.
5. Identity providers: whichever the team already uses. One-time PIN over email is a
   workable start for a small site.
6. **Enable Managed OAuth** on the application. This is what lets MCP clients complete
   an OAuth flow against Access without add-blog implementing an OAuth provider.
7. **Allow-list each MCP client's redirect URI**, under this application's Managed
   OAuth settings → **Allowed redirect URIs**. An unlisted redirect URI is refused at
   registration, before a login screen ever appears — a Cloudflare-side rejection, not
   anything `/mcp` returns. This step is required before **any** client that registers
   with a fixed HTTPS callback can connect; skipping it is the single most common cause
   of a new MCP connection failing on the first try. Concretely, for claude.ai (web/iOS/
   desktop app, added via Settings → Connectors → Add custom connector), add:
   ```
   https://claude.ai/api/mcp/auth_callback
   ```
   Claude Code and Claude Desktop don't need an entry here — their OAuth flow redirects
   to a local loopback address, which Managed OAuth handles through a separate "allow
   localhost/loopback clients" setting rather than a fixed URI to allow-list. See
   [mcp.md](mcp.md)'s Client configuration section for exactly which URI any other
   client needs.
8. Copy the **Application Audience (AUD) tag** into `ACCESS_AUD`, and the team's domain into
   `ACCESS_TEAM_DOMAIN`.

Verify before trusting it:

- An incognito request to `https://blog-admin.mysite.com/` must show the Access login
  page, not the admin UI.
- After logging in, the request reaching the Worker must carry
  `Cf-Access-Jwt-Assertion`.
- `https://blog.mysite.com/admin/` must return `404`.
- A JWT minted for a *different* Access application in the same team must be rejected —
  this is what the `aud` check exists for, and it is the one that gets skipped.

## 5. Secrets

The Worker needs none today. If one is ever added, secrets are per environment, same as
everything else in §3: put `--env <site>` on `npx wrangler secret put <NAME>`, or it lands
on the nameless top-level Worker, not any real site.

`ACCESS_AUD` and `ACCESS_TEAM_DOMAIN` are plain `[vars]`, not secrets: they are
public identifiers, and treating them as secrets encourages the mistake of thinking
possession of them proves anything. Security comes from JWT signature verification.

## 6. Post-deploy checks

Everything below is built. In these tables `blog.<site>` stands for the public hostname,
which on most sites is the bare domain. For a new site, the Phase 2 to 4 tables are the ones
to run; the later ones record what has been tried by hand on `gcameron`.

**Phase 2 (routing and headers — checkable today):**

| Check | Expected |
| --- | --- |
| `GET https://blog.<site>/` | 200, post list (empty on a new site, titled "The add-blog Journal") |
| `GET https://blog.<site>/admin/` | 404 |
| `GET https://blog.<site>/admin/mcp` | 404 |
| `GET https://blog.<site>/api/admin/posts` | 404 |
| `GET https://blog.<site>/mcp` | 404 |
| `GET https://blog-admin.<site>/admin/` | The Access login page, when signed out. A 200 means the site was deployed without Access (§4): fix that first |
| `GET https://blog.<site>/health` | 200 JSON |
| Any response on either host | `Strict-Transport-Security`, `Content-Security-Policy`, `X-Content-Type-Options`, `X-Request-Id` present |
| Admin-host responses specifically | `Cache-Control: private, no-store`, `X-Frame-Options: DENY` |
| Blocked-path responses (e.g. `/admin/` on the public host) | `Cache-Control: no-store` |

If a fresh (cache-busted) request to a blocked path is anything other than `404`, or
those headers are missing, `npm run` the local checks below before assuming it's an
account-side issue — this exact bug (deploy "succeeded" but the guard was silently
inert) is what took most of a debugging session to track down, and the root cause
turned out to be the CI deploy tool installing an unrelated wrangler version, not
`wrangler.toml` itself. See the comment above the `Install dependencies` step in
`deploy.yml`.

**Phase 3 (public read path — checkable once D1/R2 are bound):**

| Check | Expected |
| --- | --- |
| `GET https://blog.<site>/feed.xml` | Valid RSS, published posts only |
| A `draft`/`scheduled`/`archived` post | Absent from the public API, the feed, the sitemap and its own permalink — `404`, no signal it exists |
| `GET https://blog.<site>/posts/<slug>` (published) | 200, real `<title>`/meta/OG tags, article body inlined |

**Phase 4 (identity — checkable once a site has its Access application):**

| Check | Expected |
| --- | --- |
| `GET https://blog-admin.<site>/` (logged out, incognito) | Access login page, not the admin UI |
| Log in as a provisioned email, then `GET /api/admin/me` | 200, real `name`/`role`/`permissions` for that identity |
| Log in as an email with no `authors` row | 403 `forbidden` from the Worker (Access itself still let the login through — provisioning is a separate, explicit step; see docs/deployment.md §1) |
| A request with no `Cf-Access-Jwt-Assertion` at all reaching the Worker | 401 `unauthenticated` (belt-and-suspenders — Access should already have blocked it at the edge) |
| Visiting a *different* Access application in the same team, then blog-admin | Silent re-authorization with a freshly-minted, blog-admin-scoped token — not a bypass; see [architecture.md](architecture.md) §6 on why this is expected |

**Phase 5, posts slice (live for `gcameron`, verified 2026-07-28):**

| Check | Expected | Confirmed |
| --- | --- | --- |
| Create a post through the editor, save | Draft appears in `GET /api/admin/posts`, not on the public site | ✅ |
| Publish it | Live at `/posts/<slug>` and in `/api/posts` within the cache window; cache purge means usually immediately | ✅ |
| Edit the title/body of a published post | Public copy reflects the change within the cache window; button reads "Save changes", not "Save draft" | ✅ |
| Unpublish, then delete | Gone from the public site at each step; a hard delete (owner only) removes the row entirely | ✅ |
| Two tabs editing the same post, second one saves | No conflict prompt yet — the second save silently wins; `ETag`/`If-Match` exist server-side (test-verified) but the editor doesn't send `If-Match` yet | not yet exercised in prod |
| Delete/Restore buttons, Posts table and editor (added 2026-08-09, #3/#5) | Delete archives from a button (the API already did this; there was previously no UI trigger anywhere); an archived row/post shows "Restore to draft" and, owner-only, "Delete permanently" | not yet exercised in prod |

**Phase 5b, settings and dashboard (live for `gcameron`, verified 2026-07-28):**

| Check | Expected | Confirmed |
| --- | --- | --- |
| Change a setting (e.g. site title), save | Persists; reload shows the new value | ✅ |
| A non-owner tries to save settings | 403, form shows an error toast | ✅ |
| Dashboard tiles (published/draft/scheduled/media/words) | Real counts, not demo numbers | ✅ |
| Dashboard activity feed | Real entries with a post title per line, newest first | ✅ |
| `/admin/audit/` page (added 2026-08-10, #12) | Source/Actor/Action filters narrow the list; "Load more" appends the next page; a row with a linked entity (e.g. a post) opens it | not yet exercised in prod |
| Menu options and About page (added 2026-08-09, #4/#6/#8) | Header/footer nav items (Posts/Archive/Tags/About/RSS) toggle on/off per Settings; custom links appear where configured; About page content saved in Settings renders on `/about/` | not yet exercised in prod |

**Phase 5c, media upload (live for `gcameron`, confirmed working):**

| Check | Expected | Confirmed |
| --- | --- | --- |
| Upload one or more JPEG/PNG/WebP/AVIF/GIF or PDF files, up to 25 MB each | Appears in the library with detected dimensions (all but AVIF); alt text is empty until set via "Edit alt" — no alt is collected at upload time | ✅ |
| Try to upload an SVG | Rejected — SVG isn't on the allow-list at all (see architecture.md §4 on why) | not yet exercised in prod |
| Upload the exact same file twice | Second one returns the first one's record, not a new duplicate | not yet exercised in prod |
| Delete a file used as a post's cover | `409`, refused, with the referencing post(s) named | not yet exercised in prod |
| Delete an unused file | Removed from both R2 and the library listing | not yet exercised in prod |
| "Copy URL" on a real (non-demo) item | Copies `/media/<key>` — this used to be broken (missing `/media/`) before this pass fixed the `key`/`url` shape | not yet exercised in prod |
| Delete a file set as the brand icon (added 2026-08-10, #15) | `409`, refused, naming `site_icon_key` | not yet exercised in prod |
| Set a brand icon in Settings, save | Favicon and header mark change on the public site and in this admin, on both, within the cache window | not yet exercised in prod |

**Phase 5d, tags (deployed for `gcameron` since 2026-07-28 — not yet hands-on
verified):**

| Check | Expected | Confirmed |
| --- | --- | --- |
| Rename a tag on `/admin/tags/` | Persists for real; every post carrying it shows the new name, not just this browser's demo store | not yet exercised in prod |
| Merge two tags | Posts on the losing tag now carry the surviving one; the losing tag is gone from `/admin/tags/` and `/tags/` | not yet exercised in prod |
| Delete an unused tag | Removed from the list | not yet exercised in prod |
| Add a tag to a post from the editor | Appears on `/admin/tags/` and the post's public tag list | not yet exercised in prod |

**Editor media integration (deployed for `gcameron` since 2026-07-28 — not yet
hands-on verified):**

| Check | Expected | Confirmed |
| --- | --- | --- |
| Set a post's cover image from the media library, in the editor | Cover appears on the post list, the editor, and the public permalink | not yet exercised in prod |
| "Insert image from library" into the body | Markdown image reference inserted at the cursor; renders in the live preview and on the published post | not yet exercised in prod |

**Phase 5e, authors (deployed for `gcameron` 2026-07-29 — migration applied, Worker
live — not yet hands-on verified):**

| Check | Expected | Confirmed |
| --- | --- | --- |
| Add an author via `/admin/authors/` | Row created; UI explains the Cloudflare Access policy step and that no invite email is sent | not yet exercised in prod |
| Change a role via the dropdown | Persists; a non-owner identity signed in as that author sees the corresponding permission set | not yet exercised in prod |
| Disable an author, then have them try to sign in | Access still lets them through; the Worker `403`s — same response as no `authors` row at all | not yet exercised in prod |
| Try to disable/delete your own signed-in account | `409`, blocked outright, regardless of how many other owners exist | not yet exercised in prod |
| Try to disable/delete the only remaining owner | `409`, blocked | not yet exercised in prod |
| Delete an author with posts | `200`; their posts now show the deleting owner as author on `/admin/posts/` | not yet exercised in prod |

**Phase 5f, cron (migration applied, `wrangler.toml` `[triggers]` deployed, verified
live for `gcameron`, 2026-07-29):**

| Check | Expected | Confirmed |
| --- | --- | --- |
| Schedule a post a few minutes out, then wait past that time with nobody visiting the admin UI | Auto-publishes; shows up at `/posts/<slug>` and in the feed within one cron tick (up to 5 min) | ✅ |
| `audit_log` row for that publish | `actor = 'system'`, `via = 'cron'` | ✅ — visible in the dashboard activity feed |
| Save a post's body more than 20 times | `GET .../revisions` never returns more than 20 rows, newest kept | test-verified; not yet exercised in prod |

**Phase 5g, editor save-conflict handling (deployed for `gcameron`, partially verified
2026-07-29/30):**

| Check | Expected | Confirmed |
| --- | --- | --- |
| Load the same post in two sessions, edit and explicit-Save the stale one after the other saved first | The stale save's `409` forks into a new draft with the stale session's content, instead of overwriting or discarding it; toast explains what happened | ✅ — produced a second draft post as expected |
| Same setup, but let the stale session autosave (idle 2.5s) instead of clicking Save | Save-state pill switches to the conflict message; no duplicate draft is created; autosave stops retrying until Save is clicked | not yet exercised in prod |

**Phase 6, MCP server (deployed and verified live for `gcameron`, 2026-07-31):**

| Check | Expected | Confirmed |
| --- | --- | --- |
| `POST https://blog-admin.gcameron.com/mcp` (no token) | `401` from Access itself, with a `WWW-Authenticate` header naming `resource_metadata` | ✅ |
| `GET` the `resource_metadata` URL (Cloudflare's own `/.well-known/cloudflare-access-protected-resource/mcp`, not the generic RFC 9728 path) | `200` JSON naming `authorization_servers` | ✅ |
| Connect from claude.ai (web) and the Claude iOS app | Managed OAuth flow completes after allow-listing claude.ai's redirect URI (see §4); tool catalog loads | ✅ |
| Connect from Claude Code (`claude mcp add`) | Completes without the redirect-URI allow-list step above | not yet exercised — claude.ai's connection is the one verified so far |

**Not built yet (expect 404, not real behaviour):**

| Check | Expected, once built |
| --- | --- |
| `POST /api/admin/export` / `/import` | No route exists yet — moved to Phase 7 (owner decision, 2026-07-29) |

## 7. Rollback

`wrangler deploy` keeps prior versions, per site. To roll back one site's Worker:

```bash
npx wrangler deployments list --env gcameron
npx wrangler rollback <version-id> --env gcameron
```

D1 migrations are not rolled back by that (and there are no down-migrations —
restoring a database means D1 Time Travel, `npx wrangler d1 time-travel restore`).
Write migrations additively — add columns
and tables, avoid destructive changes in the same release as the code that depends on
them — so an old Worker version keeps running against a newer schema. Before any migration
that drops or rewrites data, take a copy with
`npx wrangler d1 export <site>-blog --remote --output backup.sql`, and keep it out of the repo.
