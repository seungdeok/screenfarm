# ADR 0044: The device host checks again, and the server follows its newest hello

- Status: Proposed
- Date: 2026-12-27
- Issue: #227

## Context

The device host checks once, at start, whether the Mac can run iOS and Android screens, and says so in its `hello` ([ADR 0033](0033-ios-simulator-screens-through-a-mac-host.md), [ADR 0034](0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). The server builds its `ios` and `android` pools from the first hello it gets, and leaves out the pool of a kind that hello says isn't available.

On a self-hosted Mac, launchd starts the device host right after boot, before `xcrun simctl` works. The host says iOS isn't available and keeps saying so until it is restarted. Restarting it isn't enough either: the server keeps the pools of its first hello, so `POST /runs` for an iOS screen gets `422 unsatisfiable` until the server is restarted too.

## Decision

- The device host checks the Mac again every 30 seconds while a kind isn't available, and sets up each kind that has become available. It stops checking once both are. A kind it has set up stays available; a screen that then fails to start fails with its own reason.
- When what it can run changes, the device host sends a new `hello` on every open connection. A `hello` may come at any time after the first; the newest one counts. A connection's first message is still `hello`.
- The server keeps the newest hello it got, from the first connection or a later one, and keeps it while the host is away. The `ios` and `android` pools are there whenever `MAX_IOS_SCREENS` or `MAX_ANDROID_SCREENS` is above 0. A run that needs a kind the newest hello says the host can't run gets `422 unsatisfiable`, with the host's reason in the message.
- When a kind becomes unavailable, screens already running keep running, and runs already accepted stay queued. A screen of that kind that starts then fails with the host's reason, as a start does today when the host can't run it.

## Rationale

- Checking on a timer, not when asked to start a screen: the server refuses a run of a kind the host can't run before it asks the host for anything, so the host would never be asked. 30 seconds is the server's longest wait between reconnects, and one check costs a `simctl list runtimes` and a few file lookups.
- A new `hello` on the same connection is the smallest change to the [messages of the device host](../../packages/device-host/README.md#messages): no new message type, and the server already reads and checks `hello`. Rejected: closing every connection so the server reconnects and gets a new first hello. That would end every screen on it, Android screens included, when iOS becomes ready.
- Refusing at `POST /runs` instead of adding and removing pools in the scheduler: the scheduler's pools stay fixed, so a queued run can never wait on a pool that went away. A head of the queue whose pool was removed would wait forever and hold back every run behind it ([ADR 0008](0008-head-of-line-gang-reservation-scheduling.md)). Failing its screen's start ends it with a reason instead.
- Keeping the newest hello while the host is away: a start fails at once while it is away anyway, and the next connection's hello replaces it.

## Consequences

- A device host started before Xcode is ready gets iOS screens within about 30 seconds of it being ready, and the server takes iOS runs again without a restart.
- The server no longer logs at start that a `MAX_*_SCREENS` pool is left out. It logs every hello it gets, the first and each later one, with each kind's reason.
- A run accepted while a kind was available fails if that kind becomes unavailable before its screen starts. That happens only when the device host restarts and can no longer run it: a running host never takes back a kind it has set up.
- A device host that never gets a kind, such as an Intel Mac, checks again every 30 seconds for as long as it runs.
