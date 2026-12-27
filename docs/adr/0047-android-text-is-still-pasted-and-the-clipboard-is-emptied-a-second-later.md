# ADR 0047: Android text is still pasted, and the clipboard is emptied a second later

- Status: Accepted
- Date: 2026-12-27
- Issue: #231

## Context

[ADR 0034](0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md) sends a person's `{kind: "text"}` to an Android screen as gRPC `setClipboard` and then `KEYCODE_PASTE` over adb, because gRPC keys drop Hangul and `adb shell input text` fails on it. That has two costs:

- Android shows a "pasted from your clipboard" notice for each paste.
- The text stays on the guest's clipboard afterwards. A password or personal detail a person typed can be read later by any app in the screen that reads the clipboard, and by the agent over adb.

The first draft of this ADR proposed an input method of our own (an `InputMethodService` that commits text through a broadcast from adb). It removes both costs, but it puts a signed APK and its signing key in the repo and one more app in every screen. Every other way in without the clipboard also needs an app in the guest: an accessibility service or UiAutomator's `setText`. The images' own keyboard has no Hangul, so keys can't type it either.

Measured for #231 on an M1 Pro with the Android 12 image (`android-32;google_apis`), typing into a WebView field:

- `adb shell input keyevent 279` returns before the app has read the clipboard. Emptying the clipboard right after it returns left the field empty.
- Emptying it a fixed time after the paste, 15 words each, typed one at a time and checked after each: 50 ms lost 7 of them, 150 ms lost 3, 300 ms lost none.

## Decision

- **Text is still pasted** as ADR 0034 says: gRPC `setClipboard` with the text, then `KEYCODE_PASTE` over adb.
- **The clipboard is emptied 1 second after the paste**, with gRPC `setClipboard("")`, also when the paste failed.
- **More text within that second cancels the pending clear.** Its own paste replaces the clipboard, and its own clear comes a second after it. A clear already sent is waited for before the next text goes on the clipboard, so it can't empty the next paste.
- The emptying doesn't hold up other input: the device host answers the text input once the paste is sent, as before.

This adds to ADR 0034's bullet "`{kind: "text"}` becomes `setClipboard` with the text, then `KEYCODE_PASTE` over adb". The rest of ADR 0034 stands.

## Rationale

- It closes the larger cost, typed text left on the clipboard for good, with no app, APK or key in the repo.
- 1 second, not 300 ms: 150 ms still lost a fifth of the words, so 300 ms is close to the edge, and a busy Mac reads later. The second costs nothing a person sees, because the next text cancels the clear instead of waiting for it.
- Rejected: an input method of our own. It also removes the notice, but it brings a signed APK and key into the repo, an install in every screen, and a CI check that the APK matches its source. The notice alone isn't worth that now.
- Rejected: emptying the clipboard as soon as `input` returns. Measured above: the paste reads an empty clipboard.

## Consequences

- Typed text is on the guest's clipboard for about a second after each paste, then gone. An app that reads the clipboard in that second still sees it.
- Android still shows its "pasted" notice for each paste.
- Each paste costs one more gRPC call, a second later.
- SPEC §10, Android screens: "Typing replaces the emulator's clipboard, and Android shows a 'pasted' notice" becomes "Typing goes through the emulator's clipboard, which is emptied a second later, and Android shows a 'pasted' notice." The device host README's Android **Input** bullet says the same.
- Tests:
  - Unit tests, with the fake Mac of `android.test.ts`: the clipboard holds the text while the paste runs and is emptied a second later; more text within the second cancels the clear; a failed paste is emptied too.
  - The Android e2e test: after typing, a paste of the test's own over adb adds nothing to the field.
