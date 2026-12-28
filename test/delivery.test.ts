/**
 * The per-channel delivery worker (spec §8.6): one in-flight send per
 * channel, the retry ladder (1 s / 5 s / 30 s then failed), the error
 * classification mapping, the chat-gone dead-marking, and the 60 s send
 * timeout (Review Focus 2 — a hung adapter call classifies transient
 * and never wedges the worker).
 *
 * Tests own their literals; timers are a virtual clock the tests step.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import type {
	ChannelContribution,
	ChatRef,
	OutboundMessage,
	SendReceipt,
} from "@sigrun/sigrun/extension";
import { Ledger } from "../src/state/ledger.js";
import { DeliveryWorker } from "../src/outbound/delivery.js";
import { BindingStore, bindingKey } from "../src/state/bindings.js";

const CHAT: ChatRef = { chatId: "100000001", chatType: "dm" };
const KEY = bindingKey("loop", CHAT);

const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
	for (const teardown of cleanups.splice(0)) await teardown();
});

function silentLog(): import("../src/log.js").EngineLog {
	return {
		info: () => {},
		warn: () => {},
		error: () => {},
		debug: () => {},
		once: () => {},
	};
}

/** One send recorded by the fake adapter. */
interface SentMessage {
	readonly text: string;
	readonly files?: OutboundMessage["files"];
}

/** The fake channel adapter: recordable sends, fail modes, hangs. */
interface FakeChannel extends ChannelContribution {
	readonly sent: readonly SentMessage[];
	/** Fail every send with an error classified as `kind`. */
	failWith(kind: "transient" | "permanent" | "chat_gone"): void;
	/** Make the next send never resolve (the 60 s timeout case). */
	hangNext(): void;
}

function fakeChannel(over: Partial<ChannelContribution> = {}): FakeChannel {
	const state = {
		sent: [] as SentMessage[],
		pending: undefined as "transient" | "permanent" | "chat_gone" | undefined,
		hang: false,
	};
	const adapter: FakeChannel = {
		id: "loop",
		label: "Loop",
		capabilities: {
			chatTypes: ["dm"],
			maxMessageLength: 200,
			format: "markdown",
		},
		configured: () => ({ status: "ready" as const }),
		start: async () => {},
		send: async (message: OutboundMessage): Promise<SendReceipt> => {
			if (state.hang) {
				state.hang = false;
				await new Promise<never>(() => {});
			}
			if (state.pending !== undefined) {
				const kind = state.pending;
				state.pending = undefined;
				const error = new Error(`loop: ${kind} failure`);
				// The error carries the classification the engine reads.
				(error as { kind?: string }).kind = kind;
				throw error;
			}
			state.sent.push({ text: message.text, files: message.files });
			return { messageIds: [`loop-${state.sent.length}`] };
		},
		classifyError: (error: unknown): "transient" | "permanent" | "chat_gone" => {
			const kind = (error as { kind?: string }).kind;
			return kind === "permanent" || kind === "chat_gone" ? kind : "transient";
		},
		failWith: (kind) => {
			state.pending = kind;
		},
		hangNext: () => {
			state.hang = true;
		},
		sent: state.sent,
		...over,
	};
	return adapter;
}

/**
 * The settle loop's cap. Generous on purpose: it exists so a genuine hang
 * fails as a test timeout rather than spinning forever. It is NOT a budget
 * the real fs writes must fit inside — that assumption is what made this
 * flaky. {@link SETTLE_QUIET_MS} is the actual criterion.
 */
const SETTLE_MAX_HOPS = 5_000;

/**
 * How long the timer set must stay unchanged before a settle is considered
 * complete. A queued `JsonFile.update` is a real read + write; on a loaded
 * runner that can take tens of milliseconds, and a shorter grace would
 * declare quiescence while it is still in flight.
 */
const SETTLE_QUIET_MS = 25;

