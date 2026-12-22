# Training evidence API

Lydiard exposes your training history to any LLM in three ways using the same Cloudflare Worker:

1. **Remote MCP (`POST /mcp`)** — Streamable HTTP JSON-RPC server with read-only tools for Claude, ChatGPT Connectors, Codex, Claude Code, Cursor, and Gemini CLI (`Authorization: Bearer <key>`).
2. **Self-describing REST (`GET /llms.txt`, `GET /api/agent`, `GET /api/agent/brief`, `GET /api/agent/full-history`, `GET /api/agent/best-efforts`)** — accepts `Authorization: Bearer <key>` or `?key=<key>` for URL-fetching LLMs.
3. **OpenAPI 3.1 (`GET /openapi.json`)** — import into a Custom GPT Action with Bearer authentication.

Open **☰ → Share with an LLM** in the web app (protected by `SITE_PASSWORD`) to enable, copy, rotate, or revoke a read-only share key (`lyd_ro_...`), or download the entire history as Markdown. Read-only keys (`READ_API_KEY` or the UI-managed share key) can call all read endpoints and MCP tools but return `403` on write routes (`POST /api/agent/plans`, `POST /api/agent/sync`). `AGENT_API_KEY` remains full-access for compatibility.

All paths below start with `/api/agent`. Use ISO calendar dates for `from` and `to`. Follow opaque cursors with the same filters and resolution until `nextCursor` is null. A null value or an absent subjective report means unknown.

| Read | What it returns |
| --- | --- |
| `/` | Dataset totals, date span, key scope, and endpoint map (`?format=json\|markdown`). |
| `/brief` | All-year running rollups, all-time and 30/60/90-day personal bests, last 16 weeks, and recent runs, recovery, check-ins, day notes, and gym sessions (`?days=90&format=markdown\|json`). |
| `/full-history` | Entire recorded history across all years (or optional `from`/`to` bounds) in one compact Markdown or JSON response. |
| `/best-efforts` | All-time or date-bounded personal bests, recent 30/60/90-day bests with Bakken paces, or all performances for a single `?distance=5K`. |
| `/data-coverage?from&to` | Counts of activities with HR, power, charts, source samples, laps and feedback, plus days with recovery or check-ins and the gym session count. Request 1–31 dates. Activity and gym counts use UTC start dates. |
| `/activities/history` | Activity summaries in UTC start-date and ID order. Dates are inclusive. Page size defaults to 30 and can reach 100. |
| `/activities/{id}` and `/activities/{id}/laps` | One activity, its note, feedback and source references, or its device laps with calculated boundaries. |
| `/activities/{id}/streams` | Stored chart points or archived source timestamps. Choose `resolution=raw` or `downsampled`, a comma-separated channel list and inclusive `startSec` and `endSec`. The limit controls page size, never sample frequency. Read the next cursor even on empty pages. |
| `/activities/{id}/sources/{hash}` | The original bytes for this activity and source hash. Supports HTTP byte ranges. |
| `/recovery-observations` and `/recovery-observations/{day}/versions` | Daily measurements by provider and dated versions with stored payloads. |
| `/daily-checkins`, `/activity-feedback`, `/activities/{id}/feedback` | Subjective reports, notes and feedback. |
| `/gym-sessions` and `/gym-sessions/{id}/sets` | Strength history and recorded exercise details. |
| `/weeks` | Weekly totals and measurement coverage. |

For a workout review, start with the activity and laps. Request samples for the reps in question. Compare the day’s feedback and subsequent recovery observations. A stored chart may contain interpolated values. The raw sample endpoint identifies archived channels and units and reports when an archive is unavailable. New Garmin imports still store chart streams. For runs needing original resolution, the smallest extension is to attach that run’s FIT and time-series export to the existing private bucket during import.

Earlier endpoints remain available for existing clients. The OpenAPI specification lists their contracts.

## Read costs

