# Releasing

A `v*` tag runs [`.github/workflows/release.yml`](../.github/workflows/release.yml). It builds the image once for linux/amd64 and linux/arm64, smoke-tests that archive, and pushes the same archive to `ghcr.io/seungdeok/screenfarm`. Nothing is rebuilt between the test and the push, so the published digests are the tested ones.

## Flow

1. **Version bump PR.** Set `version` in the root `package.json` (and the workspace `package.json` files that pin it), and move the CHANGELOG's `Unreleased` entries under the new version. The release notes name the Playwright version WebKit agents must use: the same major.minor as `playwright-core` in `package-lock.json` ([ADR 0022](adr/0022-webkit-screens-through-playwright.md)). Merge it to `main`.
2. **Dry run.** Tag the merged commit and push the tag:

   ```sh
   git tag v<ver>-dry-run.1 origin/main
   git push origin v<ver>-dry-run.1
   ```

   `verify` runs and `publish` is skipped. If it fails, fix it on `main` and push `-dry-run.2`, and so on.
3. **Release.** Tag the same commit as `v<ver>` and push it. `verify` runs again, then `publish` pushes `:<ver>` and `:latest`.
4. **First release only.** GHCR creates the package as private. Set it to public under the package's settings on GitHub, so `docker compose pull` works without logging in.
5. **CHANGELOG.** Make sure the released section has its date, and start a new `Unreleased` section.

## What `verify` checks

- The tag is `v<package.json version>` or `v<version>-dry-run.<N>` (`scripts/release-tag.ts`).
- The tagged commit is on `main`.
- Typecheck, lint, build and unit tests.
- One `docker buildx build` of both platforms into an OCI archive. The amd64 image from that archive is loaded with `skopeo` and goes through the same smoke test as CI (`scripts/smoke.sh`).

## Who can release

Only repository admins can create, move or delete a `v*` tag. The `release tags` ruleset (Settings → Rules) blocks everyone else, workflows and apps included. That ruleset is what keeps a commit that isn't on `main` from being published. The "tagged commit is on `main`" step can't do that: a tagged commit brings its own `release.yml`, so the step only catches an admin tagging the wrong commit. Keep the ruleset, and keep its bypass list to admins.

The archive is kept as an artifact for one day, only so `publish` can push it.

## arm64

CI only smoke-tests amd64. arm64 is checked by hand on Apple Silicon for now: before tagging `v<ver>`, build the image locally (`docker build -t screenfarm:dev .`) and run `SCREENFARM_IMAGE=screenfarm:dev scripts/smoke.sh` after `npm run build`.

## Archive size

A local build of the two-platform OCI archive on 2026-11-30 was 912,523,776 bytes (870 MiB). The first CI release run (`v0.1.0-dry-run.1` on 2026-12-06, built with `--provenance=false`) produced a 914,085,508-byte artifact (872 MiB). `verify` took 3 min 42 s on `ubuntu-latest`, including the amd64 smoke test, and `publish` was skipped as a dry run should be.

With WebKit in the image (Playwright 1.65.2, WebKit 27.2), local builds on 2026-12-09 measured: arm64 image 1,859,134,875 bytes (1.86 GB, built natively in 1:20), amd64 image 1,862,942,000 bytes (1.86 GB, built under QEMU in 2:01), and the two-platform OCI archive 1,518,780,928 bytes (1,448 MiB, 2:57).
