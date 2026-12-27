# ADR 0046: Android screens start from a read-only snapshot the device host makes at start

- Status: Accepted
- Date: 2026-12-27
- Issue: #230

## Context

[ADR 0034](0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md) gives each Android screen a new AVD and a cold boot with `-no-snapshot -read-only`, so nothing carries over between runs. Its consequences name the cost: a screen stays `booting` for about 45 s, and "snapshots could shorten it; not measured, and they would carry state between runs". [ADR 0043](0043-an-android-guest-is-kept-off-the-host-s-whole-slirp-network.md) then sets the guest firewall as root after boot and lets the screen go live only after a check from inside the guest.

Measured for #230 on an M1 Pro Mac with an Android 15 (API 35) image:

- A cold boot of a new AVD takes about 46 s.
- Booting a prepared snapshot with `-read-only -no-snapshot-save` takes 3 to 4 s, and the emulator writes nothing back.
- Emulators started from the same snapshot share its Wi-Fi MAC address. The second one gets no network. `-wifi-mac-address` per emulator fixes it; the measurements below find that flag failing for a second emulator while the first runs.
- The guest clock comes back at the snapshot's time and stays there. `settings put global auto_time 0`, then `date` with the Mac's time once Wi-Fi is up, sets it.
- Wi-Fi takes about 7 s to come back after the snapshot loads.
- A snapshot loads only on the emulator version, GPU mode and AVD settings it was saved with.

Measured when building it, on the same Mac with an Android 12 (API 32) image and emulator 35.2.10:

- The template's cold boot, setup and save take 28 to 35 s. Its folder is about 1.6 GB, 750 MB of it the snapshot.
- A screen is live about 11 to 13 s after start, with the firewall check, against 30 to 34 s with a cold boot. `sys.boot_completed` is 1 about 3 s after the load.
- The boot id and the firewall rules come back with the snapshot, and the table of ADR 0043 passes on a screen started from it. The clock comes back at the snapshot's time, as on Android 15.
- `-wifi-mac-address` doesn't work for a second emulator. Emulator 35.2.10 sets the address by running `adb -e shell su 0 ip link set dev wlan0 address …` and `svc wifi enable`, and `adb -e` fails while more than one emulator runs. It retries for as long as the emulator runs, so the address and Wi-Fi could change in a live screen once the others stop. Setting the same address from the device host, as root, took Wi-Fi down for longer than 18 s on Android 12.
- Emulators that share a temporary folder share one `netsimd`, the process that runs their Wi-Fi network on recent images; each `ANDROID_TMP` gets its own. Two emulators from one snapshot, each with its own `ANDROID_TMP` and so its own `netsimd`, both reach the internet on Android 12. Not measured on Android 15.
- With `-read-only`, an emulator writes its disk overlays, about 340 MB, to its temporary folder, which is `ANDROID_TMP`. It removes them when it exits; a killed one leaves them. Its `netsimd` writes its logs there too, just after the emulator exits. It still rewrites some of its own files in the AVD folder on each load (`snapshot.pb`, `emulator-user.ini`, `modem_simulator`, `tmpAdbCmds`), but not the disks or the snapshot's memory.

Not measured: any of this on the Linux x86_64 emulator in the container.

## Decision

- **A template AVD, made by the device host at start.** Like the iOS template ([ADR 0033](0033-ios-simulator-screens-through-a-mac-host.md)), the device host makes one template AVD the first time it needs one, before it reports Android as ready. It writes the AVD as today, cold boots it once without `-read-only`, and as root:
  - sets `auto_time 0`;
  - sets the `screenfarm` firewall chain of ADR 0043, for the emulator's networks and the Mac's addresses at that moment;
  - runs `adb unroot`, so the snapshot's adbd isn't root;
  - saves the snapshot `screenfarm` through the emulator console (`avd snapshot save`), and records the guest's boot id;
  - then stops the emulator.

  It lives in a folder of its own under the device host's cache, not with the per-screen AVD directories that ADR 0043's sweep removes.
