# ADR 0024: A generated API key is kept in a file and never logged

- Status: Accepted
- Date: 2026-12-10
- Issue: #106

## Context

`docker compose up -d` should be all it takes to start ScreenFarm. The API key was the one setting that worked against that. Without `SCREENFARM_API_KEY`, the server generated a key at every start and printed it once in the log ([SPEC §9](../spec/SPEC.md#9-configuration)). So:

- the key sat in `docker compose logs` in plain text, and in any log shipper that collects them;
- every restart made a new key, and clients that saved the old one got a bare `401`.

The self-hosting guide also promised "no database, no volume". Keeping a key across restarts needs some place that outlives the container.

The image runs as the non-root user `screenfarm`, with `cap_drop: ALL` and `/tmp` on a tmpfs, so the place must be writable by that user without any capability, and it can't be under `/tmp`.

## Decision

The server takes the API key from, in this order:

1. `SCREENFARM_API_KEY`, as before.
2. `SCREENFARM_API_KEY_FILE`: the path of a file holding the key, such as a Docker secret (`/run/secrets/...`) or a file other programs on the host also read. Surrounding whitespace, such as a trailing newline, is dropped.
3. Neither: the file `~/.screenfarm/api-key` (the home directory of the user running the server). If it doesn't exist, the server generates a key (32 random bytes, base64url), writes it to a temporary file with mode `0600` in a directory created with mode `0700`, and hard-links that into place. The key file so appears whole or not at all, even after a crash or two servers starting at once, and is never overwritten: a later start reads the same key.

Rules:

- Setting both `SCREENFARM_API_KEY` and `SCREENFARM_API_KEY_FILE` is an error, and the server exits.
- A key shorter than 32 characters is an error from any of the three sources. A short `~/.screenfarm/api-key` is not replaced; the error says to delete it.
- If `~/.screenfarm/api-key` can be read or written by anyone but its owner (any of the `0o077` mode bits), the server exits and says to `chmod 600` it. The mode set at creation doesn't protect a file that was created or changed by hand. `SCREENFARM_API_KEY_FILE` is not checked: Docker secrets are often mounted `0444`, and the file's permissions there are the operator's choice.
- If the generated key can't be written (home directory read-only, say), the server exits and asks for `SCREENFARM_API_KEY` or `SCREENFARM_API_KEY_FILE`.
- The key is never logged and never part of an error message. When it uses the generated key, the server logs where the key is and the command that prints it: `cat <path>`, and with Docker Compose `docker compose exec screenfarm cat /home/screenfarm/.screenfarm/api-key`.

In the image, the home directory is `/home/screenfarm`, and the Dockerfile creates `/home/screenfarm/.screenfarm` owned by `screenfarm`, mode `0700`. `docker-compose.yml` mounts a named volume, `api-key`, there. A new named volume copies the owner and mode of the directory it is mounted on, so the non-root user can write it with no capability. The volume holds only the key: no runs, no profiles, nothing else.

Outside Docker the default is the same path under the user's own home directory, such as `/home/alice/.screenfarm/api-key`.

## Rationale

- **No new setting for the path.** The home directory exists for the server's user both in the image and outside it, so one rule covers both. A `STATE_DIR`-style variable would be one more thing to set for no gain; `SCREENFARM_API_KEY_FILE` already lets anyone put the key elsewhere.
- **A named volume, not a bind mount.** It works from a copied `docker-compose.yml` in an empty directory, needs no host path, and gets the right owner on its own. A bind mount would be owned by the host user and need a `chown`.
- **A temporary file, then a hard link.** Writing the key file in place could leave it empty if the server died between creating and writing it, and every later start would refuse the short key. `link` fails if the key file exists, so it never replaces a key. Whoever can write `~/.screenfarm` can choose the key, but they are already the server's user.
- **A `SCREENFARM_API_KEY_FILE` that can't be read gives only the error code**, not the path: someone may have put the key itself in that variable.
- **Log the command, not the key.** Reading the key then needs access to the container (`docker compose exec`) or the host's volume, which already means control of the instance. Logs are often shared more widely than that.

Rejected:

- **Keep generating and logging a key at every start.** That is the problem this ADR fixes.
- **Derive the key from `TOKEN_SECRET` or a machine id.** That would only move the secret, and `TOKEN_SECRET` is random at each start too.
- **Write the key into a host file through a bind mount (`./api-key`).** Owner and permissions depend on the host, and the copied compose file would need a directory next to it.
- **Refuse to start without a key.** Starting must need no setup ([issue #106](https://github.com/seungdeok/screenfarm/issues/106)).

## Consequences

- `docker compose up -d` with no `.env` gives a key that survives `docker compose restart`, `down` and `up`, and image updates. `docker compose down -v` deletes the volume, and the next start generates a new key.
- The compose file now declares one volume, so "no volume" in the self-hosting guide is no longer true. The volume holds only the key. Runs and browser profiles still don't survive a restart ([ADR 0003](0003-in-memory-single-process-state.md)).
- A generated key used to live only in the server's memory. Now it is a file the container user can read, so a `connect_url` holder or a page that exploits the browser can read it through `file://`. That stays inside the single trust domain of [SPEC §10](../spec/SPEC.md#10-limitations): the same people can already read the server's environment, where a set key lives. §10 now names the generated key file.
- A leaked generated key now survives restarts. To rotate it, delete the key file (or `docker compose down -v`) and restart.
- No HTTP route serves files outside the viewer's own assets, so the key file is not reachable over HTTP.
- Running the server as a different user, or with a different `HOME`, uses a different key file, and so a different key.
