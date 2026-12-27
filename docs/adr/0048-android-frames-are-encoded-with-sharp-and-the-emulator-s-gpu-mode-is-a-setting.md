# ADR 0048: Android frames are encoded with sharp, and the emulator's GPU mode is a setting

- Status: Accepted
- Date: 2026-12-27
- Issue: #232

## Context

[ADR 0034](0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md) takes an Android screen's picture from gRPC `streamScreenshot` (59.6 fps at 540×1200 in its spike) and encodes it to JPEG on the device host. Its spike measured `jpeg-js` at 25.5 ms a frame and noted "a native encoder would be faster; not measured". The device host today encodes with `jpeg-js` (quality 60) on a worker thread per screen, at least 33 ms apart (`FRAME_MS`), and starts the emulator without `-gpu`, so it picks its own default.

Measured for #232 on an M1 Pro Mac with an Android 15 (API 35) image, at 540×1200:

| | Result |
|---|---|
| `jpeg-js`, as today | about 33 ms a frame; 14 to 24 fps on a screen that changes all the time |
| `sharp` | 3.3 ms a frame |
| The emulator's default GPU without a window (software) | 28 fps in animations |
| `-gpu host` | 59.9 fps |

With `-gpu host`, API 35 warns that hardware GLES on macOS is deprecated.

So two things hold the picture under 30 fps: the encoder and the emulator's software rendering. `FRAME_MS` caps it at 30 fps on top.

Not measured: the emulator's and the device host's CPU per screen in each mode, `sharp`'s install size, and `-gpu host` with several screens at once.

## Decision

- **The device host encodes Android frames with `sharp`**, pinned to an exact version like its other dependencies, at quality 60. `sharp` runs on libuv's thread pool, so the worker thread (`jpeg-worker.ts`) and `jpeg-js` go away. One frame per screen is encoded at a time, and a newer frame still replaces the waiting one (ADR 0034). `FRAME_MS` becomes 16.
- **`ANDROID_GPU` on the device host: `software` (the default) or `host`.** The device host always passes `-gpu`: `swiftshader_indirect` for `software`, `host` for `host`, so an emulator update can't change the mode by changing its own default. Another value stops the device host at start with a reason. The device host's start line says which mode Android screens run in, and with `host`, that the emulator deprecates it on macOS from API 35.

The rest of ADR 0034 stands.

## Rationale

- `sharp` is ten times faster than `jpeg-js` here, which leaves room for 60 fps. At 60 fps it takes about 20% of a core per watched screen (3.3 ms × 60), where `jpeg-js` would need two cores and can't get there.
- `sharp` is a native dependency, but it ships prebuilt for macOS arm64 and for Linux x64 and arm64 as optional packages, so installing it needs no compiler. That covers the device host (Apple Silicon only) and the Docker image, if the container path later wants it. It is Apache-2.0. The libvips it bundles is LGPL-3.0, as a shared library that can be replaced.
- Rejected: `ffmpeg` as one long-running encoder per screen, taking raw RGB on stdin. The device host already needs `ffmpeg` for iOS, so it adds no npm dependency. But it isn't measured, a Mac with only Android screens doesn't need `ffmpeg` today, and a process per screen is one more thing to stop. It is the option to measure if `sharp` is turned down.
- Rejected: a smaller frame or a lower quality. It trades the picture for speed, and the GPU still holds it at 28 fps.
- The default stays `software` because `host` is deprecated on macOS from API 35: a later emulator may drop it, and then no Android screen starts. As a setting, someone who wants 60 fps turns it on and knows what to undo.

## Consequences

- With `ANDROID_GPU=host`, an animated Android screen should reach about 60 fps. With the default, about 28 fps, now limited by the emulator, not the encoder. Measured when built, on the Android 12 image of an M1 Pro: 57.6 and 59.4 fps with `host`, and 35.6 and 35.8 fps with the default, up from about 21 with `jpeg-js`. The device host's and the emulator's CPU per screen in each mode are still not measured.
- `npm ci` installs `sharp` and its platform packages for everyone who works on the repo, not only on Macs. A platform without a prebuilt package can't run the device host's tests. The server image copies every workspace's runtime dependencies, so it carries `sharp` and its Linux libvips too, about 20 MB on a 1.86 GB image, unused there.
- Watching Android screens costs less CPU on the device host. What `-gpu host` does to the emulator's CPU and to the Mac's GPU with several screens isn't known yet.
- If Android screens start from a snapshot (#230), the GPU mode is part of the snapshot, so changing `ANDROID_GPU` makes a new one.
- SPEC §11: "frames encoded to JPEG by `jpeg-js`" becomes "by `sharp`". The device host README gets `ANDROID_GPU` in its table, and its Android **Frames** bullet gets `sharp`, the 16 ms gap and the measured frame rates of both modes. Nothing in SPEC §9 changes: like `IOS_DEVICE`, this is a device host setting.
- Tests:
  - Unit tests, with the fake Mac of `android.test.ts`: the emulator gets `-gpu swiftshader_indirect` by default and `-gpu host` with `ANDROID_GPU=host`; another value fails at start; an RGB888 frame becomes a JPEG of the same size; a frame that arrives during an encode replaces the waiting one.
  - The Android e2e test, on a Mac: frames a second on an animated page in each mode, written into the README.