- **The template's key.** The folder is named after a hash of the emulator's version (`emulator/source.properties`), the system image's target, tag and revision, the AVD's `config.ini`, the emulator flags both boots share, which carry the GPU mode once one is set, and the template's setup commands (the firewall without the Mac's addresses), so a device host whose setup changed makes a new template. If the key changes, the device host makes a new template at start and deletes the old one once no emulator uses it. If making it fails, half a template is deleted and Android is reported as unavailable, with the reason, and the device host doesn't try again for that key until it restarts. A template made again after a stale snapshot (below) that fails makes Android unavailable the same way, and the device host checks again as [ADR 0044](0044-the-device-host-checks-again-and-the-server-follows-its-newest-hello.md) says. `SIGINT` and `SIGTERM` stop a template being made.
- **A screen boots the template read-only.** `-snapshot screenfarm -read-only -no-snapshot-save`, plus the flags of today (`-no-window -no-audio -no-boot-anim`, `-grpc <port> -grpc-use-token`), and a temporary folder of the screen's own as `ANDROID_TMP`. That folder holds the emulator's overlays, where its writes go, never to the template's disks or snapshot. It also holds the emulator's own `netsimd`, so screens with the snapshot's one Wi-Fi MAC address aren't on one Wi-Fi network; `-wifi-mac-address` isn't used, as it fails while more than one emulator runs. The device host removes that folder at stop, and at each start removes the folders stopped or killed emulators left. Nothing a person or agent did in one screen is in the next one.
- **A screen that didn't load the snapshot fails.** The snapshot keeps the template's boot id. If the guest's boot id after start isn't the template's, the emulator cold booted. The start fails, and the device host makes a new template before the next Android start; the old one is deleted when the last screen starting or running from it stops.
- **The firewall is set again, and the screen is live only after the check.** The rules come back with the snapshot, so the network the guest brings up is behind them from the first packet. After the load, the device host still replaces the chain as root, as ADR 0043 says, because the Mac's addresses may have changed since the template was saved. Then it waits for Wi-Fi, sets the clock (`date` as root, the Mac's time in UTC), runs `adb unroot`, and runs the check of ADR 0043. Until the check passes, the screen isn't live: no `/adb`, no input, no app install ([ADR 0037](0037-an-agent-installs-its-app-by-uploading-it-to-the-screen.md)). The boot id the 3-second watch compares against is the one read after the load.

This replaces, in ADR 0034's bullet "One emulator per screen, fresh each time", the new AVD per screen and the `-no-snapshot` cold boot. One emulator per screen and nothing carried over between runs stay. The rest of ADR 0034 and ADR 0043 stands.

## Rationale

- 46 s to about 11 s (3 to 4 s to load, about 7 s for Wi-Fi) is most of the wait a person sees before a screen is ready.
- `-read-only -no-snapshot-save` keeps ADR 0034's rule that nothing carries over, which is why ADR 0034 didn't use snapshots. Quick boot of each screen's own AVD would carry state from one run to the next.
- The device host makes the template because only it knows the emulator version, the GPU mode and the AVD settings the snapshot depends on, and it already does the same for iOS. A snapshot the self-hoster makes by hand would break, silently or at load, on the next emulator update.
- Rules in the snapshot and set again after the load, not one or the other. Rules only in the snapshot miss Mac addresses that are new since the template was saved. Rules only set after the load leave the guest's network open from the load until the host gets root. Nothing untrusted runs in that window, because the snapshot holds only what the template boot put there. But ADR 0043 doesn't rely on that for a reboot, and this shouldn't either.
- Comparing boot ids catches a load that silently fell back to a cold boot, without timing it.
- Rejected: keeping the cold boot. It works, but every screen waits about 46 s.
- Rejected: one snapshot per screen, saved at stop. It would carry what the last person typed into the next run.

## Consequences

- An Android screen is live about 11 s after start, not about 46 s. Measured end to end, with the firewall check, only on Android 12: 11 to 13 s, not 30 to 34 s.
- The first Android start after an emulator, system image or setting change takes as long as a cold boot plus the setup and the save. The device host logs that it is making the template.
- The template takes disk next to the system image: about 1.6 GB with Android 12, 750 MB of it the snapshot.
- Every screen of one template has the same `ANDROID_ID`, boot id and other identifiers the template boot made. An app that tells devices apart by them sees one device. Not measured.
- The guest clock is set from the Mac once Wi-Fi is up. Until then it shows the snapshot's time, and the screen isn't live yet.
- The GPU mode is part of the key, so changing it (#232) makes a new template.
- SPEC §10, Android screens: "boots in about half a minute to a minute" becomes the measured start, plus "the first start after an emulator or image change makes a template first, which takes a few minutes". The device host README's Android **Start** and **Stop** bullets describe the template, its key, its folder and the flags. The sentence in **Stop** about AVD directories stays for the per-screen overlay, if the emulator leaves one.
- Tests:
  - Unit tests, with the fake Mac of `android.test.ts`: the emulator gets `-snapshot screenfarm -read-only -no-snapshot-save` and an `ANDROID_TMP` that differs between two running screens. A changed key makes a new template and deletes the old one. A boot id that isn't the template's fails the start. The screen isn't live before the firewall is set again and the check passes.
  - The Android e2e test: two screens at once both reach the internet; each one's clock is within a few seconds of the Mac's; the ADR 0043 table passes on a screen started from the snapshot; a file and a setting written in one screen aren't in the next; and the template's disks and snapshot don't change while screens run.