/** The virtual clock: tests step time, timers fire in order. */
function virtualClock(): {
	now(): number;
	advance(ms: number): Promise<void>;
	setTimer(fn: () => void, ms: number): () => void;
	/**
	 * The predicate a settle waits on: true when the delivery worker holds no
	 * in-flight loop and no in-flight send. Wired once the rig has built the
	 * worker; absent, a settle falls back to timer-set stability alone.
	 */
	setIdle(predicate: () => boolean): void;
} {
	let current = 0;
	let idle: (() => boolean) | undefined;
	const timers: { readonly at: number; fire(): void }[] = [];
	const setTimer = (fn: () => void, ms: number): (() => void) => {
		const timer = { at: current + ms, fire: fn };
		timers.push(timer);
		return () => {
			const index = timers.indexOf(timer);
			if (index !== -1) timers.splice(index, 1);
		};
	};
	// The ledger's marks ride REAL fs writes (JsonFile's atomic staging), so
	// a settle must let the queued read → mutate → write chains land before the
	// clock is stepped again. Timers NEVER fire during a settle (this clock
	// owns them).
	//
	// WHY NOT A HOP COUNT. This used to run a fixed 25 macrotask hops and
	// assume that covered the disk writes. It did on a developer's local disk
	// and occasionally did not on a loaded CI runner, where the queued write
	// resolved after the budget ran out: `advance()` then scanned a timer set
	// that no longer described the pending work, ended with the send unstarted,
	// and `sent` was empty. It never reproduced locally because local writes
	// always beat 25 hops.
	//
	// The honest criterion is the WORKER's own state, which the rig hands back
	// (`idle`): a settle is done when the worker holds no in-flight loop and
	// no in-flight send, and the timer set has stopped changing. A queued write
	// resolving late keeps `busy`/`inFlight` set, so the settle keeps waiting
	// instead of guessing.
	const settle = async (): Promise<void> => {
		let quietSince: number | undefined;
		let lastTimers = -1;
		for (let hop = 0; hop < SETTLE_MAX_HOPS; hop++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
			// Quiescent when the worker holds nothing in flight OR the only
			// thing outstanding is a timer THIS clock owns (a hung send that a
			// timeout timer will abandon, a parked retry) — and the timer set
			// stopped changing.
			const armed = timers.length > 0;
			const quiet =
				(idle === undefined || idle() || armed) && timers.length === lastTimers;
			if (!quiet) {
				// Still working: restart the grace.
				lastTimers = timers.length;
				quietSince = undefined;
				continue;
			}
			quietSince ??= Date.now();
			if (Date.now() - quietSince >= SETTLE_QUIET_MS) return;
		}
	};

	const advance = async (ms: number): Promise<void> => {
		// Settle first: a kick() right before advance() arms its timers
		// only after the ledger's queued marks land.
		await settle();
		const target = current + ms;
		for (;;) {
			// The earliest timer at or before the target fires first.
			const next = timers
				.filter((timer) => timer.at <= target)
				.sort((a, b) => a.at - b.at)[0];
			if (next === undefined) break;
			current = Math.max(current, next.at);
			const index = timers.indexOf(next);
			timers.splice(index, 1);
			next.fire();
			// The fired callback's own async chain (send → mark → maybe arm
			// the next timer) must land before the next scan.
			await settle();
		}
		current = target;
		await settle();
	};
	return {
		now: () => current,
		advance,
		setTimer,
		setIdle: (predicate) => {
			idle = predicate;
		},
	};
}

type SetTimer = ReturnType<typeof virtualClock>["setTimer"];

/** The delivery rig: ledger, bindings, worker, virtual clock. */
interface Rig {
	readonly channel: FakeChannel;
	readonly ledger: Ledger;
	readonly bindings: BindingStore;
	readonly worker: DeliveryWorker;
	readonly clock: ReturnType<typeof virtualClock>;
	readonly drain: (deadlineMs: number) => Promise<void>;
}

