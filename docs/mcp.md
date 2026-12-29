# MCP server

`https://blog-admin.mysite.com/mcp` exposes the blog to Model Context Protocol clients,
so an AI assistant can draft, edit, search and publish posts through the same rules a
human editor is bound by.

> Status: implemented and verified live for `gcameron` (2026-07-31) — connected from
> claude.ai (web) and the Claude iOS app. Phase 6 of the
> [implementation plan](implementation-plan.md).

---

## Transport

**Streamable HTTP** (MCP spec revision 2025-03-26 and later). A single endpoint:
`POST /mcp` for JSON-RPC messages, with responses streamed back as SSE when a tool
call is long-running. The deprecated HTTP+SSE dual-endpoint transport is not
supported — new clients do not need it, and supporting both doubles the auth surface.

The Worker is stateless between requests. Any session state a client establishes
during `initialize` lives in the session id it echoes back, and is reconstructed per
request from D1 rather than held in Worker memory, which is not durable across
isolates.

---

## Server identity

Deployments are single-tenant — one Worker per site, no `site_id` anywhere (see
[architecture.md](architecture.md)) — so an operator who runs more than one of these
blogs connects more than one instance of this same server to their client, each on its
own hostname. Nothing distinguishes them by name alone: every instance ships identical
generic tools (`list_posts`, `get_post`, …), and a client that surfaces tools from all
connected servers in one combined list gives a model no way to tell "list posts on the
ski blog" from "list posts on the recipe blog" without first spending a call to find
out which is which.

Since the Worker reconstructs everything per request anyway, this costs nothing to fix
at the source: `initialize`'s `serverInfo.name` and every tool's `description` string
interpolate the site's actual title, pulled from settings — `"add-blog — Graham's Ski
Blog"` rather than a static `"add-blog"`, `"List posts on Graham's Ski Blog"` rather
than a static `"Browse posts with filters."` The disambiguating information lands in
the same place a model already looks when choosing a tool, instead of requiring a
`get_site_settings` round trip per server before it can act with confidence.

This narrows, but does not solve, the ambiguity: a client still has to decide whether
an unqualified request like "list my recent posts" means one connected blog, all of
them, or a clarifying question back to the user. That routing decision belongs to the
client, not this server — the most this server can do is make the answer available
immediately rather than gated behind an extra call.

---

## Authentication — Cloudflare Access Managed OAuth

The `/mcp` endpoint sits behind the same Access application as the rest of
`blog-admin.mysite.com`, with Managed OAuth enabled on that application. This is why
the MCP endpoint lives on the admin hostname rather than a hostname of its own: it
inherits an already-configured identity boundary instead of introducing a second one.

The flow:

1. The MCP client requests `/mcp` unauthenticated and gets `401` with a
   `WWW-Authenticate: Bearer realm="OAuth", error="invalid_token", …,
   resource_metadata="…"` header — from Access itself, at the edge, before the
   request ever reaches this Worker (same as every other admin-only path).
2. It fetches the URL in `resource_metadata`, which points at the Access
   authorization server for the team. That URL is
   `/.well-known/cloudflare-access-protected-resource/mcp` — Cloudflare Access's own
   metadata path, confirmed against a live deploy 2026-07-30, not the generic RFC 9728
   `/.well-known/oauth-protected-resource` this section originally assumed. Either
   way, a client follows whatever `resource_metadata` says rather than hardcoding a
   path, so this detail is Access's to change without breaking anything here.
3. Access handles discovery, dynamic client registration, the authorization code
   exchange with PKCE, and token issuance. add-blog implements none of that — this is
   what "Managed" buys, and the reason not to hand-roll an OAuth provider in a Worker.
4. The client retries with `Authorization: Bearer <token>`.
5. The Worker validates the token exactly as it validates a browser Access JWT:
   signature against the team JWKS, `aud` equal to the application AUD tag, `exp`/`iat`
   in range. It then resolves the identity email to an `authors` row.

