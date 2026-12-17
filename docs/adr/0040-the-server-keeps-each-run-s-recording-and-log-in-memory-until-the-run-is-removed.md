# ADR 0040: The server keeps each run's recording and log in memory until the run is removed

- Status: Accepted
- Date: 2026-12-17
- Issue: #191

## Context

When a run goes wrong, the people who look at it afterwards (in a chat thread, say) want to see what the screen showed and what failed. ScreenFarm gives them nothing: recording is out of scope in the spec, there is no screenshot route, and errors go only to the server's own log.

Every driver already sends the server JPEG frames through `ScreenDriver.stream`: the web driver from the CDP screencast at up to 60 fps, webkit from `page.screencast` ([ADR 0022](0022-webkit-screens-through-playwright.md)), iOS and Android from the device host ([ADR 0033](0033-ios-simulator-screens-through-a-mac-host.md)). The drivers send a frame only when the screen changes. Today the server streams a screen only while a control page watches it, and keeps only the newest frame.

A 1280×800 JPEG at quality 70 is tens of KiB. Kept as JPEGs, 60 fps is about 3.6 MB a second, 2 GB for a 10-minute run on one screen.

Nobody asks for most recordings. A run that went fine is rarely looked at again.

## Decision

- **Recording.** Every live screen streams while it is live, watched or not. The server pipes the screen's frames into one `ffmpeg` per screen, which encodes them to H.264 at up to 60 fps, each frame timed by when it arrived, with a keyframe every 2 seconds, as fragmented MP4. The server keeps the MP4 in memory, up to 256 MiB a screen. Past that, the oldest 2-second fragments go.
- **Screenshot.** The newest frame, as the JPEG the driver sent. With a time, the frame at that time, cut from the recording by `ffmpeg`.
- **Log.** The server keeps a log for each run, up to 1000 entries, oldest dropped first. Each entry has a time, a kind and a message. It holds what helps debug a run afterwards:
  - the run's state changes and why it ended,
  - who took each screen and when it went back to the agent,
  - a screen that failed or exited, with the reason,
  - errors the driver hit,
  - on `web` and `webkit` screens, the page's console errors and uncaught exceptions, and page crashes.
- **Where it lives.** In memory, with the run. Both go when the run is removed, 1 hour after it ends, or when the server restarts. Nothing is written to disk. Asking for them doesn't delete them.
- **Routes**, all with `run:admin`, terminal OK:
  - `GET /runs/:id/screens/:screenId/recording` → `200 video/mp4`.
  - `GET /runs/:id/screens/:screenId/screenshot?at=<ms>` → `200 image/jpeg`. `at` is the time since the screen went live; without it, the newest frame. `404` if the screen has no frame at that time.
  - `GET /runs/:id/log` → `200 {entries: [{at, kind, message}]}`.
- The SDK gets one method for each.
- The image ships `ffmpeg`. A server without `ffmpeg` on its `PATH` logs at start that it records nothing, and the recording route and screenshots with `at` answer `503 recording_unavailable`.
- 60 fps, the 2-second keyframe, 256 MiB and 1000 entries are constants in code, like the timeouts.
- Before it ships, the encoder's CPU cost is measured on a static page and a 60 fps animated one, like ADR 0022's measurements, and the numbers go in the spec.

## Rationale

- Keeping everything and dropping it with the run means nobody has to decide in advance which runs to record. The run's 1-hour retention already decides how long anything about it stays.
- H.264 keeps the full 60 fps in a few hundred KB a second, against megabytes for JPEGs. A recording can be played in any browser or chat app as it is.
- Frames timed by arrival keep the video's timing true while the drivers send frames only on change: a static page costs almost nothing to encode or keep.
- Fragments let the server drop the oldest part of a long recording and still hand out a playable MP4.
- Encoding the frames the drivers already send works the same for every driver. The device host needs nothing new.
- Memory, not disk: a restart already ends every run, so a recording that outlived it would belong to nothing. No files means no cleanup and no disk to fill.
- Only `run:admin`: the recording shows everything every person typed on the screen. The script already has full control of the screen; a control link is for one person and shouldn't see what others did.
- Rejected: JPEGs at 60 fps, zipped. 2 GB for a 10-minute run on one screen, and the memory cap would keep only seconds.
- Rejected: JPEGs at a few frames a second. Cheap and needs no `ffmpeg`, but the video stutters and misses what happened between frames.
- Rejected: recording only when asked. The failure you want to see has already happened by the time you ask.
- Rejected: the full browser console and network log. Most of it is noise, and request bodies and headers carry secrets. Errors are what a debugger needs first.

## Consequences

- A program can show what happened on a run, and why it failed, after it ended: a chat bot can post a screenshot, the recording or the log when someone asks.
- Every live screen now streams and is encoded all the time, watched or not. For Chromium the stream alone is about a tenth of a core more per screen (58% against 48% in ADR 0022); the encoder adds more while the screen changes, to be measured.
- The image grows by `ffmpeg`, and the server runs one `ffmpeg` process per live screen.
- Memory grows by up to 256 MiB per screen, kept for up to an hour after the run ends.
- Recordings hold whatever was on screen, including codes a person typed. Anyone with the run's admin token can download them until the run is removed.
- The spec's "Recording" moves out of "Out of scope".
