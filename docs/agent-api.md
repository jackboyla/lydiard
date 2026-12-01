# Running evidence API

Import the worker’s public `/openapi.json` into an agent client. Configure HTTP Bearer authentication with the read-only `AGENT_API_KEY`. Each deployment serves its owner's training history. Keep credentials in the client’s secret store. The owner dashboard can read the same endpoints using its existing authenticated header.

## Reconstruct a training period

Start with `GET /api/agent/forensic-dataset?from=2026-10-01&to=2026-12-01`. It returns counts, links and an observation time. For each collection, follow the returned cursor with the same filters until it is null. A filtered page can be empty and still have a next cursor. Dates are inclusive. Activities use UTC starts, check-ins use the entered calendar date, and recovery uses source wake dates. Weekly navigation uses local Monday dates. The manifest counts share a database transaction. Concurrent edits or imports can change later pages. For a fixed analysis, retain downloaded pages, activity IDs, source hashes and the retrieval time.

| Read operation | What it provides |
| --- | --- |
| `getWeeks`, `getActivities` | Weekly totals and run IDs, or dated source summaries. Activity filters include sport type, distance, duration, mean HR/watts, aligned sensor channel, user-declared `intent` and inferred lap structure. |
| `getActivityDetail`, `getWorkoutAnalysis` | Recorded lap boundaries, notes, linked plans, source versions, inferred roles, pace changes, hill evidence, and decoupling eligibility. |
| `getActivityStreams`, `downloadOriginalActivitySource` | Windowed samples or the authenticated source object when archived. |
| `getComparableRuns` | Five-minute steady segments, with run IDs, position, speed, HR and power. Specify at least one HR or power bound. |
| `getDailyRecovery`, `getRecoverySourceVersions` | Day/source readings with quality flags and prior-day baselines, plus original payload versions. |
| `getDailyCheckins`, `getActivityFeedback`, `getFatigueEpisodes` | Dated reports, post-run feedback and athlete annotations. Join check-ins to each run by local calendar day to inspect the following mornings. |
| `getGymSessions` | Gym sessions with every recorded set, load, rep and note. |
| `getPerformanceHistory`, `getGoldenZone`, `getCriticalPowerHistory` | Confirmed results, the pinned Bakken reference and pace bands, and historical device or user CP records. |
| `getRecordedPowerPeaks` | Highest observed average watts over each supported continuous duration, with the original archive hash and window in the activity. An archive without an index requires reimport. |
| `getDataQuality` | Stream and lap coverage by activity, last sync error and feed outcomes. Review recovery-specific flags on the recovery records. |
| `getGoals`, `getPlanDays`, `getPlannedSessions`, `getArchivedDecisions` | Historical goals, plans and decisions, including source, date and prior model outputs where stored. |

For a spreadsheet export, request `getActivities` with `format=csv`. The response header `X-Next-Cursor` identifies the next page. In CSV, the channel and warning columns use `|` between values. Original source downloads accept a single `Range: bytes=start-end` header for chunked downloads.

## Samples, gaps and comparison controls

Garmin display HR preserves positive readings below the FIT invalid-byte value of 255. Each analysis applies its own eligibility checks. Display streams use elapsed seconds. A null `chartMethod` identifies an older or unverified stream that may have filled sensor gaps. Such charts can be viewed but do not contribute to steady-segment comparisons, hill metrics or decoupling. A private source archive may still hold the original observations. Display channel names are `heartrate`, `power`, `velocity`, `cadence`, `altitude` and `distanceM`. A request such as `GET /api/agent/activities/{id}/streams?channels=power,heartrate&startSec=600&endSec=900` returns aligned samples, elapsed time deltas, units and a cursor. Null means missing or misaligned. Display decimation loses short peaks. Legacy GPS polylines have their own sampling and cannot supply timestamped locations.

Use `resolution=raw` for timestamped Garmin archive values in original units. The response names available source channels. Send the source `sha256` with later pages to keep reading the same version. Exact location channels need explicit selection. Original FIT, Garmin NDJSON and Strava stream archives, when available, can also be downloaded by hash under `/api/agent/activities/{id}/sources/{hash}`. Older runs may have only a display stream, lap summaries or a FIT file. The API reports when the aligned raw archive is unavailable.

Comparison windows require steady movement and exclude detected repetition sessions. Apply mean HR or power bounds, a maximum absolute grade and elapsed position as needed. Read each returned segment’s coverage and the method limitations. Route, weather, footwear, unspecified device changes and recovery intent can all affect comparisons. Workout analysis exposes recorded lap measurements even when it cannot classify the session. A stored historical decoupling value and a current eligibility-checked calculation can differ. Use their respective method labels.

The read API accepts GET requests. Historical plan and model records carry their original authorship and can contain obsolete advice.

For a whole-route comparison, pass an activity ID as `routeActivityId` to `getComparableRuns`. The filter compares geometric length and 21 positions in travel order on the two simplified routes. The default tolerances are 5% of route length and 100 metres at each position. This check uses route shape only. Weather, GPS noise and sensor changes can still affect a comparison.
