# ADR 0047: Android text goes in through an input method of our own, not the clipboard

- Status: Proposed
- Date: 2026-12-27
- Issue: #231

## Context

[ADR 0034](0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md) sends a person's `{kind: "text"}` to an Android screen as gRPC `setClipboard` and then `KEYCODE_PASTE` over adb (row 3 of its spike), because gRPC keys drop Hangul and `adb shell input text` fails on it. `packages/device-host/src/android.ts` does exactly that. The SPEC says so twice: §8, `/ws` input on an Android screen, "Text goes in through the emulator's clipboard and a paste, so any language works", and §10, Android screens, "Typing replaces the emulator's clipboard, and Android shows a 'pasted' notice." (#231 calls this SPEC §14's Android note; the SPEC has no §14, these are the two places.)

Found for #231 on an M1 Pro Mac with an Android 15 (API 35) image:

- Each paste shows Android's "pasted from your clipboard" notice over the keyboard, so the person sees a notice for every word.
- The text stays on the guest's clipboard after it is typed. A password or personal detail typed by a person can be read later by any app in the screen that reads the clipboard, and by the agent over adb.
- An input method (an `InputMethodService`) that calls `InputConnection.commitText` for text, and `deleteSurroundingText` for deleting, puts any text in the focused field with neither problem.

ADBKeyboard, the well-known input method for this, is GPL-2.0. We can't copy its code into this repo's license.

## Decision

- **The device host types text through an input method of our own, written from scratch.** A small Android app, `packages/device-host/android-ime/`: one `InputMethodService` with no keyboard view of its own, and one broadcast receiver. The receiver takes two commands, commit this text and delete this many characters before the cursor, and calls `commitText` or `deleteSurroundingText` on the current input connection. The text travels base64-encoded in the broadcast's extras, so the shell doesn't change it. The broadcast's result code says whether a field took it.
- **Only adb can send it.** The receiver requires its sender to hold a permission that the `shell` user has and apps can't get (the candidate is `android.permission.INJECT_EVENTS`, which `input` already needs), so an app in the screen can't type into another app's field through it.
- **It ships prebuilt, from source in this repo.** The APK is committed next to its source, built by a script with the SDK's `aapt2`, `d8` and `apksigner` and signed with a key committed beside it. The signature guards nothing here: the APK is installed fresh into each screen and never updated. CI rebuilds it and fails if the APK's contents, signature aside, differ from what is committed. The device host needs no Java or build tools, as today.
- **Installed per screen, before it is live.** After boot, as part of start, the device host runs `adb install`, `ime enable` and `ime set` for it, and checks that it is the current input method. If Android screens start from a snapshot (#230), this moves into the snapshot's template instead.
- **Text goes to the input method.** `{kind: "text"}` becomes `am broadcast` to the receiver. Keys stay gRPC keys. `setClipboard` and `KEYCODE_PASTE` are removed.
- **When no field takes the text, nothing is pasted.** If the broadcast says there is no input connection, or our input method isn't the current one (an agent's Appium can switch to its own), text a US keyboard has goes in as gRPC keys, and other text is dropped. The device host logs why. The clipboard is never used.

This replaces ADR 0034's bullet "`{kind: "text"}` becomes `setClipboard` with the text, then `KEYCODE_PASTE` over adb". The rest of ADR 0034 stands.

## Rationale

- The input method is how Android apps get text from a keyboard, so every field that works with a soft keyboard works with it, in any language, and nothing else in the guest sees the text.
- Written from scratch because ADBKeyboard is GPL-2.0, and what we need is two calls.
- Prebuilt and committed, not:
  - built by the device host at start: it would need a JDK and the SDK's build tools on the Mac, which the device host avoids today (it writes AVDs itself so it doesn't need `avdmanager` and Java);
  - downloaded from a release: a network fetch and a second place to trust;
  - built in CI only and not committed: a checkout couldn't run Android screens without CI's output.
- A key committed in the repo, not a key someone holds: the signature only matters for updating an installed app, which never happens here.
- No clipboard fallback. A fallback would bring back the notice and the leftover password for exactly the fields where a person can least tell what happened. Dropped text is visible: nothing appears.
- Rejected: keeping the clipboard and clearing it after each paste. The notice still shows, and the text is on the clipboard while the paste runs.

## Consequences

- Hangul and other text typed on an Android screen leave the guest's clipboard alone and show no notice.
- A field that doesn't use the input method (some games and custom views) gets only text a US keyboard has, as keys. SPEC §10 says so.
- If an agent switches the input method, the person's non-US text is dropped until it is switched back. SPEC §10 says so.
- Each start installs and selects one more app: not measured, likely a second or two. Each text input starts `am` in the guest, as `input keyevent` does today.
- The repo carries a small binary and a signing key. Changing the input method means rebuilding the APK with the script, and CI catches a forgotten rebuild.
- The input method could later take the viewer's `composition` ([ADR 0031](0031-the-screen-shows-the-letter-being-composed.md)) with `setComposingText`. Not part of this.
- SPEC §8, `/ws` input on an Android screen: "Text goes in through an input method of the device host's, so any language works; a field that doesn't take it gets only text a US keyboard has." SPEC §10, Android screens: "Typing replaces the emulator's clipboard, and Android shows a 'pasted' notice" becomes the two limits above. SPEC §11 names the input method. The device host README's Android **Input** bullet changes the same way.
- Tests:
  - Unit tests, with the fake Mac of `android.test.ts`: text becomes the broadcast with base64 text and never `setClipboard`; a result of "no field" sends US text as keys and drops the rest; a start fails if the input method isn't current.
  - CI: the APK check above.
  - The Android e2e test: `"안녕"` typed into a field arrives, the clipboard is empty afterwards (`cmd clipboard` or a reading app), no notice window is shown, Backspace deletes, and a broadcast from an ordinary app doesn't type.
