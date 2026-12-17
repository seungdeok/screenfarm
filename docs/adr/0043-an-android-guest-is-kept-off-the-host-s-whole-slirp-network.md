# ADR 0043: An Android guest is kept off the host's whole slirp network

- Status: Accepted
- Date: 2026-12-17
- Issue: #172

## Context

[ADR 0034](0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md) keeps apps in an Android screen away from the host's loopback with one guest firewall rule, `iptables -I OUTPUT -d 10.0.2.2 -j REJECT`, because 10.0.2.2 is the host's `127.0.0.1` as the guest sees it. On a Mac it adds a `REJECT` for each of the Mac's own IP addresses. The rule is set again after a guest reboot, "before the screen counts as live again".

While building #172 we measured the guest's networks on an Apple Silicon Mac with Emulator 35.2.10 and an Android 12 (API 32) `google_apis` arm64 image. The emulator listens for its console and adb on both the Mac's `127.0.0.1` and `[::1]` (`lsof`). The guest has `10.0.2.15/24` and `fec0::/64` addresses. From `adb shell` (uid `shell`), with `REJECT` rules for only 10.0.2.2 and `fec0::2` in place, `nc -w 2 <address> <port>`:

| Address | The emulator's adb port | Other ports |
|---|---|---|
| `10.0.2.2` | refused (the rule) | |
| `10.0.2.3`, the DNS | timeout | TCP 53 connects |
| `10.0.2.4`, `10.0.2.9` | timeout | |
| `fec0::2` | **connected** without its rule | |
| `fec0::3`, the IPv6 DNS | **connected** | the console port answers `Android Console: Authentication required`; port 1 is refused, so it is the Mac's `::1` |
| `fec0::9` | timeout | |

So two IPv6 addresses lead to the Mac's `::1`, where every emulator's adb listens with no auth, and a rule per address would miss whatever the next emulator version adds. Other addresses of 10.0.2.0/24 didn't answer here, but nothing in them is meant for apps either.

Then, on the same image:

- With `fec0::/64` rejected whole, including `fec0::3`, `ping -c 1 example.com` still resolves the name: the guest's resolver uses `10.0.2.3`.
- `fe80::2`, the emulator's router as the guest sees it on `eth0` and `wlan0`, answers a ping on `wlan0`, but a TCP connection to it from `eth0` or `wlan0` gets "No route to host", on the adb and console ports alike. So it doesn't lead to the Mac, and the rules leave link-local addresses alone.
- `iptables-restore` and `ip6tables-restore` are there (links to the `iptables` multi-call binary) and take `-w --noflush`. With `--noflush`, a `:screenfarm - [0:0]` line empties that one chain and the rest of the table stays.

The guest's network comes up during its boot, before the host can run `adb root`, so after a guest reboot the rules can't be back before apps could use the network.

ADR 0034 also puts each screen's AVD under `DATA_DIR`. The device host has no `DATA_DIR`.

## Decision

- **The guest firewall rejects the emulator's whole networks**, `10.0.2.0/24` and `fec0::/64`, except IPv4 DNS (UDP and TCP port 53) to `10.0.2.3` to `10.0.2.6`, and except the guest's own traffic (`! -o lo`). On the Mac it also rejects each of the Mac's own addresses, IPv4 and IPv6, but not link-local ones, which the guest can't reach through the emulator's NAT. The rules live in their own chain, `screenfarm`. As root (`adb root`, then `adb unroot`), one `iptables-restore -w --noflush` per table replaces the chain at once and moves the jump to it to the top of `OUTPUT`, so no packet ever sees half a chain.
- **The screen goes live only after a check.** Once the rules are set, the device host tries from the guest, without root, whether `10.0.2.2`, `fec0::2` or `fec0::3` reaches the emulator's console port, and, as a control, whether TCP `10.0.2.3:53`, which the rules let through, connects. Only if the control connects and none of the others does is the screen live; a check whose control doesn't connect tells nothing. Right after boot the control can take a few seconds to connect, so at start the check runs again until it does, for up to 20 seconds.
- **The check runs every 3 seconds, and fails closed.** Each time, the device host reads the guest's boot id and runs the check again.
  - A different boot id stops the screen: the emulator restarted. ADR 0034 asks for the rule to be set again "before the screen counts as live again", but the guest's network is up before the host can act, so that can't be met.
  - The guest reaching the Mac stops the screen.
  - Two checks in a row that fail or don't answer stop the screen.
  - A change in the Mac's own addresses stops the screen: its rules don't cover the new ones.
  - The server gets a fixed reason; the details go to the device host's log.
- **Root in the guest defeats this.** Once anything has root in the guest, the agent's `adb root` among them, it can drop the rules or answer the check, and the check sees a hole only after it opened, if at all. Against a rooted guest the boundary is the one ADR 0034 names: the Mac, kept for ScreenFarm.
- **The device host keeps each AVD in its own directory in the system's temporary folder**, as it has no `DATA_DIR`. At start, it removes AVD directories there that no running emulator uses and that are older than 2 minutes, left by a device host that didn't stop its screens.

The rest of ADR 0034 stands.

## Rationale

- Rejecting the subnets closes the two IPv6 holes measured here and any address of these networks a later emulator version starts forwarding. Apps need nothing in them but DNS, and IPv4 DNS is enough.
- Turning IPv6 off in the guest would close the IPv6 side too, but would change the network apps see. Rules change only what the IPv4 rule already changes.
- The check is an ordinary connection from the guest, so it tests what an app could do, not the rule list.
- Stopping on a reboot, a hole or new Mac addresses, instead of mending the rules and going on, means a screen is never live after a moment in which its apps could have reached the Mac.
- An AVD directory is about 800 MB. Sweeping at start keeps a crashed device host from filling the disk.

## Consequences

- An Android screen's apps reach neither the Mac's IPv4 nor its IPv6 loopback, nor services on the Mac's own addresses, while nothing in the guest has root. The e2e test checks `10.0.2.2`, `10.0.2.9`, `fec0::2`, `fec0::3`, `fec0::9`, `fe80::2` on `eth0` and `wlan0`, and `10.0.2.3` against the emulator's adb port, each of the Mac's addresses against a listener on every interface, and that names still resolve.
- An app that reboots the guest, a slow guest that misses two checks, or a change in the Mac's addresses (joining another network, say) ends the screen.
- Each check runs two `adb shell` commands per screen every 3 seconds, and the control needs the emulator's DNS to take TCP connections.
- Not measured: the networks of the Linux x86_64 emulator in the container. The PR that builds the container path checks the same table there.
