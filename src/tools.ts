/**
 * The chat-facing agent tools (spec §8.9). Policy failures are ordinary
 * error results, never exceptions. Sends persist to the delivery ledger
 * before waiting for a receipt, so a timeout leaves honest queued work.
 */

import { arr, bytes, map, obj, opt, str } from "@earendil-works/pi-schema";
import {
	defineTool,
	type ToolExecutionResult,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import type {
	ChannelContribution,
	SigrunHost,
} from "@sigrun/sigrun/extension";
import type { BindingStore } from "./state/bindings.js";
import type { IdentityStore } from "./state/identities.js";
import type { Ledger, LedgerEntry } from "./state/ledger.js";
import { resolveTargets } from "./jobs.js";
import type { GatewayConfig } from "./config.js";
import type { DeliveryOutcome } from "./outbound/delivery.js";
import type { EngineLog } from "./log.js";

export const RECEIPT_WAIT_MS = 30_000;
/** The ledger-only fallback's poll interval (see `pollLedger`). */
const RECEIPT_POLL_MS = 25;

export interface ToolDeps {
	readonly host: SigrunHost;
	readonly bindings: BindingStore;
	readonly identities: IdentityStore;
	readonly ledger: Ledger;
	channelOf(channel: string): ChannelContribution | undefined;
	readConfig(): Promise<GatewayConfig>;
	readonly log: EngineLog;
	/** Poke the channel's worker after enqueueing. */
	readonly kick?: () => void;
	readonly receiptWaitMs?: number;
	/**
	 * Wait for one entry's terminal outcome.
	 *
	 * The engine wires this to the delivery worker's `onSettled` callback, so the
	 * tool is woken by the event that actually settles the entry instead of
	 * re-reading the ledger on a timer. Returns `undefined` when the wait timed
	 * out (the entry is still queued: still honest to report as queued).
	 *
	 * Absent in tests that drive the ledger directly; `waitForReceipt` then falls
	 * back to the ledger, which is already terminal by then.
	 */
	readonly awaitReceipt?: (
		entryId: string,
		waitMs: number,
		signal: AbortSignal,
	) => Promise<DeliveryOutcome | undefined>;
}

/** Build both tools over the engine's shared state. */
export function createGatewayTools(deps: ToolDeps): readonly ToolRegistration[] {
	const sendMessage = defineTool({
		name: "send_message",
		description:
			"Send a message to one of the acting user's linked chats. `to` is a channel or channel:chatId; files are workspace paths.",
		parameters: obj({
			to: str({ description: "Target channel or channel:chatId" }),
			text: str({ description: "Message text" }),
			files: opt(arr(str(), {
				description: "Workspace paths of files to attach",
			})),
		}, { open: true }),
		async execute(args, api, context) {
			try {
				const owner = await deps.host.identity.actingUser(api.conversationId);
				if (owner === undefined) return toolError("The acting user could not be resolved.");
				if (deps.identities.homesOf(owner).length === 0) {
					return toolError(`The acting user ${owner} has no linked chats.`);
				}
				const targets = await resolveTargets(deps, owner, [args.to]);
				const target = targets.resolved[0];
				if (target === undefined) {
					return toolError(targets.rejected[0]?.reason ?? "The target chat is not available.");
				}
				const channel = deps.channelOf(target.channel);
				if (channel === undefined) {
					return toolError(`Channel "${target.channel}" is not running.`);
				}
				const config = await deps.readConfig();
				const files: {
					conversationId: number;
					path: string;
					name: string;
					mime?: string;
					bytes: Uint8Array;
				}[] = [];
				for (const path of args.files ?? []) {
					const read = await deps.host.conversations.readFile(api.conversationId, path);
					if (read.bytes.byteLength > config.media.maxBytes) {
						return toolError(`File "${path}" is too large (limit ${config.media.maxBytes} bytes).`);
					}
					const kind = mediaKind(read.mime, path);
					const supported = channel.capabilities.media ?? [];
					if (!supported.includes(kind) && !supported.includes("document")) {
						return toolError(`Channel "${channel.label}" does not support ${kind} files or document fallback.`);
					}
					files.push({
						conversationId: api.conversationId as number,
						path,
						name: fileName(path),
						...(read.mime === undefined ? {} : { mime: read.mime }),
						bytes: read.bytes,
					});
				}
				const entry = await deps.ledger.enqueue({
					channel: target.channel,
					chat: target.chat,
					kind: "notice",
					tag: `tool:${api.callId}`,
					message: {
						chat: target.chat,
						text: args.text,
						...(files.length === 0
							? {}
							: {
								files: files.map((file) => ({
									name: file.name,
									...(file.mime === undefined ? {} : { mime: file.mime }),
									bytes: file.bytes,
								})),
							}),
					},
					...(files.length === 0 ? {} : { files }),
				});
				if (entry === undefined) return toolError("The message could not be queued.");
				deps.kick?.();
				const receipt = await waitForReceipt(
					deps,
					entry,
					deps.receiptWaitMs ?? RECEIPT_WAIT_MS,
					context.abortSignal ?? new AbortController().signal,
				);
				if (receipt === "failed") {
					return toolError("Delivery failed; the message was not sent.");
				}
				if (receipt === undefined) {
					return toolSuccess({ delivered: false, queued: true });
				}
				return toolSuccess({ delivered: true, messageIds: receipt });
			} catch (error) {
				// Transport and host errors are also model-recoverable tool
				// outcomes; logging retains the diagnostic policy errors lack.
				deps.log.error("send_message failed", error);
				return toolError(error instanceof Error ? error.message : String(error));
			}
		},
	});

	const listChats = defineTool({
		name: "list_chats",
		description: "List chats the acting user may target with send_message.",
		parameters: obj({}, { open: true }),
		async execute(_args, api) {
			try {
				const owner = await deps.host.identity.actingUser(api.conversationId);
				if (owner === undefined) return toolError("The acting user could not be resolved.");
				const chats: { to: string; label: string }[] = [];
				const seen = new Set<string>();
				for (const home of deps.identities.homesOf(owner)) {
					const channel = deps.channelOf(home.channel);
					if (channel === undefined) continue;
					seen.add(`${home.channel}:${home.chat.chatId}`);
					chats.push({
						to: home.channel,
						label: `${channel.label} direct message ${home.chat.chatId}`,
					});
				}
				for (const [key, binding] of Object.entries(deps.bindings.entries())) {
					if (binding.dead === true) continue;
					const channelId = key.split(":", 1)[0];
					if (channelId === undefined) continue;
					const channel = deps.channelOf(channelId);
					if (channel === undefined) continue;
					const access = await deps.host.access.accessOf(
						{ user: owner },
						await deps.host.conversations.meta(binding.conversationId as import("@earendil-works/pi-durable").ConversationId),
					);
					if (access !== "write") continue;
					const target = `${channelId}:${binding.chat.chatId}`;
					if (seen.has(target)) continue;
					seen.add(target);
					chats.push({
						to: target,
						label: `${channel.label} ${binding.chat.chatType === "dm" ? "direct message" : "group"} ${binding.chat.chatId}`,
					});
				}
				if (chats.length === 0) {
					return toolError(`The acting user ${owner} has no linked chats.`);
				}
				return toolSuccess({ chats });
			} catch (error) {
				deps.log.error("list_chats failed", error);
				return toolError(error instanceof Error ? error.message : String(error));
			}
		},
	});
	return [sendMessage, listChats];
}

function toolError(message: string): ToolExecutionResult {
	return { output: [{ type: "text", text: message }], isError: true };
}

function toolSuccess(value: Record<string, unknown>): ToolExecutionResult {
	return { output: [{ type: "text", text: JSON.stringify(value) }] };
}

/** Poll the durable row so a same-process worker receipt resolves quickly. */
/**
 * Wait for one entry's terminal outcome.
 *
 * The engine hands `deps.awaitReceipt`, which the delivery worker resolves from
 * its own `onSettled` — the worker is the ONLY writer of a terminal state, so
 * that callback is the moment the answer exists. Polling the ledger could only
 * rediscover what the worker already knows, at 25 ms a look for up to 30 s.
 *
 * The ledger read stays as the FALLBACK for a caller with no waiter (a test
 * driving the ledger directly, or an entry that settled before the wait began):
 * it is terminal on the first check there, so it costs one read.
 */
async function waitForReceipt(
	deps: ToolDeps,
	entry: LedgerEntry,
	waitMs: number,
	signal: AbortSignal,
): Promise<readonly string[] | "failed" | undefined> {
	const settled = terminalOf(deps.ledger, entry.id);
	if (settled !== undefined) return outcomeOf(settled);
	if (deps.awaitReceipt !== undefined) {
		const outcome = await deps.awaitReceipt(entry.id, waitMs, signal);
		if (outcome === undefined) return undefined;
		return outcome.kind === "delivered" ? outcome.messageIds : "failed";
	}
	// No waiter wired (a test driving the ledger directly): the entry is settled
	// by a plain ledger write, so read it. This is the honest fallback, not a
	// second mechanism — the engine always wires `awaitReceipt`.
	return await pollLedger(deps.ledger, entry.id, waitMs, signal);
}

/**
 * The ledger-only wait, for a caller with no delivery worker behind it.
 *
 * Bounded and abortable, and it is NOT what the engine runs: the engine's wait
 * is event-driven via `awaitReceipt`. This exists so a tool driven against a
 * bare ledger (the integration tests) still reports the real outcome.
 */
async function pollLedger(
	ledger: Ledger,
	entryId: string,
	waitMs: number,
	signal: AbortSignal,
): Promise<readonly string[] | "failed" | undefined> {
	const deadline = Date.now() + waitMs;
	while (!signal.aborted) {
		const settled = terminalOf(ledger, entryId);
		if (settled !== undefined) return outcomeOf(settled);
		if (Date.now() >= deadline) return undefined;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			}, Math.min(RECEIPT_POLL_MS, Math.max(0, deadline - Date.now())));
			const onAbort = (): void => {
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				resolve();
			};
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}
	return undefined;
}

