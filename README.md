# Lydiard

Lydiard is a private running log. Follow a change in weekly training back to the runs, work and recovery laps, sensor readings and athlete notes behind it.

**Training Log** opens with a dated check-in. Record fatigue for today or an earlier date. Open an activity to inspect its laps and charts, add a note or record how the session felt. Gym sessions and sleep observations share the calendar.

**Progress & Analysis** shows training volume, comparable steady segments and performance history. The Bakken Golden Zone calculates interval paces from one explicitly confirmed and pinned result. A new workout cannot change that anchor.

**Data & Agent Access** shows coverage and imports. Each installation holds one athlete. Agents use a read-only bearer credential. Start with the [agent API guide](docs/agent-api.md), the [measurement audit](docs/evidence-audit.md) or the [agent skill](SKILL.md).

## Run locally

Use Node 22.13 or later and install dependencies with `npm ci`. Create a private `.dev.vars` with separate values for `SITE_PASSWORD`, `AGENT_API_KEY` and `INGEST_API_KEY`. The owner password allows data entry. The agent key only reads evidence. The import key authenticates a trusted feeder.

```bash
npm run d1:migrate:local
npm run build
npm run worker:dev
```

Open the local Worker URL and sign in. For frontend development run `npm run dev` alongside the Worker. Set deployment-specific secrets and bindings using [.env.example](.env.example). Keep personal data, tokens, exports and recovery backups outside Git.

## Deploy

Set up D1, a private Standard R2 bucket bound as `ACTIVITY_SOURCES`, and the account-specific bindings in `wrangler.toml`. Keep the bucket private. Back up the database, apply migrations with `npm run d1:migrate`, then run `npm run worker:deploy`. The Worker serves the frontend and API on the same origin. The OpenAPI document at `/openapi.json` describes the agent interface.

## Free phone check-in reminders

Lydiard uses standard Web Push, so it can contact the runner without a second phone number, Meta
account, or paid messaging service. At the chosen local hour, the Worker sends one notification to
each enabled device unless today's check-in already exists. Tapping it opens the secure five-answer
form. The browser only shares an opaque push endpoint and encryption keys; it does not share a phone
number.

To enable it on Android or desktop, open the reminder control in the log and allow
notifications. On iPhone or iPad, first open Lydiard in Safari, use **Share → Add to Home Screen**,
open the new Home Screen app, then enable the reminder. Apple supports standards-based Web Push for
Home Screen web apps on iOS 16.4 and later and does not require an Apple Developer Program account.

A new deployment needs one free VAPID key pair:

```bash
npm run push:keys
npx wrangler secret put VAPID_PRIVATE_KEY
```

Set `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT`, and `CHECKIN_BASE_URL` in your Worker’s dashboard
variables. `worker:deploy` preserves those deployment settings. Set the local time controls in
`wrangler.toml`. Keep the private key stable: replacing it requires each device to enable reminders
again.

The hourly Cloudflare trigger is free at this scale. It only does the small local-hour check outside
the target hour; coach maintenance still runs once per day.

## Optional WhatsApp transport

The code can also use Meta's official WhatsApp Cloud API, but it is optional and is not needed for
the free phone reminder. If its secrets are absent, WhatsApp stays off.

1. In Meta's WhatsApp Manager, connect a business phone number and create a Utility template named
   `daily_training_checkin` in `en_GB`. Its body must contain one text variable for the secure link.
   Suggested body:

   ```text
   Daily Lydiard check-in: how are you absorbing the work? Tap {{1}}. Or reply with five numbers:
   legs 1–5, energy 1–5, niggles 0–3, motivation 1–5, sleep 1–5. Rest days count too.
   ```

2. Set the private values. Use the recipient's full international number with digits only.

   ```bash
   npx wrangler secret put WHATSAPP_ACCESS_TOKEN
   npx wrangler secret put WHATSAPP_APP_SECRET
   npx wrangler secret put WHATSAPP_VERIFY_TOKEN
   npx wrangler secret put WHATSAPP_RECIPIENT
   npx wrangler secret put WHATSAPP_PHONE_NUMBER_ID
   ```

