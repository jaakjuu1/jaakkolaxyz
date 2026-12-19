# Publishing to vesiviljely.jaakkola.xyz

How pages and files get onto <https://vesiviljely.jaakkola.xyz> (Juuso's hydroponics
site: how the system works, the installation guide, the trailer grow-room). The
site is not part of this repo. This page exists because the procedure was written
down nowhere else. The content is in Finnish.

**Every step that writes to `teppo-server` needs Juuso's explicit yes** for the
task at hand. Steps 1-3 below only read.

## What the site is

| Item | Value |
|---|---|
| Site root | `teppo-server:/srv/vesiviljely` |
| Served by | Caddy `file_server`, site block in `/etc/caddy/vesiviljely.caddy` |
| Ownership | `root:root`, files 644, directories 755 (`clawdbot` writes with `sudo`) |
| Pages | `index.html`, `opas.html`, `peravaunu.html` (CSS inline in each page, no shared stylesheet) |
| Not covered here | `game/` (the Grow Ops game and its account API, proxied to `127.0.0.1:8788`); leave it as it is |

- **The server holds the only copy.** No git, no source folder on Juuso's
  machine, no build. Start every change from files fetched from the server, and
  back up a page before replacing it.
- A file is live the moment it is in the site root. No Caddy reload, no restart.
- `/kuvat/*` is sent with a 30-day `Cache-Control`. Give a changed image a new
  file name; a replaced image under the old name stays stale in browsers.
  Everything else revalidates by ETag.
- The whole site carries `X-Robots-Tag: noindex, nofollow`.
- File names are lowercase ASCII without spaces (`kuvat/rv-01.webp`).
- Each page has its own menu, `<nav class="toc">` near the top. A new page gets a
  link added by hand to the menu of every page that should lead to it.

## Publishing

Work in an empty folder outside this repo. `NAME` labels the holding folder and
the backup on the server:

```bash
NAME=vesiviljely-$(date +%Y%m%d)-<what>     # e.g. vesiviljely-20261219-peravaunu
```

1. **Fetch the live files** (read-only, about 12 MB without the game):

   ```bash
   rsync -rt --exclude=/game/ teppo-server:/srv/vesiviljely/ live/
   ```

2. **Build `stage/`** with only the files to publish, at the paths they will have
   under the site root. Put new files in as they are. For a page to change, copy it
   from `live/` and edit the copy. Done when `diff -u live/<page> stage/<page>`
   shows only the lines you meant to change, for every changed page.

3. **Preview in a browser** against the rest of the site:

   ```bash
   cp -a live preview && cp -a stage/. preview/
   python3 -m http.server 8765 --bind 127.0.0.1 --directory preview
   ```

   Done when every new or changed page renders at `http://127.0.0.1:8765/`, its
   scripts run, and the network log shows no failed request for a site file. A
   404 for `favicon.ico` is normal: the site has none.

4. **Upload to a holding folder** in `clawdbot`'s home and prove the upload is
   intact:

   ```bash
   (cd stage && find . -type f -printf '%P\0' | sort -z | xargs -0 sha256sum) > manifest.sha256
   ssh teppo-server "mkdir -p ~/uploads/$NAME ~/backups/$NAME"
   rsync -rt --chmod=D755,F644 stage/ teppo-server:uploads/$NAME/
   scp manifest.sha256 teppo-server:uploads/$NAME.manifest.sha256
   ssh teppo-server "cd ~/uploads/$NAME && sha256sum -c --quiet ../$NAME.manifest.sha256 && echo OK"
   ```

5. **Copy the new files.** `--ignore-existing` skips every file that already
   exists, so changed pages wait for step 6 and nothing is overwritten. Dry run
   first (`-n -i`):

   ```bash
   ssh teppo-server "cd ~/uploads/$NAME && sudo rsync -rt -O -n -i --ignore-existing --chown=root:root --chmod=D755,F644 ./ /srv/vesiviljely/"
   ```

   The dry run must list exactly the new files (`>f+++++++++`) and new
   directories (`cd+++++++++`). Then run the same command without `-n -i`.

6. **Replace the changed pages**, after the new files, so a menu link never leads
   to a 404. Back up first, and check that the live page is still the one your
   edit started from:

   ```bash
   ssh teppo-server "cp -p /srv/vesiviljely/<page> ~/backups/$NAME/ && sha256sum ~/backups/$NAME/<page>"
   sha256sum live/<page>          # same checksum, or fetch again and redo the edit
   ssh teppo-server "cd ~/uploads/$NAME && sudo install -o root -g root -m 0644 <page> /srv/vesiviljely/.<page>.new && sudo mv /srv/vesiviljely/.<page>.new /srv/vesiviljely/<page>"
   ```

7. **Verify on the live URL.** Every published file must match the local one:

   ```bash
   ok=0; bad=0
   while read -r sum f; do
     got=$(curl -sS --fail "https://vesiviljely.jaakkola.xyz/$f" | sha256sum | cut -d' ' -f1)
     if [ "$got" = "$sum" ]; then ok=$((ok+1)); else bad=$((bad+1)); echo "MISMATCH: $f"; fi
   done < manifest.sha256
   echo "ok=$ok bad=$bad of $(wc -l < manifest.sha256)"
   ```

   Done when `bad=0` and `ok` equals the number of files in the manifest, the new
   or changed pages work in a real browser at the live URL (a checksum does not
   show that a script runs), and the pages you did not touch still answer 200
   (`/`, `/opas.html`, `/game/`).

8. **Clean up.** Keep the manifest with the backup, delete the holding folder:

   ```bash
   ssh teppo-server "mv ~/uploads/$NAME.manifest.sha256 ~/backups/$NAME/published-files.sha256 && rm -rf ~/uploads/$NAME; rmdir ~/uploads 2>/dev/null"
   ```

## Rolling back

`~clawdbot/backups/<NAME>/` holds the pages as they were and
`published-files.sha256`, the list of everything that publish put on the site
(example: `vesiviljely-20261219-peravaunu`).

- A replaced page: put the backup copy back the same way as in step 6
  (`sudo install` to a temporary name, then `sudo mv`).
- New files: delete them by name from `/srv/vesiviljely`, taking the names from
  `published-files.sha256`. That list also names the replaced pages, which are
  restored, never deleted. Restore the pages first, so no menu links to a removed
  file.
