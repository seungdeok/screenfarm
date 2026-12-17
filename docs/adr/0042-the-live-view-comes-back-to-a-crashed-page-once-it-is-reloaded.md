# ADR 0042: The live view comes back to a crashed page once it is reloaded

- Status: Accepted
- Date: 2026-12-18
- Issue: #203

## Context

[ADR 0028](0028-the-live-view-follows-the-newest-page.md) has the Chromium driver take a page out of the list the live view follows on `Target.targetCrashed`, and lists as a consequence that a crashed page leaves the list for good, even if it is reloaded.

A crashed page's target stays. The agent can reload it, and the driver's own session to it keeps working, but the live view never goes back to it. A person watching sees an older page while the agent works on the reloaded one, and their input goes to the wrong page.

Chromium sends `Inspector.targetReloadedAfterCrash` on a session once its crashed page has reloaded, if that session turned on `Inspector`.

## Decision

- On `Target.targetCrashed`, the Chromium driver keeps the page in the list and marks it crashed. The live view and input follow the newest page that isn't crashed.
- The driver turns on `Inspector` on each page's session. On `Inspector.targetReloadedAfterCrash`, the page is no longer crashed, and the live view follows the newest page again, which may be that one.
- A crash of the screen's first page still ends the screen (ADR 0028).

This replaces "`Target.targetCrashed` take[s] a page out of the list" and "A page that crashed leaves the list for good, even if it is reloaded" in ADR 0028.

## Rationale

- The live view should show the page the agent works on. A reloaded page is a page again.
- `Inspector` reports the crash and the reload without touching the page's JavaScript. The driver already turns it on for the screen's first page.
- Rejected: following a crashed page with no frames until it reloads. The person would see the last frame of a dead page and type into nothing.

## Consequences

- After a popup crashes, the live view shows the page before it, and goes back to the popup when the agent reloads it.
- Each page's session has `Inspector` on, as the first page's already had.
