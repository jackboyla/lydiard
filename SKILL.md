---
name: analyze-running-training
description: Inspect recorded workouts, laps, sensor samples, recovery observations, check-ins and strength work in Lydiard when reviewing a runner’s training.
---

# Read a training log

Use the authenticated Lydiard tools or send a Bearer credential to the Worker. Keep credentials and precise routes private. The deployed OpenAPI document defines accepted arguments and units.

1. Choose dates. Use `getDataCoverage` to see which records exist in up to 31 days. Use `getActivityHistory` for longer periods. Follow each `nextCursor` with the original filters until it is null.
2. Open each relevant workout with `getActivityDetail`. Read the runner’s note, reported intent, recorded laps and feedback. A kilometre split alone does not identify a work interval. Keep reported intent separate from your interpretation.
3. For a claim about a rep or drift within a run, inspect its time range with `getActivityStreams`. Use `resolution=raw` for source samples. Read the channel list, units, timing and gaps. A stored chart can contain fewer points and filled values. If raw samples are unavailable, say what the chart can support.
4. Read `getRecoveryObservations`, `getDailyCheckins`, `getActivityFeedback` and `getGymSessions` over the same period. Open source versions when measurements disagree. For resting HR, check the per-day restingHrReview in getDailyRecovery before citing a baseline. A missing check-in gives no evidence about pain, fatigue or freshness.
5. Give dates and activity IDs for material findings. Distinguish device observations, athlete reports, calculated metrics and estimates. State how much of a week has elapsed. Use previous coaching verdicts and plans only when the question concerns what was previously suggested.

See the [agent API guide](docs/agent-api.md).
