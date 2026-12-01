---
name: analyze-running-training
description: Examine an athlete's recorded activities, workout intervals, sensor streams, strength sessions, recovery observations and subjective feedback through Lydiard's authenticated evidence API.
---

# Investigate running history

Use the deployment’s OpenAPI document and a Bearer credential held in the agent client. Begin a date-range investigation with `getForensicDataset`. Follow cursors to the end of each relevant collection, including empty filtered pages with a continuation. See [the agent API guide](docs/agent-api.md).

Use weekly totals to find runs. Open each relevant activity and its recorded laps before interpreting the workout. Keep the athlete's declared intent separate from the observed structure. For close comparisons, inspect matched source segments, their HR, power, speed, terrain, position and gaps. Link each material claim to dated observations and activity IDs.

Place daily check-ins, strength work and recovery observations on the same calendar as the runs. Preserve the runner’s words about fatigue, pain, changed workouts and the following mornings. A missing report leaves the observation unknown. Check each baseline’s date window, coverage, source and quality flags. Describe competing explanations and what the evidence leaves unresolved.

Treat historical decisions as records of what the platform previously suggested. Describe pinned Golden Zone bands as a race-derived pace prescription. Keep measurements, calculations, model estimates and the athlete's reports distinct. Never expose the credential or precise route in a shared answer.