An identity that passes Access but has no `authors` row is rejected. **Tools are
filtered by role**: an `author` sees the drafting tools but not `publish_post` or
`delete_post`, so a client's tool list reflects what that operator can actually do
rather than advertising calls that will fail — and the same permission is re-checked
at call time, not just trusted from whatever list a client happened to fetch earlier.
Every tool call writes an `audit_log` entry with `via = 'mcp'`.

**Write tools are rate-limited per identity**: at most 30 calls to any one write tool
per 5 minutes, counted from `audit_log` itself rather than a separate store — the
Worker has no other place holding per-identity state between requests, and every call
already writes the row this counts. A caller past the limit gets `rate_limited` back
as an ordinary tool error, the same shape as any other failure in this section.

Access policies remain the outer boundary. If the site owner restricts the Access
application to one email domain, MCP clients outside that domain never reach the
Worker at all.

---

## Tools

Read tools are available to every role. Write tools are marked with the minimum role
required.

### Reading

**`list_posts`** — Browse posts with filters.
`status` (`draft`|`scheduled`|`published`|`archived`|`all`, default `all`), `tag`,
`author`, `type` (post_type — default `"post"`, `"all"` for every type, see
`list_collections`), `limit` (default 20, max 100), `offset`, `sort`
(`newest`|`oldest`|`updated`). Returns metadata only — no bodies — so a listing does
not flood the model's context.

**`get_post`** — Full post by `slug` or `id`. `include_html` (default `false`) and
`include_revisions` (default `false`). Returns Markdown by default, which is what a
model should be editing.

**`search_posts`** — Full-text search. `query` (required), `status`, `type` (default
`"post"`, `"all"` for every type), `limit`. Returns matches with a highlighted
snippet and a relevance score.

**`list_tags`** — All tags with post counts.

**`list_media`** — Media library. `query`, `type`, `limit`. Returns keys, public URLs,
dimensions and alt text — enough for a model to reference an existing image in a post
instead of asking for a new upload.

**`get_site_settings`** — Blog title, description, URL, timezone, posts per page.
Useful context before drafting.

**`list_collections`** — The site's collection registry (custom content types, e.g.
`"project"` — migrations/0008_collections.sql, [architecture.md](architecture.md) §3),
field specs included. Read-only, every role. Exists so a client can discover valid
`post_type` values and each one's `type_fields` keys before calling `create_post`,
rather than guessing or failing a call first to find out.

**`get_view_stats`** — Page views (#18), the same numbers as the `/admin/stats/` page
and from the same queries (`src/views.js`). `range` (`7d`|`30d`|`90d`|`12m`|`ytd`|`all`|
`custom`, default `30d`; `custom` takes `from`/`to` as `YYYY-MM-DD`). Without `slug`/`id`
it lists pages ranked by views — every published post and collection item, zero views
included, plus anything unpublished still read in the range — with `type` (default
`"all"`), `sort` (`views`|`published`|`title`), `order`, `limit` (default 20, max 100)
and `offset`; each page carries `views` and `previous_views` (the same-length span just
before, `null` for `all`), alongside `totals` for the whole filtered list. With `slug` or
`id` it returns that page's `totals` (`views`, `previous_views`, `all_time`,
`first_day`) and a `series` of views per day, Monday-start week or month depending on the
range's length. Every answer carries `counting` (whether `analytics_enabled` is on) and a
`note` that counts are per UTC day and miss readers without JavaScript or with a
beacon-blocking extension — so a model reports them as a floor, not a census. Returns
`unavailable` on a site that hasn't applied `migrations/0009_post_views.sql`.

### Writing

**`create_post`** *(author)* — `title` (required), `body_md`, `subtitle`, `excerpt`,
`slug`, `tags[]`, `cover_key`, `status`, `post_type`, `type_fields`. **`status` is
forced to `draft`** regardless of what is passed; publishing is always a separate,
explicit call. `post_type` defaults to `"post"`; set to a configured collection's type
(see `list_collections`) to create a collection item instead, with `type_fields`
validated against that collection's declared fields. Returns the created post with its
id and slug.