async function rig(
	channel: FakeChannel = fakeChannel(),
	resolveFiles?: (entry: import("../src/state/ledger.js").LedgerEntry) => Promise<OutboundMessage["files"]>,
): Promise<Rig> {
	const dir = await mkdtemp(join(tmpdir(), "sigrun-gw-delivery-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	const clock = virtualClock();
	const ledger = new Ledger(join(dir, "ledger.json"), { now: clock.now });
	const bindings = new BindingStore(join(dir, "bindings.json"), {
		now: clock.now,
	});
	await bindings.bind(KEY, 1, CHAT);
	const worker = new DeliveryWorker(channel, ledger, {
		bindings,
		timeoutMs: 60_000,
		delays: [1000, 5000, 30000],
		setTimer: clock.setTimer,
		log: silentLog(),
		now: clock.now,
		...(resolveFiles === undefined ? {} : { resolveFiles }),
	});
	// The settle predicate: the worker's own in-flight state, so a settle waits
	// for real work instead of counting hops.
	clock.setIdle(() => !worker.active);
	return {
		channel,
		ledger,
		bindings,
		worker,
		clock,
		drain: (deadlineMs: number) => worker.drain(deadlineMs),
	};
}

/** Enqueue one final entry for the rig's chat. */
async function enqueueFinal(rig: Rig, text = "hello"): Promise<string> {
	const entry = await rig.ledger.enqueue({
		channel: "loop",
		bindingKey: KEY,
		chat: CHAT,
		kind: "final",
		message: { chat: CHAT, text },
	});
	if (entry === undefined) throw new Error("test setup: enqueue deduped");
	return entry.id;
}

describe("DeliveryWorker happy path", () => {
	test("kick delivers one pending entry in order", async () => {
		const harness = await rig();
		await enqueueFinal(harness, "one");
		await enqueueFinal(harness, "two");
		harness.worker.kick();
		await harness.clock.advance(0);
		expect(harness.channel.sent.map((m) => m.text)).toEqual(["one", "two"]);
		await harness.worker.stop();
	});

	test("a file-bearing entry resolves bytes into the adapter send", async () => {
		const bytes = new Uint8Array([4, 5, 6]);
		const harness = await rig(fakeChannel(), async (entry) => {
			expect(entry.message.files?.[0]?.path).toBe("uploads/1/note.txt");
			return [{ name: "note.txt", mime: "text/plain", bytes }];
		});
		const entry = await harness.ledger.enqueue({
			channel: "loop",
			chat: CHAT,
			kind: "notice",
			message: { chat: CHAT, text: "with file" },
			files: [{ conversationId: 1, path: "uploads/1/note.txt", name: "note.txt", mime: "text/plain" }],
		});
		expect(entry).toBeDefined();
		harness.worker.kick();
		await harness.clock.advance(0);
		expect(harness.channel.sent[0]?.files?.[0]?.bytes).toEqual(bytes);
		await harness.worker.stop();
	});

	test("a file-resolution rejection fails the entry and the next entry still sends", async () => {
		const warnings: string[] = [];
		const errors: string[] = [];
		const log = {
			...silentLog(),
			warn: (message: string) => { warnings.push(message); },
			error: (message: string) => { errors.push(message); },
		};
		const harness = await rig(fakeChannel(), async () => {
			throw new Error("missing uploads/1/gone.txt");
		});
		// Replace the rig worker's silent logger with the observing one.
		const worker = new DeliveryWorker(harness.channel, harness.ledger, {
			bindings: harness.bindings,
			timeoutMs: 60_000,
			delays: [1000, 5000, 30000],
			setTimer: harness.clock.setTimer,
			log,
			now: harness.clock.now,
			resolveFiles: async () => { throw new Error("missing uploads/1/gone.txt"); },
		});
		await harness.ledger.enqueue({
			channel: "loop",
			chat: CHAT,
			kind: "notice",
			message: { chat: CHAT, text: "missing file" },
			files: [{ conversationId: 1, path: "uploads/1/gone.txt", name: "gone.txt" }],
		});
		await enqueueFinal(harness, "later");
		worker.kick();
		await harness.clock.advance(0);
		expect(harness.ledger.list().find((entry) => entry.message.text === "missing file")?.state).toBe("failed");
		expect(harness.channel.sent.map((message) => message.text)).toEqual(["later"]);
		expect(errors.some((message) => message.includes("gone.txt"))).toBe(true);
		await worker.stop();
		await harness.worker.stop();
	});

	test("drain sends everything pending then resolves", async () => {
		const harness = await rig();
		await enqueueFinal(harness, "one");
		await enqueueFinal(harness, "two");
		// The deadline is ABSOLUTE clock ms (the worker's `now`): the
		// virtual clock reads 0, so a deadline of 5000 is 5 s of room.
		await harness.drain(5000);
		expect(harness.channel.sent).toHaveLength(2);
		await harness.worker.stop();
	});
});

describe("DeliveryWorker retry ladder (spec §8.6)", () => {
	test("transient retries at 1 s, 5 s, 30 s, then failed", async () => {
		const harness = await rig();
		const id = await enqueueFinal(harness);
		// Fail the first THREE attempts (the ladder), succeed the fourth.
		let failures = 3;
		const channel = harness.channel;
		const original = channel.send.bind(channel);
		channel.send = (async (message: OutboundMessage) => {
			if (failures > 0) {
				failures--;
				channel.failWith("transient");
			}
			return original(message);
		}) as typeof channel.send;
		harness.worker.kick();
		// Attempt 1 fails → retry armed at 1 s.
		await harness.clock.advance(1000);
		expect(harness.channel.sent).toHaveLength(0);
		// Attempt 2 fails → retry armed at 5 s.
		await harness.clock.advance(5000);
		expect(harness.channel.sent).toHaveLength(0);
		// Attempt 3 fails → retry armed at 30 s; that one succeeds.
		await harness.clock.advance(30_000);
		expect(harness.channel.sent.map((m) => m.text)).toEqual(["hello"]);
		// The entry is delivered (attempts: 4 = initial + 3 retries).
		expect(harness.ledger.failedSince(0)).toBe(0);
		void id;
		await harness.worker.stop();
	});

	test("a fourth transient failure marks the entry failed (it feeds health)", async () => {
		const harness = await rig();
		await enqueueFinal(harness);
		let failures = 4;
		const channel = harness.channel;
		const original = channel.send.bind(channel);
		channel.send = (async (message: OutboundMessage) => {
			if (failures > 0) {
				failures--;
				channel.failWith("transient");
			}
			return original(message);
		}) as typeof channel.send;
		harness.worker.kick();
		await harness.clock.advance(1000);
		await harness.clock.advance(5000);
		await harness.clock.advance(30_000);
		// The ladder is exhausted: the entry is failed, nothing sends.
		expect(harness.channel.sent).toHaveLength(0);
		expect(harness.ledger.failedSince(0)).toBe(1);
		await harness.worker.stop();
	});

	test("permanent fails at once (no retries)", async () => {
		const harness = await rig();
		await enqueueFinal(harness);
		harness.channel.failWith("permanent");
		harness.worker.kick();
		await harness.clock.advance(0);
		expect(harness.channel.sent).toHaveLength(0);
		expect(harness.ledger.failedSince(0)).toBe(1);
		// No retry timer armed: advancing the whole ladder changes nothing.
		await harness.clock.advance(60_000);
		expect(harness.ledger.failedSince(0)).toBe(1);
		await harness.worker.stop();
	});
});

describe("DeliveryWorker chat_gone", () => {
	test("chat_gone marks the binding dead and skips the entry", async () => {
		const harness = await rig();
		await enqueueFinal(harness);
		harness.channel.failWith("chat_gone");
		harness.worker.kick();
		await harness.clock.advance(0);
		expect(harness.channel.sent).toHaveLength(0);
		expect(harness.bindings.get(KEY)?.dead).toBe(true);
		// No retry: the entry is out of the queue.
		await harness.clock.advance(60_000);
		expect(harness.channel.sent).toHaveLength(0);
		await harness.worker.stop();
	});
});

describe("DeliveryWorker hung send (Review Focus 2)", () => {
	test("a send exceeding 60 s classifies transient; the next entry still sends", async () => {
		const harness = await rig();
		await enqueueFinal(harness, "first");
		await enqueueFinal(harness, "second");
		harness.channel.hangNext();
		harness.worker.kick();
		// The hung send is in flight; at 60 s it times out (transient).
		await harness.clock.advance(60_000);
		// The retry lands at +1 s and succeeds; the second entry follows.
		await harness.clock.advance(1000);
		expect(harness.channel.sent.map((m) => m.text)).toEqual([
			"first",
			"second",
		]);
		await harness.worker.stop();
	});
});

describe("DeliveryWorker recovered entries", () => {
	test("a recovered entry is resent with the marker prefix", async () => {
		const dir = await mkdtemp(join(tmpdir(), "sigrun-gw-delivery-"));
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		const clock = virtualClock();
		// The pre-boot ledger: one entry left in `attempting` (the crash).
		const before = new Ledger(join(dir, "ledger.json"), { now: () => 0 });
		const entry = await before.enqueue({
			channel: "loop",
			bindingKey: KEY,
			chat: CHAT,
			kind: "final",
			message: { chat: CHAT, text: "pre-crash" },
		});
		await before.mark(entry!.id, "attempting");
		// The post-boot pair recovers and delivers.
		const ledger = new Ledger(join(dir, "ledger.json"), { now: () => 1000 });
		await ledger.recoverAfterRestart();
		const bindings = new BindingStore(join(dir, "bindings.json"), {
			now: clock.now,
		});
		await bindings.bind(KEY, 1, CHAT);
		const channel = fakeChannel();
		const worker = new DeliveryWorker(channel, ledger, {
			bindings,
			timeoutMs: 60_000,
			delays: [1000, 5000, 30000],
			setTimer: clock.setTimer,
			log: silentLog(),
			now: clock.now,
		});
		worker.kick();
		await clock.advance(0);
		expect(channel.sent).toHaveLength(1);
		expect(channel.sent[0]?.text).toBe(
			"(resent after restart)\npre-crash",
		);
		await worker.stop();
	});
});

describe("DeliveryWorker edit entries", () => {
	test("a missing edit precondition is permanent, not a transient retry", async () => {
		const harness = await rig();
		await harness.ledger.enqueue({
			channel: "loop", bindingKey: KEY, chat: CHAT, kind: "edit",
			ref: { chat: CHAT, messageId: "loop-1" },
			message: { chat: CHAT, text: "outcome" },
		});
		harness.worker.kick();
		await harness.clock.advance(0);
		expect(harness.ledger.list()[0]?.state).toBe("failed");
		expect(harness.ledger.list()[0]?.attempts).toBe(1);
		await harness.worker.stop();
	});

	test("a recovered edit keeps its outcome text and carries no resend prefix", async () => {
		const harness = await rig();
		const edits: OutboundMessage[] = [];
		harness.channel.edit = async (_ref, message) => { edits.push(message); };
		const entry = await harness.ledger.enqueue({
			channel: "loop", bindingKey: KEY, chat: CHAT, kind: "edit",
			ref: { chat: CHAT, messageId: "loop-1" },
			message: { chat: CHAT, text: "answered: allow" },
		});
		await harness.ledger.mark(entry!.id, "attempting");
		await harness.ledger.recoverAfterRestart();
		harness.worker.kick();
		await harness.clock.advance(0);
		expect(edits.map((message) => message.text)).toEqual(["answered: allow"]);
		await harness.worker.stop();
	});
});

describe("DeliveryWorker drain ownership (review fix 3)", () => {
	test("drain takes the queue: a kick during a drain is a no-op (no second loop)", async () => {
		const harness = await rig();
		await enqueueFinal(harness, "one");
		// A slow first send holds the drain; a concurrent kick must not
		// start a second loop (a duplicate send).
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const channel = harness.channel;
		const original = channel.send.bind(channel);
		let sends = 0;
		channel.send = (async (message: OutboundMessage) => {
			sends++;
			if (sends === 1) await gate;
			return original(message);
		}) as typeof channel.send;
		const draining = harness.worker.drain(1_000_000_000);
		// The drain is in flight (the virtual clock never advances; the
		// send gate holds it). A kick while draining must be a no-op.
		harness.worker.kick();
		release();
		await draining;
		expect(harness.channel.sent.map((m) => m.text)).toEqual(["one"]);
		await harness.worker.stop();
	});

	test("drain cancels the armed retry and re-pulls the entry directly (no timer race)", async () => {
		const harness = await rig();
		await enqueueFinal(harness, "one");
		// Attempt 1 fails transient → a retry timer is armed at +1 s.
		harness.channel.failWith("transient");
		harness.worker.kick();
		await harness.clock.advance(0);
		expect(harness.channel.sent).toHaveLength(0);
		// The drain takes ownership: the retry timer is cancelled, the
		// re-pended entry sends directly (no duplicate via the timer).
		const sentBefore = harness.channel.sent.length;
		await harness.drain(1_000_000);
		expect(harness.channel.sent.slice(sentBefore).map((m) => m.text)).toEqual([
			"one",
		]);
		// Advancing the (cancelled) retry timer changes nothing.
		await harness.clock.advance(60_000);
		expect(harness.channel.sent.slice(sentBefore)).toHaveLength(1);
		await harness.worker.stop();
	});
});

describe("DeliveryWorker ledger-mark failures (review fix 4)", () => {
	test("a failing attempting mark logs and parks the entry (no send, no silent stall)", async () => {
		const harness = await rig();
		const id = await enqueueFinal(harness, "one");
		// The ledger's NEXT mark rejects: sendOne must log it and not send.
		const errors: string[] = [];
		const log = {
			info: () => {},
			warn: (msg: string) => errors.push(msg),
			error: (msg: string, _e?: unknown) => errors.push(msg),
			debug: () => {},
			once: () => {},
		};
		const worker = new DeliveryWorker(harness.channel, harness.ledger, {
			bindings: harness.bindings,
			timeoutMs: 60_000,
			delays: [1000, 5000, 30000],
			setTimer: harness.clock.setTimer,
			now: harness.clock.now,
			log,
		});
		const original = harness.ledger.mark.bind(harness.ledger);
		let failed = false;
		harness.ledger.mark = (async (mid: string, state: string, receipt?: readonly string[]) => {
			if (!failed && state === "attempting") {
				failed = true;
				throw new Error("ledger unavailable");
			}
			return original(mid, state as Parameters<typeof original>[1], receipt);
		}) as typeof harness.ledger.mark;
		worker.kick();
		await harness.clock.advance(0);
		// No send ran (the entry was never marked attempting — sending an
		// unmarked entry would double-send after recovery).
		expect(harness.channel.sent).toHaveLength(0);
		// The failure was logged (never a silent empty catch).
		expect(errors.some((line) => line.includes("ledger unavailable"))).toBe(true);
		// The worker is not wedged: the entry stays pending and a later
		// kick (the ledger recovered) delivers it.
		harness.ledger.mark = original;
		worker.kick();
		await harness.clock.advance(0);
		expect(harness.channel.sent.map((m) => m.text)).toEqual(["one"]);
		void id;
		await worker.stop();
	});
});

describe("DeliveryWorker stop", () => {
	test("stop cancels pending retries and resolves drain", async () => {
		const harness = await rig();
		await enqueueFinal(harness);
		harness.channel.failWith("transient");
		harness.worker.kick();
		await harness.clock.advance(0);
		await harness.worker.stop();
		// The retry timer is gone: advancing time sends nothing.
		await harness.clock.advance(120_000);
		expect(harness.channel.sent).toHaveLength(0);
	});
});

describe("cancellation is a barrier, not a request (final-review P1)", () => {
	// A settlement can cancel an already-enqueued interaction prompt between
	// the worker reading it as pending and the worker claiming it. If the
	// claim is not guarded, the worker sends a LIVE prompt for a decision
	// that was already made, and no receipt can heal it.
	test("the WORKER's claim is refused when a settlement cancels mid-flight", async () => {
		// Drive the real worker into its refused-claim branch: resolveFiles
		// runs INSIDE sendOne, after the loop selected the entry and BEFORE
		// the claim. Pausing there lets a settlement cancel the entry in the
		// exact window the fix guards, so deleting the guard in sendOne makes
		// this test send a live prompt and fail.
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		let entered: (() => void) | undefined;
		const reached = new Promise<void>((resolve) => { entered = resolve; });
		const harness = await rig(fakeChannel(), async () => {
			entered?.();
			await gate;
			return [];
		});
		// resolveFiles runs only for an entry that CARRIES files, so this
		// enqueue must supply one for the gate to be reached at all.
		const entry = await harness.ledger.enqueue({
			channel: "loop",
			bindingKey: KEY,
			chat: CHAT,
			kind: "final",
			message: { chat: CHAT, text: "should never be sent" },
			// The file RECORDS are a sibling of `message` on the input: the
			// ledger serializes paths, never bytes.
			files: [{ conversationId: 1, path: "uploads/1/held.txt", name: "held.txt" }],
		});
		expect(entry).toBeDefined();
		const id = entry!.id;
		// A SUCCESSOR is queued so "the queue still progresses" is a real
		// assertion: if the refused-claim branch parked the loop instead of
		// continuing, this entry would never be delivered.
		const successor = await enqueueFinal(harness, "successor must send");

		harness.worker.kick();
		await reached;                       // worker is now pre-claim
		expect(await harness.ledger.cancel(id)).toBe(true);
		release?.();
		await harness.clock.advance(0);

		// The cancelled entry never sends, and the loop moved on to the
		// successor rather than parking on the refusal.
		expect(harness.channel.sent.map((sent) => sent.text)).toEqual([
			"successor must send",
		]);
		expect(harness.ledger.nextPending("loop")).toBeUndefined();
		expect(successor).not.toBe(id);
	});

	test("a cancelled entry can never be resurrected by a later mark", async () => {
		const harness = await rig();
		const id = await enqueueFinal(harness, "cancelled");
		expect(await harness.ledger.cancel(id)).toBe(true);

		// Every transition out of `cancelled` is refused, including the two
		// that would let a worker deliver it anyway.
		expect(await harness.ledger.mark(id, "attempting")).toBe(false);
		expect(await harness.ledger.mark(id, "delivered", ["m-1"])).toBe(false);
		expect(await harness.ledger.mark(id, "failed")).toBe(false);
		expect(await harness.ledger.mark(id, "pending")).toBe(false);

		const entry = harness.ledger.nextPending("loop");
		expect(entry).toBeUndefined();
		harness.worker.kick();
		await harness.clock.advance(0);
		expect(harness.channel.sent).toHaveLength(0);
	});

	test("the legitimate direct transitions still apply", async () => {
		const harness = await rig();
		// `pending → delivered` (a single-attempt success) stays legal.
		const direct = await enqueueFinal(harness, "direct");
		expect(await harness.ledger.mark(direct, "delivered", ["m-1"])).toBe(true);

		// `pending → attempting → pending` (the retry ladder) stays legal.
		const retried = await enqueueFinal(harness, "retried");
		expect(await harness.ledger.mark(retried, "attempting")).toBe(true);
		expect(await harness.ledger.mark(retried, "pending")).toBe(true);
	});
});
