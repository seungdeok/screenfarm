# ADR 0031: The screen shows the letter an IME is composing

- Status: Accepted
- Date: 2026-12-10
- Issue: #124

## Context

Since #104 the control page sends IME text (Korean, Japanese, Chinese) only when a letter is finished: on the next letter, a space or Enter. While a letter is being composed the person sees nothing on the screen, which looks like lag and hides typos.

The `/ws` input kinds are `mouse`, `wheel`, `key` and `text`. None of them can show text that isn't final yet. Chromium has `Input.imeSetComposition` for that. The WebKit driver goes through Playwright ([ADR 0022](0022-webkit-screens-through-playwright.md)), which has no IME call; it can insert text and press keys.

## Decision

**A new input kind, `{kind: "composition", text}`, carries the text being composed.** The control page sends it on every `compositionupdate`. On `compositionend` it sends the finished text as `{kind: "text"}`, as before, or `{kind: "composition", text: ""}` when the letter was erased.

- **Chromium.** `composition` is `Input.imeSetComposition` with the caret after the text. The page sees a real composition (underlined, with composition events), and the `text` that follows (`Input.insertText`) replaces it. `""` cancels it.
- **WebKit.** `composition` inserts the text over the current selection and selects it again with Shift+ArrowLeft, one press per letter. The next composition or the finished `text` replaces the selection, and `""` deletes it. The page sees ordinary text input and Shift+ArrowLeft keys, not composition events, and the composed letter shows as selected.
- **`text` is at most 256 UTF-16 code units.** A longer one gets `bad_message`. Compositions are a few letters, and on WebKit each letter is a key press, so an unbounded one could hold the screen's input for minutes.
- **A click on the screen during a composition finishes it first.** The control page blurs and refocuses its text box, so the IME commits and the finished letter goes out before the click. Otherwise the screen ends its composition at the click and the letter is lost or typed twice.

## Rationale

- **A viewer overlay** (the composed letter drawn over the screen at the caret) needs no protocol change, but the viewer doesn't know where the remote caret is, and the person would still see the field change only at the end. Sending the composition shows it where it is typed, as in a local browser, on both drivers, so there is no overlay at all.
- **Sending each keystroke** (the jamo) and letting the remote page compose doesn't work: the screen's browser has no IME, which is why #104 sends text.
- **WebKit through Playwright internals** (a private protocol session) would break with Playwright updates. The selection trick uses only public Playwright calls.
- **Tracking the composition length in the WebKit driver** (Backspace over the old text) would need state per screen and would send Backspace to the page. Selecting the composed text needs no state: whatever is selected is replaced, which is also what an IME does with a selection.

## Consequences

- While a person composes, the screen shows the letter the way it will look, and a finished word holds each letter once.
- Each `compositionupdate` is one input, which counts against the 32 in flight ([ADR 0021](0021-at-most-32-inputs-in-flight-per-screen.md)). Typing speed is far below that.
- On WebKit a page that reacts to Shift+ArrowLeft or to selection changes sees them while a person composes. A field that rewrites its value on every input may lose the selection, and the composed letter then stays as typed text.
- A composition on WebKit selects whole letters (graphemes). A page whose caret moves differently, such as in right-to-left text, may select the wrong text.
- An agent can't send `composition`: it is a `/ws` input, which only control links use.

### SPEC changes

- §8 `/ws` messages: add `{kind: "composition", text}`, with its 256-unit limit, to the input events.
