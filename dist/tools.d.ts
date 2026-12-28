/**
 * The chat-facing agent tools (spec §8.9). Policy failures are ordinary
 * error results, never exceptions. Sends persist to the delivery ledger
 * before waiting for a receipt, so a timeout leaves honest queued work.
 */
import { type ToolRegistration } from "@earendil-works/pi-durable";
import type { ChannelContribution, SigrunHost } from "@sigrun/sigrun/extension";
import type { BindingStore } from "./state/bindings.js";
import type { IdentityStore } from "./state/identities.js";
import type { Ledger } from "./state/ledger.js";
import type { GatewayConfig } from "./config.js";
import type { DeliveryOutcome } from "./outbound/delivery.js";
import type { EngineLog } from "./log.js";
export declare const RECEIPT_WAIT_MS = 30000;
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
    readonly awaitReceipt?: (entryId: string, waitMs: number, signal: AbortSignal) => Promise<DeliveryOutcome | undefined>;
}
/** Build both tools over the engine's shared state. */
export declare function createGatewayTools(deps: ToolDeps): readonly ToolRegistration[];
