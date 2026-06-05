# pi-stall-watchdog

A [pi](https://github.com/badlogic/pi-mono) extension that detects a stalled LLM stream — request sent, but no tokens coming back — and automatically recovers it, so you stop babysitting hung turns and typing "continue".

## The problem

Every so often a request just hangs: the model produces nothing for minutes, you hit Esc, type "continue", and it works. pi already ships an **HTTP idle timeout**, but it can't catch this case. Providers (Anthropic, etc.) keep the connection warm with SSE `ping` frames, so a "warm but stalled" stream never looks idle at the byte level — the idle timer keeps resetting and the request hangs indefinitely.

## How it works

The watchdog ignores transport bytes and watches pi's `message_update` events instead, which only fire for real content/thinking tokens — never for pings. So "no `message_update` for the window" is a genuine semantic stall.

On a stall it calls `ctx.abort({ retryable: true })`, which routes the dead turn through pi's normal auto-retry: the turn is **regenerated in place** (governed by your `retry` settings) **without re-appending the prompt** — no duplicated message in the transcript or context.

It's careful not to kill legitimately slow turns:

- **Escalating window.** Each consecutive stall multiplies the window (default ×2: 90s → 180s → 360s), so a slow-but-alive turn gets progressively more headroom and completes. A genuinely dead stream is still aborted, just later.
- **Stand-down.** After `maxStallRetries` consecutive stalls (default 2), the watchdog stops intervening and lets the request run to completion / the HTTP idle timeout. It will never be the reason a conversation permanently fails.
- The counter resets the instant any token streams, and tool execution is never watched (tools have their own timeouts).

State is per pi process, so multiple parallel chats are isolated by construction.

## Requirements

Recovery relies on pi's **retryable abort** (`ctx.abort({ retryable: true })`) and your `retry` settings being enabled (they are by default). On a pi build without retryable-abort support the option is ignored: stalls are still detected and aborted, but you continue manually instead of auto-retrying.

## Install

```bash
pi install git:github.com/sahil-shubham/pi-stall-watchdog
```

Or for the current run only:

```bash
pi -e git:github.com/sahil-shubham/pi-stall-watchdog
```

## Configuration

Tune via environment variables:

| Variable | Default | Description |
|---|---|---|
| `PI_STALL_WATCHDOG` | `1` | Set to `0` to disable. |
| `PI_STALL_WATCHDOG_MS` | `90000` | Base silence window (ms) before a stall is declared. |
| `PI_STALL_WATCHDOG_ESCALATION` | `2` | Window multiplier per consecutive stall. |
| `PI_STALL_WATCHDOG_MAX_RETRIES` | `2` | Consecutive stalls before standing down. |

Retry count and backoff for the regeneration itself come from pi's own `retry.maxRetries` / `retry.baseDelayMs` settings.

## Development

```bash
npm install
npm test
```

## License

MIT
