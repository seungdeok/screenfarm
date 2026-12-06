# Releasing

A `v*` tag runs [`.github/workflows/release.yml`](../.github/workflows/release.yml). It builds the image once for linux/amd64 and linux/arm64, smoke-tests that archive, and pushes the same archive to `ghcr.io/seungdeok/screenfarm`. Nothing is rebuilt between the test and the push, so the published digests are the tested ones.

## Flow

1. **Version bump PR.** Set `version` in the root `package.json` (and the workspace `package.json` files that pin it), and move the CHANGELOG's `Unreleased` entries under the new version. Merge it to `main`.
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

The archive is kept as an artifact for one day, only so `publish` can push it.

## arm64

CI only smoke-tests amd64. arm64 is checked by hand on Apple Silicon for now: before tagging `v<ver>`, build the image locally (`docker build -t screenfarm:dev .`) and run `SCREENFARM_IMAGE=screenfarm:dev scripts/smoke.sh` after `npm run build`.

## Archive size

A local build of the two-platform OCI archive on 2026-11-30 was 912,523,776 bytes (870 MiB). The first CI release run (`v0.1.0-dry-run.1` on 2026-12-06, built with `--provenance=false`) produced a 914,085,508-byte artifact (872 MiB). `verify` took 3 min 42 s on `ubuntu-latest`, including the amd64 smoke test, and `publish` was skipped as a dry run should be.