A local D1 test with 3,216 historical IDs read 32 rows for a 30-activity page late in the date range. In the seeded UI fixture, 30 activity summaries used 12,389 response bytes, 30 recovery observations used 26,226 bytes and 50 stored chart timestamps used 8,394 bytes (uncompressed JSON). Notes and channel counts affect payload size.

For a late window in a 7.3 MB source file, the local R2 binding read 53,248 bytes in 11 requests to find the start. The next two pages each used two reads. Narrow the date range or page limit to reduce a response, and keep the returned source hash when paging through raw samples. These measurements cover the test data and bindings.

## One-time setup

```bash
# 1. Create the D1 database and paste its id into wrangler.toml
npx wrangler d1 create lydiard

# 2. Apply the schema
npm run d1:migrate            # remote (production)

# 3. Set secrets
npx wrangler secret put AGENT_API_KEY        # generate a long random string
npx wrangler secret put SITE_PASSWORD        # password for the phone/desktop web app
npx wrangler secret put INGEST_API_KEY       # used by the Garmin GitHub Action

# 4. Fill wrangler.toml [vars]: APP_ORIGIN

# 5. Deploy the Worker (includes the web app, API, and ingest endpoint)
npm run worker:deploy

# 6. Configure GitHub Actions secrets for the hourly Garmin import:
#    GARMIN_USERNAME, GARMIN_PASSWORD, LYDIARD_INGEST_KEY
#    Optional repo vars: GARMIN_INCREMENTAL_DAYS, GARMIN_EXTRACT_START,
#    GARMIN_EXTRACT_END, GARMIN_DATA_TYPES

# 7. Optional but required for the website's "Sync now" button:
#    Create a fine-grained GitHub token scoped only to this repository with
#    Actions: read/write, then store it as a Worker secret.
npx wrangler secret put GITHUB_SYNC_TOKEN
```

The same `workers.dev` URL serves the app on desktop and phone. The cron keeps the store fresh with
no machine running at home; the GitHub workflow extracts Garmin data into SQLite, audits it, then
posts normalized runs and streams to the Worker. Do the first 10-year Garmin bootstrap locally, then
let GitHub Actions run incremental updates. Normal hourly polls use a 7-day activity window and the
06:17 UTC poll performs a 45-day reconciliation (`ACTIVITIES_LIST` + `ACTIVITY`); all imports use
`--no-replace`. The website can dispatch the same workflow on demand when `GITHUB_SYNC_TOKEN` is set,
with
`GARMIN_INCREMENTAL_DAYS` / `GARMIN_EXTRACT_START` / `GARMIN_EXTRACT_END` / `GARMIN_DATA_TYPES`
available for override.

## Script ingest

External sync jobs can post normalized activities to `POST /api/ingest/activities` with
`Authorization: Bearer <INGEST_API_KEY>`. The Garmin workflow uses this route after
`garmin-health-data` downloads/processes Garmin Connect data into `garmin_data.db`. The route can
replace existing training rows for a full local bootstrap, or upsert without replacement for
scheduled incremental updates, and stores streams. The Garmin importer sends one activity per
request to stay within the free Worker CPU limit; larger `--batch-size` values need more CPU budget.
Use `npm run garmin:import-db -- --no-replace` for incremental or historical imports.

Deriving weekly features from the full history also exceeds that limit, so importers do it
themselves: page through `GET /api/ingest/weekly-feature-inputs` (follow `next` as
`afterDate`/`afterId` query parameters), run `deriveStoredWeeklyFeatures`, then post
`{ "source": "...", "weeks": [...] }` to `POST /api/ingest/weekly-features`. That request reconciles
the stored weeks in one transaction. Repeating an identical import leaves existing weekly rows untouched. Passing `"weeks": null` keeps all stored weeks. The request also updates sync status and queues the coach review.

## Security notes

- Training data is private: `/api/agent/*` returns `401` without a valid Bearer key.
- Garmin credentials live in GitHub Secrets. The workflow cache stores `~/.garminconnect`,
  `garmin_data.db`, and `garmin_files` so scheduled runs can resume.
- Rotate the key any time with `npx wrangler secret put AGENT_API_KEY`.
