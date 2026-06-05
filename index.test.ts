import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createStallWatchdog } from "./index.ts";

// Self-contained unit tests: drive the watchdog's event handlers directly with
// fake pi/ctx and fake timers. Deterministic, fast, and free of any pi runtime.

type Handler = (event: unknown, ctx: unknown) => unknown;

function makeFakePi() {
	const handlers = new Map<string, Handler>();
	const pi = {
		on: (event: string, handler: Handler) => {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	const fire = (event: string, payload: unknown, ctx: unknown) => handlers.get(event)?.(payload, ctx);
	return { pi, handlers, fire };
}

function makeFakeCtx() {
	const state = { idle: false, pending: false };
	const calls = {
		abort: [] as Array<{ retryable?: boolean } | undefined>,
		notify: [] as Array<{ message: string; level?: string }>,
	};
	const ctx = {
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pending,
		abort: (options?: { retryable?: boolean }) => {
			calls.abort.push(options);
		},
		ui: {
			notify: (message: string, level?: string) => {
				calls.notify.push({ message, level });
			},
		},
	} as unknown as ExtensionContext;
	return { ctx, state, calls };
}

describe("stall-watchdog", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const BASE = 1000;
	const opts = { stallMs: BASE, escalationFactor: 2, maxStallRetries: 2 };

	it("aborts with { retryable: true } after the base window of silence", () => {
		const { pi, fire } = makeFakePi();
		const { ctx, calls } = makeFakeCtx();
		createStallWatchdog(opts)(pi);

		fire("turn_start", { turnIndex: 0 }, ctx);
		vi.advanceTimersByTime(BASE - 1);
		expect(calls.abort).toHaveLength(0);

		vi.advanceTimersByTime(1);
		expect(calls.abort).toEqual([{ retryable: true }]);
		expect(calls.notify[0]?.level).toBe("warning");
	});

	it("does not fire when tokens keep arriving before the window", () => {
		const { pi, fire } = makeFakePi();
		const { ctx, calls } = makeFakeCtx();
		createStallWatchdog(opts)(pi);

		fire("turn_start", { turnIndex: 0 }, ctx);
		vi.advanceTimersByTime(BASE - 100);
		fire("message_update", {}, ctx);
		vi.advanceTimersByTime(BASE - 100);
		fire("message_update", {}, ctx);
		vi.advanceTimersByTime(BASE - 100);

		expect(calls.abort).toHaveLength(0);
	});

	it("catches a mid-stream stall after tokens stop", () => {
		const { pi, fire } = makeFakePi();
		const { ctx, calls } = makeFakeCtx();
		createStallWatchdog(opts)(pi);

		fire("turn_start", { turnIndex: 0 }, ctx);
		fire("message_update", {}, ctx);
		vi.advanceTimersByTime(BASE);

		expect(calls.abort).toEqual([{ retryable: true }]);
	});

	it("escalates the window on each consecutive stall, then stands down", () => {
		const { pi, fire } = makeFakePi();
		const { ctx, calls } = makeFakeCtx();
		createStallWatchdog(opts)(pi);

		fire("turn_start", { turnIndex: 0 }, ctx);
		vi.advanceTimersByTime(BASE);
		expect(calls.abort).toHaveLength(1);

		fire("turn_start", { turnIndex: 1 }, ctx);
		vi.advanceTimersByTime(BASE);
		expect(calls.abort).toHaveLength(1); // window doubled to 2*BASE
		vi.advanceTimersByTime(BASE);
		expect(calls.abort).toHaveLength(2);

		fire("turn_start", { turnIndex: 2 }, ctx);
		vi.advanceTimersByTime(BASE * 4);
		expect(calls.abort).toHaveLength(2); // cap reached -> stand down, no abort
		expect(calls.abort.every((o) => o?.retryable === true)).toBe(true);
		expect(calls.notify[calls.notify.length - 1]?.level).toBe("error");
	});

	it("escalation persists across stalls even when a turn emits a token first", () => {
		const { pi, fire } = makeFakePi();
		const { ctx, calls } = makeFakeCtx();
		createStallWatchdog(opts)(pi);

		fire("turn_start", { turnIndex: 0 }, ctx);
		vi.advanceTimersByTime(BASE); // stall 1 -> stallCount 1
		expect(calls.abort).toHaveLength(1);

		fire("turn_start", { turnIndex: 1 }, ctx);
		fire("message_update", {}, ctx); // a token blip, then silence
		vi.advanceTimersByTime(BASE); // base passed, but the escalated window is 2*BASE
		expect(calls.abort).toHaveLength(1); // a token blip must not reset escalation
		vi.advanceTimersByTime(BASE); // total 2*BASE
		expect(calls.abort).toHaveLength(2);
	});

	it("resets escalation after a turn completes successfully", () => {
		const { pi, fire } = makeFakePi();
		const { ctx, calls } = makeFakeCtx();
		createStallWatchdog(opts)(pi);

		fire("turn_start", { turnIndex: 0 }, ctx);
		vi.advanceTimersByTime(BASE); // stall 1 -> stallCount 1
		expect(calls.abort).toHaveLength(1);

		// A turn completes successfully -> escalation resets to base.
		fire("turn_start", { turnIndex: 1 }, ctx);
		fire("message_update", {}, ctx);
		fire("turn_end", { message: { role: "assistant", stopReason: "stop" } }, ctx);

		fire("turn_start", { turnIndex: 2 }, ctx);
		vi.advanceTimersByTime(BASE - 1);
		expect(calls.abort).toHaveLength(1);
		vi.advanceTimersByTime(1); // fired at the base window again
		expect(calls.abort).toHaveLength(2);
	});

	it("does not fire during tool execution", () => {
		const { pi, fire } = makeFakePi();
		const { ctx, calls } = makeFakeCtx();
		createStallWatchdog(opts)(pi);

		fire("turn_start", { turnIndex: 0 }, ctx);
		fire("message_update", {}, ctx);
		fire("tool_execution_start", { toolName: "bash" }, ctx);
		vi.advanceTimersByTime(BASE * 5);

		expect(calls.abort).toHaveLength(0);
	});

	it("does not intervene while the user is steering", () => {
		const { pi, fire } = makeFakePi();
		const { ctx, state, calls } = makeFakeCtx();
		createStallWatchdog(opts)(pi);

		fire("turn_start", { turnIndex: 0 }, ctx);
		state.pending = true;
		vi.advanceTimersByTime(BASE);

		expect(calls.abort).toHaveLength(0);
	});

	it("clears the timer on turn_end and agent_end", () => {
		const { pi, fire } = makeFakePi();
		const { ctx, calls } = makeFakeCtx();
		createStallWatchdog(opts)(pi);

		fire("turn_start", { turnIndex: 0 }, ctx);
		fire("turn_end", { message: { role: "assistant", stopReason: "aborted" } }, ctx);
		fire("agent_end", { messages: [] }, ctx);
		vi.advanceTimersByTime(BASE * 3);

		expect(calls.abort).toHaveLength(0);
	});

	it("clears the timer on session_shutdown", () => {
		const { pi, fire } = makeFakePi();
		const { ctx, calls } = makeFakeCtx();
		createStallWatchdog(opts)(pi);

		fire("turn_start", { turnIndex: 0 }, ctx);
		fire("session_shutdown", { reason: "quit" }, ctx);
		vi.advanceTimersByTime(BASE * 3);

		expect(calls.abort).toHaveLength(0);
	});

	it("registers nothing when disabled", () => {
		const { pi, handlers } = makeFakePi();
		createStallWatchdog({ enabled: false, stallMs: BASE })(pi);
		expect(handlers.size).toBe(0);
	});

	it("registers nothing when stallMs is not positive", () => {
		const { pi, handlers } = makeFakePi();
		createStallWatchdog({ stallMs: 0 })(pi);
		expect(handlers.size).toBe(0);
	});
});