3. In the Meta app, set the callback URL to
   `https://<your-worker>.workers.dev/api/whatsapp/webhook`, enter the same verify token, and
   subscribe the WhatsApp Business Account to `messages`. The Worker checks Meta's
   `X-Hub-Signature-256` before it reads an incoming reply.

4. Adjust `CHECKIN_TIME_ZONE`, `CHECKIN_HOUR`, `CHECKIN_BASE_URL`, template name, language, or Graph
   API version in `wrangler.toml`, then deploy. `CHECKIN_HOUR=19` means 19:00 in the named time zone.

Test the scheduled handler locally. It sends only when the supplied time lands in `CHECKIN_HOUR` in
the configured time zone:

```bash
npx wrangler dev --test-scheduled
curl "http://localhost:8787/cdn-cgi/local/scheduled?time=$(date +%s000)"
```

Outside WhatsApp's user-started messaging window, Meta requires the approved template for the
daily prompt. Once the runner replies, Lydiard can send the short saved confirmation as a normal
message. See Meta's [official Cloud API collection](https://www.postman.com/meta/whatsapp-business-platform/documentation/wlk6lh4/whatsapp-cloud-api)
and Cloudflare's [Cron Trigger guide](https://developers.cloudflare.com/workers/configuration/cron-triggers/).

## Verify

```bash
npm run build
npm run typecheck:worker
npm run typecheck:scripts
```

## Encrypted D1 backups

`.github/workflows/d1-backup.yml` runs each day at 02:43 UTC. It exports the full production D1
store, restores the SQL into a fresh local SQLite file, checks its tables, row floors, links, and
integrity, then compresses and encrypts it. It uploads the dated encrypted file and its checksum
manifest to the private Drive path `backup/lydiard/archives`. The upload step checks Drive's MD5
before it removes old copies. It keeps 35 daily and 12 monthly copies.

Every successful export also saves the encrypted archive and manifest as a GitHub Actions artifact
for 14 days. This gives each run a recovery copy if Drive is not yet configured or its
upload has a fault. Download one by run ID with:

```bash
gh run download <run-id> -n lydiard-d1-<run-id> -D progress/backups
```

The job has read-only access to D1. Its Google token uses `drive.file`, so it can only manage files
and folders made by this backup app. GitHub holds only the public encryption key, as the
`LYDIARD_BACKUP_PUBLIC_KEY` secret. Generate the keypair and store the private half offline —
see [config.example/README.md](config.example/README.md). Without it a backup cannot be read.

One-time setup or token renewal:

```bash
# Reuse the Google Health OAuth client's registered http://localhost:8919/oauth2callback redirect.
# This consent grants only drive.file to a new token.
npm run backup:drive:auth

# Cloudflare dashboard: create a custom token with Account / D1 Read for this account.
gh secret set CLOUDFLARE_API_TOKEN
gh secret set LYDIARD_BACKUP_PUBLIC_KEY < config/lydiard-backup-public.asc
gh variable set CLOUDFLARE_ACCOUNT_ID --body '<your Cloudflare account id>'
gh variable set GOOGLE_DRIVE_BACKUP_FOLDER_ID --body '<app-created Drive folder id>'

# Make and watch the first daily and monthly copies.
gh workflow run d1-backup.yml -f source=manual -f force_monthly=true
gh run watch --exit-status
```

Make an encrypted local copy:

```bash
export CLOUDFLARE_API_TOKEN='...'
export CLOUDFLARE_ACCOUNT_ID='...'
npm run backup:d1
```

Check that an archive decrypts and restores cleanly without changing production:

```bash
npm run backup:verify -- \
  progress/backups/lydiard-d1-<timestamp>.sql.gz.gpg \
  progress/backups/lydiard-d1-<timestamp>.manifest.json
```

For a clean recovery host, import `private-key.asc` into a new owner-only GPG home first. Keep the
password file out of shell history:

```bash
install -d -m 700 /path/to/lydiard-backup/gnupg
GNUPGHOME=/path/to/lydiard-backup/gnupg gpg --import /path/to/private-key.asc
LYDIARD_BACKUP_GNUPGHOME=/path/to/lydiard-backup/gnupg \
LYDIARD_BACKUP_PASSPHRASE_FILE=/path/to/recovery-passphrase.txt \
npm run backup:verify -- <archive.sql.gz.gpg> <manifest.json>
```

