/**
 * stall-watchdog
 *
 * Detects a stalled LLM stream (request sent, but no streamed tokens for a
 * window) and recovers it. This catches what the HTTP idle timeout cannot:
 * providers keep the socket warm with SSE `ping` frames, so a warm-but-stalled
 * stream never trips a byte-level idle timeout. We watch pi-level
 * `message_update` events instead, which never include transport pings, so "no
 * message_update for the window" is a genuine semantic stall.
 *
 * Recovery delegates to pi's auto-retry: `ctx.abort({ retryable: true })` ends
 * the stalled turn and regenerates it in place (governed by the `retry`
 * settings) without re-appending the user prompt. So retry count and backoff
 * come from `retry.maxRetries` / `retry.baseDelayMs`, not from here.
 *
 * Avoiding false-positive cascades: the only false-positive window is the gap to
 * the first token (once tokens flow, each one resets the timer). A legitimately
 * slow turn that we misjudge would otherwise be aborted, retried, misjudged
 * again, and so on until retries exhaust. Two mechanisms prevent that:
 *   - Escalating window: each consecutive stall multiplies the window by
 *     `escalationFactor`, so a slow-but-alive turn gets progressively more
 *     headroom and completes; a genuinely dead stream is still aborted, later.
 *   - Stand-down: after `maxStallRetries` consecutive stalls the watchdog stops
 *     intervening for that request and lets it run to completion / the HTTP idle
 *     timeout. The watchdog must never be the reason a conversation permanently
 *     fails. The escalation counter resets only when a turn actually completes
 *     (not on a single token — a blip before another stall is not proof the
 *     turn is healthy).
 *
 * State is per pi process; parallel chats run in separate processes and are
 * isolated by construction. The timer is cleared on session_shutdown so a
 * torn-down session can't fire into its replacement.
 *
 * Default export is configured from the environment:
 *   PI_STALL_WATCHDOG=0              disable entirely
 *   PI_STALL_WATCHDOG_MS=90000       base silence window before a stall
 *   PI_STALL_WATCHDOG_ESCALATION=2   window multiplier per consecutive stall
 *   PI_STALL_WATCHDOG_MAX_RETRIES=2  consecutive stalls before standing down
 *
 * `createStallWatchdog(options)` is exported for tests and explicit wiring.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface StallWatchdogOptions {
	/** When false, the extension registers nothing. Default true. */
	enabled?: boolean;
	/** Base silence window (ms) with no streamed tokens before a stall is declared. Default 90000. */
	stallMs?: number;
	/** Multiplier applied to the window per consecutive stall. Default 2. */
	escalationFactor?: number;
	/** Consecutive stalls before standing down and letting the request run. Default 2. */
	maxStallRetries?: number;
}

export function createStallWatchdog(options: StallWatchdogOptions = {}): (pi: ExtensionAPI) => void {
	const enabled = options.enabled ?? true;
	const baseMs = options.stallMs ?? 90_000;
	const escalation = Number.isFinite(options.escalationFactor) ? (options.escalationFactor as number) : 2;
	const maxStallRetries = options.maxStallRetries ?? 2;

	return function stallWatchdog(pi: ExtensionAPI): void {
		if (!enabled || !Number.isFinite(baseMs) || baseMs <= 0) {
			return;
		}

		let timer: ReturnType<typeof setTimeout> | undefined;
		let currentCtx: ExtensionContext | undefined;
		// Consecutive stalls since the last streamed token (drives escalation +
		// stand-down). Persists across the retry turns of one logical request.
		let stallCount = 0;
		let armed = false;

		const windowFor = (count: number): number => baseMs * Math.max(escalation, 1) ** count;

		const clearTimer = (): void => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
			armed = false;
		};

		const arm = (): void => {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			armed = true;
			timer = setTimeout(onStall, windowFor(stallCount));
		};

		const onStall = (): void => {
			const waitedMs = windowFor(stallCount);
			timer = undefined;
			armed = false;
			const ctx = currentCtx;
			// Nothing to do if the agent already settled or the user is steering.
			if (!ctx || ctx.isIdle() || ctx.hasPendingMessages()) {
				return;
			}

			const waited = Math.round(waitedMs / 1000);

			if (stallCount >= maxStallRetries) {
				// Stand down: stop intervening so a slow-but-alive turn can finish.
				ctx.ui.notify(
					`stall-watchdog: still no output after ${maxStallRetries} retries; standing down, letting it run. Press Esc to abort.`,
					"error",
				);
				return;
			}

			stallCount++;
			const nextWindow = Math.round(windowFor(stallCount) / 1000);
			ctx.ui.notify(
				`stall-watchdog: no new output for ${waited}s, retry ${stallCount}/${maxStallRetries} (next window ${nextWindow}s)`,
				"warning",
			);
			// Delegate recovery to pi's retry loop: regenerate in place, no duplicate prompt.
			ctx.abort({ retryable: true });
		};

		pi.on("turn_start", (_event, ctx) => {
			currentCtx = ctx;
			arm();
		});

		// A streamed token re-arms the window to catch a mid-stream stall, but does
		// NOT reset escalation: a blip before another stall is not proof of health.
		pi.on("message_update", (_event, ctx) => {
			currentCtx = ctx;
			if (armed) {
				arm();
			}
		});

		// Tool execution is a separate phase with its own timeouts; stop guarding.
		pi.on("tool_execution_start", (_event, ctx) => {
			currentCtx = ctx;
			clearTimer();
		});

		pi.on("turn_end", (event, ctx) => {
			currentCtx = ctx;
			// A turn that actually completed (not aborted/errored) is proof of life:
			// reset escalation so the next stall starts from the base window again.
			const message = event.message;
			if (message.role === "assistant" && (message.stopReason === "stop" || message.stopReason === "toolUse")) {
				stallCount = 0;
			}
			clearTimer();
		});

		pi.on("agent_end", (_event, ctx) => {
			currentCtx = ctx;
			clearTimer();
		});

		pi.on("session_shutdown", () => {
			clearTimer();
			currentCtx = undefined;
			stallCount = 0;
		});
	};
}

export default createStallWatchdog({
	enabled: process.env.PI_STALL_WATCHDOG !== "0",
	stallMs: Number(process.env.PI_STALL_WATCHDOG_MS ?? 90_000),
	escalationFactor: Number(process.env.PI_STALL_WATCHDOG_ESCALATION ?? 2),
	maxStallRetries: Number(process.env.PI_STALL_WATCHDOG_MAX_RETRIES ?? 2),
});
