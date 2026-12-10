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

Not drawn: any state that hasn't ended goes to `cancelled` on `DELETE /runs/:id`, or after 10 minutes without activity. It goes to `ended_by_human` when a person ends it with the control link (`POST /runs/:id/end`). Activity is an API call with the run's admin token, or an open `connect_url` connection. The SDK long-polls while it waits, so a waiting run isn't cancelled.

`completed`, `failed`, `cancelled` and `ended_by_human` are final. The screens stop, and the run can still be read for one hour, then it is removed.

### Screen states

`pending → booting → live → released`. A screen that can't start, or whose browser exits, is `failed`, and so is its run.

## Tokens and leases

These are two different things, and keeping them apart is the core of the design ([principle 2](spec/SPEC.md#3-principles)):

- A **token** is the right to *ask* for something. It is in a link, it is signed, and it lasts 24 hours.
- A **lease** says who controls a screen *right now*: the agent, or one person.

Holding a control link doesn't mean you are in control. You have to acquire the lease first, and only one person can hold it.

### Tokens

`POST /runs` returns four kinds of links. Each carries a token with a scope:

| Link | Scope | Lets you |
|---|---|---|
| `board_url` | `run:view` | Watch every screen of the run. |
| `view_url` | `screen:view` | Watch one screen. |
| `control_url` | `screen:control` | Watch one screen, take control of it, type and click, resume the run, end the whole run. |
| `connect_url` | `run:admin` | Drive the browser with Playwright. The same token in `token` works as a Bearer token for every run call. |

![The board page of a running run: the status says "The agent is working", one screen shows a sign-in form, and "Screen" and "1 watching" are under it.](images/board.png)

Each link is one session: one person, one open page. Opening it again somewhere else moves the session there, and the older page says "This link was opened in another tab or browser". To share a run, issue each person their own link with `POST /runs/:id/links` (or the SDK's `createLink`).

Page links keep the token in the `#token=` fragment, which browsers never send to the server. `connect_url` keeps it in the `?token=` query, so `chromium.connectOverCDP(connectUrl)` and `webkit.connect(connectUrl)` work without extra headers. That is why the query should stay out of proxy logs.

Reading the run works for as long as it exists, even after it ended. Changing it needs a run that hasn't ended.

### Leases

```mermaid
stateDiagram-v2
    agent --> human: a person acquires it (lasts 10 min)
    human --> grace: their viewer socket closes or stops answering pings
    grace --> human: the same control link reconnects within 10 s
    human --> agent: release, or 10 minutes pass
    grace --> agent: 10 s pass
```

- A person acquires the lease over the viewer WebSocket (`/ws`), and it is bound to that socket. Input only counts from that socket.
- While a person holds it, or is in the 10-second grace, nobody else can take it (`lease_held`).
- If the same control link is opened in another tab, the lease moves to the newest tab, and the older tab closes.
- A lease lasts at most 10 minutes. Then control goes back to the agent even if the person isn't done.

### How they work together

1. The agent hits something only a person can do and calls `needsHuman` (`POST /runs/:id/needs-human`). The run becomes `needs_human`.
2. The script shows `control_url` to a person. They open it and press **Take control**, which acquires the lease.
3. They type and click. Input goes only to that screen, and only from their socket.
4. They press **Done**, which releases the lease. Control goes back to the agent, and once no screen of the run is held, the run becomes `running` again. `needsHuman` returns, and the script carries on.

![A control page during a takeover: the status says "The agent needs help" with the request "Enter the code", Done is the filled button next to a field for sending text, the line above the screen says typing goes to it and when control goes back to the agent, the person has typed 123456 into the page, and the line under the screen says "1 watching · You are in control".](images/control.png)

Pausing is cooperative: while the person has control, ScreenFarm doesn't block input from the agent's `connect_url` ([ADR 0004](adr/0004-cooperative-pause-for-human-takeover.md)). The SDK's `needsHuman` simply waits.