`body_md` supports a small, extensible embed-shortcode syntax — a bare
`{{provider: <url>}}` on its own line resolves to a sandboxed iframe at render time
(currently `apple-music`, rewriting a `music.apple.com`/`open.music.apple.com` share
link to its `embed.music.apple.com` form; see `EMBED_PROVIDERS` in
`assets/js/markdown.js`). An album link with `?i=<trackId>` (or a `/song/` link)
embeds a single track in Apple's compact 175px player; albums and playlists get the
full 450px one. The player's theme is set automatically to match the site (the front
end sets `?theme=light|dark`, overriding any `theme=` already in the URL), so clients
shouldn't add it. It's a pure string transform — no external API call, no
credentials — which is what keeps it safe to resolve at render time; nothing else
about raw HTML in `body_md` changes; it is still always escaped. The `create_post`/
`update_post` tool descriptions and this server's `initialize` `instructions` all list
the current provider set, generated from that same table, so adding a provider never
requires updating hand-written prose in more than one place.

`{{setlist: <url>}}` takes a setlist.fm setlist page link
(`https://www.setlist.fm/setlist/<artist>/<year>/<venue>-<id>.html`) and renders
setlist.fm's own setlist image, linked back to the page — the same thing setlist.fm's
"embed" option produces, minus its edit/more-setlists links. The image is hotlinked from
`www.setlist.fm` (allowed in the CSP's `img-src`), not copied, so later corrections to
the setlist show up in the post.

The `gpx` shortcode is the one exception to "resolved at render time": it draws a GPX
track from the media library on a map —

```
{{gpx: /media/2026/09/0123456789abcdef-ride.gpx | publisher=swisstopo | style=winter | trim=300}}
```

Every option is optional. `publisher` is `auto` (the default: swisstopo when ≥ 90% of
the track is inside Switzerland, otherwise OpenTopoMap), `swisstopo` or `opentopomap`.
`style` is `colour`/`winter`/`grey`/`aerial` for swisstopo or `standard` for
OpenTopoMap, and quietly falls back to the publisher's first style if it doesn't match
the publisher. `trim` (metres, 0–2000, default 200) hides that much of each end of the
track, so it doesn't show where a ride starts or finishes, such as someone's home. An
unknown option or publisher, a bad `download` or an out-of-range `trim` leaves the line as plain text, like
any other malformed shortcode. The publishers and styles live in
`assets/js/track-publishers.js`.

`renderMarkdown` only emits a placeholder for it. At save time (and in the editor's
server-side preview) `src/track.js` reads the GPX from R2, trims it, simplifies it to
≤ 1,500 points and stores it inline in `body_html` as an encoded polyline. The raw GPX
path never reaches published HTML, and `/media/` refuses to serve GPX files at all, so
the untrimmed original can't be downloaded. `assets/js/track-map.js` draws the stored
track with Leaflet, loaded from jsdelivr only on pages that have a map. Changing a
post's trim or a GPX file's contents takes effect on the post's next save.

`download` is `no` (the default) or `yes`, which adds a "Download GPX" link under the
map. The link is `?gpx=<n>` on the post's own URL, where `n` is the map's position among
the post's maps. The Worker builds the file from the original on each request: the
map's own `trim`, but not its simplification, and only the track's name (the post's
title if it has none), coordinates and elevation. No timestamps, heart rate, other
extensions, waypoints or author details are copied. It's named after the post's slug.
Nothing is stored and the response is `no-store`, so the download stops working as soon
as the post is unpublished or the option is removed. Drafts have no download, and the
link in the editor's preview does nothing.

**`update_post`** *(author for own posts, editor for any)* — `id` or `slug` required,
plus any subset of the mutable fields, including `type_fields`. Changing `body_md`
without sending `excerpt` keeps a hand-written excerpt and regenerates a generated one;
an empty `excerpt` always generates one. Supports
`expected_updated_at` for optimistic concurrency: if the post changed since the model
last read it, the call fails with a conflict rather than overwriting a human's edit.
**Cannot change `post_type`** — a post's type is fixed at creation (same reasoning as
the REST API's `PATCH`, see [api.md](api.md)); delete and recreate instead.

**`publish_post`** *(editor)* — `id` or `slug`, optional `scheduled_for` to schedule
instead of publishing immediately. Returns the live URL.

**`unpublish_post`** *(editor)* — Returns a post to `draft`.

**`delete_post`** *(editor)* — Soft delete to `archived`. Hard deletion is not exposed
over MCP at all; it stays a deliberate human action in the admin UI.

**`upload_media`** *(author)* — `filename`, `alt` (both required), and exactly one of
`content` (plain text, GPX only) or `content_base64` (standard base64, for images and
PDFs). For a file the client has locally or has just generated. There is no
`Content-Type` header to go on, so the type is worked out from the bytes; a GPX file
also needs a `.gpx` filename. Capped at 2 MB, because inline content passes through the
model: anything larger goes through `upload_media_from_url` or the admin media library.
Returns the same item as `upload_media_from_url`, so a GPX file's `url` can go straight
into `{{gpx: …}}`. For both tools, uploading bytes that are already in the library
returns the existing item, with its original filename and alt text.

Both upload tools return `has_location`, `true` if the photo's metadata says where it was
taken. The file is stored unchanged, so the model is asked to tell the user.

**`upload_media_from_url`** *(author)* — `url`, `alt` (required — an upload with no alt
text is rejected), optional `filename`. The Worker fetches, validates content type and
size, stores in R2, and returns the key and public URL. It accepts images, PDFs and GPX
tracks. A GPX file is recognised by a `.gpx` filename plus GPX content, since servers
label it inconsistently; pass `filename` if the URL doesn't end in `.gpx`. Only `https` URLs, with
redirects capped and private address ranges blocked, so this cannot be used to probe
internal endpoints.

**`update_site_settings`** *(owner)* — Partial update of the settings object. Most keys
are plain strings/numbers/booleans with no further schema, but `collections` — the
site's custom-content-type registry (`migrations/0008_collections.sql`,
[architecture.md](architecture.md) §3) — gets a real nested JSON Schema in the tool
definition (type/label/base_path/layout/fields, each field's key/type/display, the
enum values, the required keys), so a client can construct a new collection correctly
from `tools/list` alone rather than reading this repo's source or guessing against
validation errors. A field of type `number` takes an optional `unit` (e.g. `"km"`),
shown after the value by the `number` display; `create_post`/`update_post` accept its
value as a number or a numeric string and store it as a JSON number.

