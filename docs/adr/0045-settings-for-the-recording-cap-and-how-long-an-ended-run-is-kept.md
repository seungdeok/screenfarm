# ADR 0045: Settings for the recording cap and how long an ended run is kept

- Status: Proposed
- Date: 2026-12-27
- Issue: #228

## Context

[ADR 0040](0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md) keeps each screen's recording in memory, up to 256 MiB, until its run is removed 1 hour after it ends. Both are constants.

On a small host that is too much. An 8 GB VM with 6 web screens can hold 6 × 256 MiB, 1.5 GiB, for the live runs, and as much again for every batch of runs that ended in the last hour. The screens themselves need most of the 8 GB. Nothing shows how much the recordings take, so the first sign is the server running out of memory, which ends every run.

The 1-hour removal is not only the recording's. It is the one retention of an ended run ([SPEC §5](../spec/SPEC.md#run-states)): its state, `/wait`, its log, its screenshots and its recordings all go together when the run is removed.

## Decision

- **`MAX_RECORDING_MIB`**, an integer from `0` to `4096`, default `256`: the most a screen's recording keeps, in MiB. Past it, the oldest 2-second fragments go, as before. `0` means screens are not recorded: no `ffmpeg` runs, each screen keeps only its newest frame, and `recording` and `screenshot?at=` get `503 recording_unavailable`, the same as a server without `ffmpeg`. The log at start says which of the two it is.
- **`RUN_RETENTION_MINUTES`**, an integer from `1` to `1440`, default `60`: how long an ended run is kept before it is removed. It is the run's retention, not the recording's: the run's state, `/wait`, log, screenshots and recordings all go when it ends.
- **`GET /healthz`** answers `{ok: true, recording_bytes}`: the bytes all kept recordings take now, live and ended screens together. It counts the MP4s, not the newest frames, which are one JPEG a screen.
- A value out of range, or not an integer, stops the server at start with a message, like the other settings.
- The other numbers in ADR 0040 stay constants: 60 fps, the 2-second keyframe, 1000 log entries.

## Rationale

- One cap per screen, not one for the whole server: it is the number ADR 0040 already has, a self-hoster can multiply it by the screens they run, and dropping the oldest fragments of one screen never takes from another screen's recording.
- MiB, the unit the cap already is, so the default is the same number.
- `0` turns recording off instead of keeping one fragment: a host that can't spare the memory or the CPU of one `ffmpeg` per screen wants none of it, and "off" already exists for a server without `ffmpeg`.
- One retention for the whole run, not a separate one for recordings: a run you can still read but whose recording is gone (or the other way round) would be a third state to explain. Shortening the run's retention is enough to free the memory sooner.
- At least 1 minute: at `0` a script that waits for the end of its run could get `404` before it reads the result. At most 1440 minutes, 24 hours: that is how long tokens live, so after it nobody could read the run anyway.
- `/healthz` over a log line: it is already polled by Docker's healthcheck and by monitors, a self-hoster can read it with one `curl`, and it costs one field. A periodic log line would be noise in every log and would have to pick an interval; a field in an admin route would need a key the healthcheck doesn't have.
- Rejected: one server-wide cap across all screens. The server would have to pick whose recording to cut, and a busy screen would erase a quiet one's.
- Rejected: a cap in seconds of video. A still page takes almost nothing and an animated one a lot, so seconds don't say how much memory it takes, which is the problem.

## Consequences

- A self-hoster can lower the memory recordings take, or turn recording off, and see how much it is with `curl /healthz`.
- `/healthz` needs no token, so anyone who can reach the server can see how much is recorded, and so whether screens are busy. It doesn't show which runs, screens or what is on them.
- With a short `RUN_RETENTION_MINUTES`, a person who looks at a failed run later finds it gone sooner. The run's state goes with it, not just the recording.
- The spec's Open question 2 no longer lists the retention as a fixed timeout.