Do not restore over production until the check above passes and a fresh current backup exists.

## Garmin health-data automation

The Garmin path now uses [`garmin-health-data`](https://github.com/diegoscarabelli/garmin-health-data)
as the local extractor. That CLI downloads Garmin Connect data into `garmin_data.db` plus
`garmin_files/storage/`; Lydiard reads that SQLite database, audits it, and imports running activities
with route, HR, cadence, speed, distance, altitude, and power streams into the Worker ingest endpoint.

Do the initial long historical bootstrap locally. A 10-year Garmin extract can exceed GitHub Actions'
60-minute job limit, and a short GitHub cache should not be allowed to replace the full D1 history.

```bash
pip install garmin-health-data
garmin auth

START_DATE="$(python3 -c 'from datetime import date; d=date.today(); print(d.replace(year=d.year-10) if not (d.month == 2 and d.day == 29) else d.replace(year=d.year-10, day=28))')"
END_DATE="$(python3 -c 'from datetime import date, timedelta; print(date.today() + timedelta(days=1))')"
garmin extract --start-date "$START_DATE" --end-date "$END_DATE" \
  --data-types ACTIVITIES_LIST --data-types ACTIVITY
npm run garmin:audit
LYDIARD_INGEST_KEY='...' \
LYDIARD_BASE_URL=https://<your-worker>.workers.dev \
npm run garmin:import-db -- --no-replace
```

The importer sends one activity per request by default. Source objects carry SHA-256 identifiers. Reprocessing an archive keeps the original evidence. Old activities may have only chart data until their source archives are imported again. To attach original files and indexed measurements from an existing Garmin database while retaining its current diary entries, run `npm run garmin:import-db -- --archive-only --from YYYY-MM-DD --to YYYY-MM-DD` with the usual ingest credentials, or set `LYDIARD_INGEST_KEY` to a separate Worker `ARCHIVE_API_KEY` for this operation. This narrower key can only attach source files to activities already in the diary. The end date is exclusive.

Cloudflare requests a Garmin poll at :07 and :37 each hour. The normal window is two days. The daily reconciliation uses 45 days. To backfill a period, dispatch the Garmin sync workflow with `from` and `until` (exclusive) dates. Select `cache_only` to replay files already in the encrypted archive without contacting Garmin. The GitHub repository needs `GARMIN_USERNAME`, `GARMIN_PASSWORD`, `GARMIN_CACHE_PASSPHRASE` and `LYDIARD_INGEST_KEY` secrets and the `LYDIARD_BASE_URL` variable. The passphrase protects the resumable cache of account tokens and health files. Store a separate recovery copy of the passphrase. The ingest key must match the Worker's `INGEST_API_KEY`.

The Cloudflare timer and website's refresh button both need a fine-grained GitHub token restricted
to this repository with **Actions: read and write**. Store it only as a Worker secret:

```bash
npx wrangler secret put GITHUB_SYNC_TOKEN
```

`GITHUB_SYNC_REPOSITORY`, `GITHUB_SYNC_WORKFLOW`, and `GITHUB_SYNC_REF` are non-secret Worker vars in
`wrangler.toml`. The endpoint remains behind `SITE_PASSWORD`; it refuses to dispatch if that password
is not configured.

## Plans and recovery

The authenticated owner can keep a manual plan or import an externally written schedule. [Plan import guide](docs/real-data-import.md).

Fitbit imports use Google Health daily observations. Sleep belongs to the local wake date. Resting HR uses the provider’s daily beats per minute. New imports retain the source points and calculation method. Distinct readings for the same day stay available through the recovery versions endpoint. Personal comparisons use prior observations from the same provider. A flagged value remains readable. [Google Health data definitions](https://developers.google.com/health/reference/rest/v4/users.dataTypes.dataPoints).

## Cloudflare usage

D1 bills rows scanned and written. Inspect production usage with `npx wrangler d1 insights lydiard --time-period 3d --sort-by reads --sort-type sum --limit 10 --json`. Keep original samples in R2 and use small pages for agent reads. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) · [R2 pricing](https://developers.cloudflare.com/r2/pricing/).