### Design notes on the tool surface

**Slugs are first-class.** Every tool accepts `slug` as an alternative to `id`, because
a model working from a URL has the slug and would otherwise burn a `list_posts` call
resolving it.

**No tool both writes and publishes.** `create_post` cannot publish and `update_post`
cannot change `status`. Making publication its own call means an agent cannot make
content live as a side effect of a drafting mistake.

**Errors are actionable.** A failure returns the error `code`, a human-readable reason,
and the offending field — `slug_taken` with a suggested alternative, `forbidden` with
the role required. A model can usually correct and retry from that without a round trip
to its operator.

**Every tool carries MCP's standard annotations**, so a client that reasons about
safety or auto-approval from hints — rather than from names alone — has something to
read:

| Tool | readOnly | destructive | idempotent | openWorld |
| --- | --- | --- | --- | --- |
| `list_posts` | ✓ | | | |
| `get_post` | ✓ | | | |
| `search_posts` | ✓ | | | |
| `list_tags` | ✓ | | | |
| `list_media` | ✓ | | | |
| `get_site_settings` | ✓ | | | |
| `list_collections` | ✓ | | | |
| `get_view_stats` | ✓ | | | |
| `create_post` | | | | |
| `update_post` | | | ✓ | |
| `publish_post` | | | ✓ | |
| `unpublish_post` | | | ✓ | |
| `delete_post` | | ✓ | ✓ | |
| `upload_media` | | | ✓ | |
| `upload_media_from_url` | | | | ✓ |
| `update_site_settings` | | | ✓ | |

