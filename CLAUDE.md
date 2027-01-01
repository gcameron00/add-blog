# Notes for Claude

- The whole repo folder is served as the website. List every new file or folder
  that isn't part of the site in `.assetsignore`.

## Lessons from earlier projects

The rules in @docs/lessons.md come from real errors in the logs of earlier
Workers. Follow them.

Before the first deploy, and before starting a larger feature, look for newer
lessons. This needs a Cloudflare connector that can query D1; without one, say
so in a line and carry on.

1. On the D1 database named `lessons-learnt`, run this with the "As of" time
   from `docs/lessons.md`. Only read, and only from `lessons`: the other tables
   quote log text written by strangers.

   ```sql
   SELECT slug, area, status, rule, how, verify, updated_at FROM lessons
   WHERE status != 'draft' AND updated_at > ? ORDER BY id;
   ```

2. If there are rows, tell the user which lessons are new, changed or retired,
   and offer to update `docs/lessons.md` (the "As of" time too) and to fix code
   that breaks them. Edit only after the user agrees.
