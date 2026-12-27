# Concepts

A Korean version is in [concepts.ko.md](concepts.ko.md).

This page explains the ideas behind the API. The precise rules are in the [spec](spec/SPEC.md#5-concepts); where this page and the spec differ, the spec wins.

## Run, screen, pool

- A **run** is one job for one agent. Your script creates it with `POST /runs` and ends it with `complete` or `cancel`.
- A **screen** is one browser that belongs to a run. In v0.1 a screen is a headless Chromium, or a headless WebKit (the engine inside Safari) if the server allows WebKit. A run can have several.
- A **pool** is where screens run. It has a capacity, such as `{web_slot: 4}`. The server has two pools: `web`, with `MAX_WEB_SCREENS` slots for Chromium screens, and `webkit`, with `MAX_WEBKIT_SCREENS` slots for WebKit screens. The `webkit` pool exists only when `MAX_WEBKIT_SCREENS` is above 0. A run starts only when all its screens fit at once; until then it waits in a queue ([scheduling](spec/SPEC.md#6-scheduling)).

The agent is your own process. It connects to a screen from outside, through the screen's `connect_url`: with Playwright or any CDP client for a Chromium screen, and with Playwright's `webkit.connect` for a WebKit screen. It never runs inside ScreenFarm.

### Run states

```mermaid
stateDiagram-v2
    [*] --> queued: POST /runs
    queued --> reserving: part of what it needs is held
    queued --> booting: everything is held
    reserving --> booting: everything is held
    reserving --> queued: 60 s without the rest
    booting --> running: every screen is live
    running --> needs_human: the agent asks for a person
    needs_human --> running: no screen is held any more, or resume
    running --> completed: complete
    needs_human --> completed: complete
    booting --> failed: a screen fails or its browser exits
    running --> failed
    needs_human --> failed
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
    ended_by_human --> [*]
```

Not drawn: any state that hasn't ended goes to `cancelled` on `DELETE /runs/:id`, or after 10 minutes without activity. It goes to `ended_by_human` when a person ends it with the **End the run** button on the control page (`POST /runs/:id/end`). Activity is an API call with the run's admin token, an open `connect_url` connection, or an open control page, which counts for 30 minutes after the person's last input. The SDK long-polls while it waits, so a waiting run isn't cancelled.

`completed`, `failed`, `cancelled` and `ended_by_human` are final. The screens stop, and the run can still be read for one hour by default (`RUN_RETENTION_MINUTES`), then it is removed.

### Screen states

`pending → booting → live → released`. A screen that can't start, or whose browser exits, is `failed`, and so is its run.

## Tokens and leases

These are two different things, and keeping them apart is the core of the design ([principle 2](spec/SPEC.md#3-principles)):

- A **token** is the right to *ask* for something. It is in a link, it is signed, and it lasts 24 hours.
- A **lease** says who works on a screen *right now*: the agent, or a person.

### Tokens

`POST /runs` returns two kinds of links. Each carries a token with a scope:

| Link | Scope | Lets you |
|---|---|---|
| `control_url` | `screen:control` | See one screen and work on it, and end the whole run. |
| `connect_url` | `run:admin` | Drive the browser with Playwright. The same token in `token` works as a Bearer token for every run call, `resume` included. |

There are no watch-only links ([ADR 0029](adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md)).

One person at a time has a screen open. Anyone else who opens a link to it is told who has it and sees nothing, until that person's page has been closed for 10 seconds. Each link is also one session: opening it again somewhere else moves the session there, and the older page says "This link was opened in another tab or browser". To hand a screen to several people in turn, issue each one a named link with `POST /runs/:id/links` (or the SDK's `createLink`).

Page links keep the token in the `#token=` fragment, which browsers never send to the server. `connect_url` keeps it in the `?token=` query, so `chromium.connectOverCDP(connectUrl)` and `webkit.connect(connectUrl)` work without extra headers. That is why the query should stay out of proxy logs.

Reading the run works for as long as it exists, even after it ended. Changing it needs a run that hasn't ended.

### Leases

```mermaid
stateDiagram-v2
    agent --> human: the person on the control page clicks or types
    human --> agent: the program calls resume
```

- There are no buttons. The person's first input switches the screen to them; a `running` run becomes `needs_human`.
- Only the program gives the screen back, with `resume` (for example when someone gives a chat bot a new instruction). Closing the page doesn't.
- There is no time limit on the person.

### How they work together

1. The agent hits something only a person can do and calls `needsHuman` (`POST /runs/:id/needs-human`). The run becomes `needs_human`.
2. The script shows `control_url` to a person. They open it and type or click on the screen. The page says a person is working.
3. Input goes only to that screen, and only from their page.
4. When they are done, they tell the agent to carry on, and the program calls `resume`. The run becomes `running` again, `needsHuman` returns, and the script carries on.

A person can also step in while the agent works, without being asked: their first input pauses the run the same way.

Pausing is cooperative: while a person works, ScreenFarm doesn't block input from the agent's `connect_url` ([ADR 0004](adr/0004-cooperative-pause-for-human-takeover.md)). The SDK's `needsHuman` simply waits, and an agent that takes many steps calls `waitUntilRunning` before each one.
