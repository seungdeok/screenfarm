# ADR 0039: An Android emulator starts its gRPC server on loopback with a token

- Status: Accepted
- Date: 2026-12-17
- Issue: #171

## Context

[ADR 0034](0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md) takes an Android screen's live picture and a person's input from the emulator's gRPC API. Its bullet "gRPC stays private" says the driver leaves gRPC at the emulator's default, loopback with a token from the discovery file, and never passes `-grpc <port>`.

The measurement for #171 (results on #90) found that this default doesn't exist for the emulator we start. Emulator 35.2.10, Android 12 `google_apis` arm64, started headless with `-no-window -no-audio -no-boot-anim -no-snapshot`:

| Started with | gRPC server | Discovery file has a token | Call with no token | Wrong token | Right token |
|---|---|---|---|---|---|
| no `-grpc` | none, nothing listening | no | | | |
| `-grpc 8564 -grpc-use-token` | `127.0.0.1:8564` only | yes, `grpc.token` | `UNAUTHENTICATED` | `UNAUTHENTICATED` | frames |

The emulator logs `Started GRPC server at 127.0.0.1:8564, security: Local, auth: +token` in the second case. ADR 0034's spike had a gRPC server on port 8554, most likely because the emulator there ran with a window, which starts gRPC by default.

## Decision

**The driver starts every emulator with `-grpc <port> -grpc-use-token`, with a port of its own per screen, and reads the token from that emulator's discovery file. It never passes `-grpc` without `-grpc-use-token`.** This replaces ADR 0034's bullet "gRPC stays private"; the rest of ADR 0034 stands.

- The port comes from the same allocation as the emulator's console and adb ports, so screens never share one.
- The driver checks the listener is on `127.0.0.1` before it counts the screen as live. On another address, it stops the screen with a reason a person can read.

## Rationale

- Without `-grpc` there is no live picture and no input, so leaving the flag out isn't an option for a headless emulator.
- `-grpc-use-token` is what makes the server refuse callers without the token, measured above. The token is in a discovery file under the user's home directory. Processes of the same user can read it, as they could reach adb already ([ADR 0034](0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)).
- Checking the listener's address costs one call at start and catches a future emulator version that changes where it binds.

## Consequences

- ADR 0034's measured rows stay as they are; this ADR only changes how the driver starts gRPC.
- Not measured: `-grpc` with `-grpc-use-token` on the Linux x86_64 emulator in the container. The PR that builds the container path checks the same table there.