`delete_post` is marked destructive despite being a soft delete (§ Writing, above) —
the tool reduces the archive to "not visible" the same as a hard delete would from a
reader's perspective, and a client should ask before calling it, not weigh the D1 row
surviving underneath as a reason to skip confirmation. `upload_media_from_url` is the
only tool marked `openWorld`, since it is the only one that reaches outside the
Worker's own D1/R2 to fetch an arbitrary URL.

---

## Resources

| URI | Content |
| --- | --- |
| `blog://style-guide` | The blog's writing style guide, from settings |

This was originally six resources — one per tool that reads something, plus this one.
Cut down to just the one: `blog://posts`, `blog://posts/{slug}`, `blog://tags`,
`blog://media` and `blog://settings` each duplicated a tool (`list_posts`, `get_post`,
`list_tags`, `list_media`, `get_site_settings`) that returns the identical data. Two
equally valid paths to the same information is not redundancy a model benefits from —
it's a coin flip on which one gets picked, and client support for resources is
inconsistent enough that the coin flip sometimes lands on the path that doesn't work.
Tools are the one supported path for everything they cover; a resource earns a place
here only by covering something no tool does.

`blog://style-guide` clears that bar: nothing else exposes it. A site describes its
voice, preferred headline style and formatting conventions once, and every agent
drafting a post picks it up automatically without a tool call spent asking for it.

---

## Prompts

| Prompt | Arguments | Purpose |
| --- | --- | --- |
| `draft_post` | `topic`, `tone?`, `length?` | Draft a new post in the blog's voice, using the style guide and recent posts as reference |
| `edit_post` | `slug`, `instruction` | Revise an existing post against a specific instruction |
| `suggest_tags` | `slug` | Propose tags, preferring tags already in use over inventing new ones |
| `write_excerpt` | `slug` | Produce a 1–2 sentence excerpt |
| `content_audit` | `since?` | Find stale posts, missing alt text, untagged posts, broken internal links |

---

## Client configuration

Claude Code:

```bash
claude mcp add --transport http blog https://blog-admin.mysite.com/mcp
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "blog": {
      "type": "http",
      "url": "https://blog-admin.mysite.com/mcp"
    }
  }
}
```

Both trigger the Access Managed OAuth flow in a browser on first use. No API key is
stored in the client config — the token is issued by Access and refreshed by the
client, and it can be revoked from the Zero Trust dashboard.

claude.ai (web, and the iOS/desktop apps signed into the same account — they share one
connector config) is added from **Settings → Connectors → Add custom connector**, same
URL, no client id/secret. It needs one extra one-time step Claude Code and Claude
Desktop don't: **Managed OAuth's dynamic-client-registration settings must allow
claude.ai's redirect URI**, or registration fails with "Couldn't register with
`<site>`'s sign-in service" before a login screen ever appears. Add, under Zero Trust →
Access → Applications → this application → Managed OAuth:

```
https://claude.ai/api/mcp/auth_callback
```

Claude Code and Claude Desktop don't need this because their OAuth flow redirects to a
local loopback address, which Managed OAuth handles through a separate "allow
localhost/loopback clients" setting rather than a fixed URI to allow-list — see
[deployment.md](deployment.md) §4. This is a one-time Access configuration change per
client, not a per-user or per-connection step.

The admin UI's [MCP page](../admin/mcp/index.html) shows this configuration with the
live hostname filled in, along with the tool catalog and the caller's current role.