/** The entry's stored row when it is already terminal. */
function terminalOf(ledger: Ledger, entryId: string): LedgerEntry | undefined {
	const current = ledger.list().find((candidate) => candidate.id === entryId);
	if (current === undefined) return undefined;
	return current.state === "delivered" || current.state === "failed" ? current : undefined;
}

/** A delivered entry's message ids, or `"failed"` for the failure state. */
function outcomeOf(entry: LedgerEntry): readonly string[] | "failed" {
	return entry.state === "delivered" ? (entry.receipt ?? []) : "failed";
}

function fileName(path: string): string {
	return path.split(/[\\/]/).pop() ?? "attachment";
}

function mediaKind(mime: string | undefined, path: string): "image" | "audio" | "video" | "document" {
	if (mime?.startsWith("image/") === true) return "image";
	if (mime?.startsWith("audio/") === true) return "audio";
	if (mime?.startsWith("video/") === true) return "video";
	if (mime !== undefined) return "document";
	const extension = path.split(".").pop()?.toLowerCase();
	if (extension !== undefined && ["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(extension)) return "image";
	if (extension !== undefined && ["ogg", "mp3", "wav", "m4a"].includes(extension)) return "audio";
	if (extension !== undefined && ["mp4", "webm", "mov"].includes(extension)) return "video";
	return "document";
}
