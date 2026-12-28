/**
 * The in-memory FakeHost (engine-repo tests): implements every
 * `SigrunHost` member the engine uses, in memory. The engine never
 * boots a harness in its own tests — this is the host surface it
 * programs against.
 *
 * - `fake.calls`: the ordered call log (every member method appends
 *   `{ method, args }`), so tests assert WHAT the engine did.
 * - `fake.setClaimed(boolean)`: backs `users.list()`'s length (the
 *   claimed-gate reads `(await users.list()).length === 0`).
 * - `fake.pushView(id, view)`: drives `conversations.watch` listeners.
 * - Interactions: `fake.interactions` keyed `conversationId:callId`.
 *
 * The stores ride a REAL temp dir (settings/secrets get/set are plain
 * file I/O in the real host; keeping that fidelity costs nothing and
 * makes readConfig/JsonFile tests exact).
 *
 * Runtime type imports come from `@sigrun/shared/*` (a devDependency —
 * the same leaf the contract re-exports); `@sigrun/sigrun/extension`
 * stays type-only.
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessOf } from "@sigrun/shared/access";
import type { Access, Sharing } from "@sigrun/shared/access";
import type {
	InteractionAnswer,
	InteractionRecord,
} from "@sigrun/shared/interactions";
import type { DeclaredSettings, Principal, SettingsDeclaration, SigrunCurationHost } from "@sigrun/sigrun/extension";
import { checkStoredSettings } from "@sigrun/sigrun/settings-schema";
import type {
	ConversationSummary,
	ConversationViewWire,
	ModelEntry,
	SessionMeta,
	SlashCommand,
	SubmissionRecordWire,
	UserWire as DirectoryUserWire,
} from "@sigrun/shared/views";
import type { AccountLinkWire } from "@sigrun/sigrun/extension";
import type {
	HandlerContext,
	SigrunHost,
	SubmissionInputPart,
	WhenBusyMode,
} from "@sigrun/sigrun/extension";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import type { SubmissionId } from "@earendil-works/pi-durable";

/** One recorded host call (the ordered log `fake.calls` carries). */
export interface FakeCall {
	readonly method: string;
	readonly args: readonly unknown[];
}

/** What a watch listener registration keeps per conversation. */
interface Watcher {
	readonly id: ConversationId;
	readonly listener: (view: ConversationViewWire) => void;
}

/** FakeHost options: seeded users, claimed state, the stores root. */
export interface FakeHostOptions {
	/** Directory the stores (settings/secrets/paths) root at; a temp dir when absent. */
	readonly storesDir?: string;
	/** Seed users; the claimed gate reads `users.list().length === 0`. */
	readonly users?: readonly { user: string; admin?: boolean }[];
	/** The directory user records (override for richer rows). */
	readonly directory?: readonly DirectoryUserWire[];
	/** Whether setup is claimed (defaults true when any user is seeded). */
	readonly claimed?: boolean;
}

/** The fake host surface: the `SigrunHost` plus the test controls. */
export interface FakeHost extends SigrunHost {
	/** The factory's declaration, backed by core's checked-read implementation. */
	readonly declaredSettings: DeclaredSettings<Record<string, unknown>, Record<string, unknown>> | undefined;
	/** Every host-member call, in order. */
	readonly calls: readonly FakeCall[];
	/** The shared invocation context handlers receive (never aborts). */
	readonly context: HandlerContext;
	/** Set the claimed state (`users.list()`'s length backs the claimed gate). */
	setClaimed(claimed: boolean): void;
	/** Push one view to every `watch` listener of `id`. */
	pushView(id: ConversationId, view: ConversationViewWire): void;
	/** Current watch registrations for leak assertions. */
	watchCount(id: ConversationId): number;
	/** The stored interaction records, keyed `${conversationId}:${callId}`. */
	readonly interactions: ReadonlyMap<string, InteractionRecord>;
	/**
	 * Answer a secret record the way the WEBUI route does (core fidelity):
	 * the stored answer keeps only the mask; the true values go into a
	 * one-shot delivery table that ONLY `snapshotInteraction` consumes.
	 * Returns the stored masked record.
	 */
	answerWithSecret(
		conversationId: ConversationId,
		callId: string,
		values: Record<string, string>,
		opts?: { readonly user?: string },
	): InteractionRecord;
	/** The stored conversation metas, keyed id. */
	readonly metas: ReadonlyMap<ConversationId, SessionMeta>;
	/** Core's account-link table, exposed for seeding and assertions. */
	accountLinks(): readonly AccountLinkWire[];
	/** Tear down the stores dir (call from an afterAll). */
	readonly close: () => Promise<void>;
}

/** The zero abort signal handlers observe (tests never cancel it). */
const NEVER_ABORTS: AbortSignal = new AbortController().signal;

const HANDLER_CONTEXT: HandlerContext = { abortSignal: NEVER_ABORTS };

/**
 * Build the fake host (ASYNC: the stores dir is created before the host
 * is usable — the synchronous `paths` getters read the resolved dir).
 * Disposal: `close()` removes the stores dir when the host owned it (a
 * temp dir); a caller-supplied `storesDir` is left in place.
 */
export async function createFakeHost(
	opts: FakeHostOptions = {},
): Promise<FakeHost> {
	const calls: FakeCall[] = [];
	const record = (method: string, ...args: readonly unknown[]): void => {
		calls.push({ method, args });
	};

	const storesDir =
		opts.storesDir ?? (await mkdtemp(join(tmpdir(), "sigrun-gw-fake-host-")));
	// The state root exists before the host is handed out: the engine
	// creates <stateDir>/gateway itself at start, but its PARENT (the
	// scoped state dir) is the store root core ensures — the fake mirrors
	// that so a JsonFile on a deep path never differs.
	await mkdir(join(storesDir, "state"), { recursive: true });

	// The scoped-stores surfaces: a settings JSON object in memory (the
	// real host reads `settings/<slug>.json`; the semantics — absent →
	// {}, set replaces — are what the engine sees).
	let settingsValue: Record<string, unknown> = {};
	const secretsValue: Record<string, string> = {};

	const directory = new Map<string, DirectoryUserWire>(
		(opts.directory ?? (opts.users ?? []).map((entry) => ({
			user: entry.user,
			admin: entry.admin ?? false,
			createdAt: 0,
			source: "cli" as const,
		}))).map((row) => [row.user, row]),
	);
	let claimed = opts.claimed ?? directory.size > 0;

	// Conversations: create/submit/watch/meta/... over plain maps.
	const nextConversationId = { value: 1 };
	const nextSubmissionId = { value: 1 };
	const conversationOwners = new Map<ConversationId, string>();
	const conversationNames = new Map<ConversationId, string>();
	const conversationArchived = new Map<ConversationId, boolean>();
	const submissionsByConversation = new Map<
		ConversationId,
		SubmissionRecordWire[]
	>();
	const watchList: Watcher[] = [];
	const interactions = new Map<string, InteractionRecord>();
	// Core's one-shot secret-delivery fidelity (Task 4): answering through
	// `answerWithSecret` stores ONLY the mask on the record and parks the
	// true values here; `snapshotInteraction` takes them ONCE (the owning
	// extension's read), `peekInteraction` never touches the table.
	const secretDeliveries = new Map<string, Record<string, string>>();
	const SECRET_MASK = "[secret]";
	// External account links, keyed `provider:subject` (M3a's surface).
	const accountLinks = new Map<string, AccountLinkWire>();
	const filesByConversation = new Map<
		ConversationId,
		Map<string, { bytes: Uint8Array; mime?: string }>
	>();

	const models: ModelEntry[] = [
		{
			id: "faux/m",
			provider: "faux",
			modelId: "m",
			name: "Faux M",
			contextWindow: 128_000,
			maxTokens: 8_192,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	];

	const commands: SlashCommand[] = [];

	const emptyMeta = (): SessionMeta => ({
		pinned: false,
		tagged: [],
		archived: false,
		draft: { text: "", attachments: [] },
		source: "gateway",
	});

	// The inert curation surface (curator P6, A9): the gateway never
	// calls it; the host contract requires the member since sigrun 0.5.0.
	const curation: SigrunCurationHost = {
		eligibility: async () => ({
			owner: undefined,
			internal: false,
			deleted: false,
			ownerOnly: true,
			unattributed: 0,
		}),
		authors: async () => new Map(),
		modelCallsSince: async () => 0,
		takeHints: async () => [],
		targets: async () => [],
		tools: async () => [],
		forkReview: async () => ({ status: "completed", text: "", changes: [] }),
		digestRun: async () => ({ status: "completed", text: "", changes: [] }),
		maintain: async () => ({ changes: [] }),
		skills: () => ({
			list: async () => [],
			view: async () => "",
			feed: async () => [],
			pin: async () => undefined,
			undo: async () => [],
			apply: async (name, change) => ({
				id: `feed-${name}-${change.kind}`,
				at: new Date(0).toISOString(),
				actor: "curator" as const,
				action: change.kind,
				skill: name,
			}),
		}),
		overlays: () => ({
			list: async () => [],
			get: async () => undefined,
			put: async (key, _text, _hash, meta) => ({
				id: `feed-overlay-${key.skill}`,
				at: new Date(0).toISOString(),
				actor: meta.actor,
				action: "overlay",
				skill: key.skill,
			}),
			remove: async (key, meta) => ({
				id: `feed-overlay-remove-${key.skill}`,
				at: new Date(0).toISOString(),
				actor: meta.actor,
				action: "overlay",
				skill: key.skill,
			}),
			markOrphans: async () => undefined,
		}),
		upstream: async () => undefined,
		jobSkillRefs: async () => new Set<string>(),
		undoReview: async () => 0,
		usage: async () => ({}),
		wantsReview: async () => false,
	};

	let declaredSettings: FakeHost["declaredSettings"];

	const host: SigrunHost = {
		settings: {
			declare: <S, U>(decl: SettingsDeclaration) => {
				record("settings.declare");
				const read = async (
					schema: SettingsDeclaration["schema"],
					stored: Record<string, unknown>,
				): Promise<Record<string, unknown>> => checkStoredSettings(schema, stored).value;
				const handle = {
					get: async () => (await read(decl.schema, settingsValue)) as S,
					user: (user: string) => ({
						get: async () => {
							if (decl.userSchema === undefined) throw new Error("settings.userSchema is not declared");
							return (await read(decl.userSchema, settingsValue)) as U;
						},
					}),
					effective: async () => (await read(decl.schema, settingsValue)) as S,
				};
				declaredSettings = handle as unknown as FakeHost["declaredSettings"];
				return handle;
			},
		},
		curation,
		// The gateway publishes no hooks and calls none; the registry
		// answers absent and a call resolves unowned (never throws).
		publishedHooks: {
			get: () => undefined,
			call: async () => ({ status: "absent" }),
		},
		// The gateway asks no decisions; the fake has no providers.
		decisions: {
			list: async () => [],
			evaluate: async () => ({
				ok: false as const,
				code: "not_configured" as const,
				error: "fake host: no decision providers",
			}),
		},
		// Core 0.6.0 members the gateway never calls: an empty job lookup and
		// a notice sink that records.
		jobs: {
			get: async (id: string) => {
				record("jobs.get", id);
				return undefined;
			},
			// The fake gateway has no jobs: nothing is a job run.
			isJobRun: async () => false,
			activeRun: async () => undefined,
		},
		// Core 0.23.0 member the gateway never calls: the tool-output spill's
		// hint table. The gateway sets no hints, so `set` records and is
		// forgotten, and `get` is undefined.
		spillHints: {
			get: () => undefined,
			set: (tool: string, text: string) => {
				record("spillHints.set", tool, text);
			},
		},
		notify: async (input: Parameters<SigrunHost["notify"]>[0]) => {
			record("notify", input);
		},
		// The gateway never parks a call, so the signal seam is unused here: a
		// delivery is woken by the engine's own `onSettled`, in this process.
		signals: {
			deliver: async () => {
				throw new Error("gateway tests: no parked tool delivers a signal");
			},
			interactionKey: (callId: string) => ({
				signal: "sigrun.interaction.settled",
				key: callId,
			}),
			wake: async () => ({ woken: false }),
		},
		// Core 0.8.0 members the gateway never calls: the notices surface
		// records and answers emptily (same posture as jobs/notify above).
		notices: {
			post: async (input: Parameters<SigrunHost["notices"]["post"]>[0]) => {
				record("notices.post", input);
				return { id: "notice-0" };
			},
			clear: async (
				selector: Parameters<SigrunHost["notices"]["clear"]>[0],
			) => {
				record("notices.clear", selector);
			},
			list: async (user: string) => {
				record("notices.list", user);
				return [];
			},
		},
		stores: {
			// Per-user stores are outside the gateway's reads; keep the
			// contract whole with the same in-memory settings/secrets.
			user: (user: string) => ({
				secrets: {
					get: async (key: string) => {
						record("stores.user.secrets.get", user, key);
						return secretsValue[key];
					},
					set: async (key: string, value: string) => {
						record("stores.user.secrets.set", user, key, value);
						secretsValue[key] = value;
					},
					delete: async (key: string) => {
						record("stores.user.secrets.delete", user, key);
						delete secretsValue[key];
					},
				},
				settings: {
					get: async () => {
						record("stores.user.settings.get", user);
						return settingsValue;
					},
					set: async (value: Record<string, unknown>) => {
						record("stores.user.settings.set", user, value);
						settingsValue = value;
					},
				},
				paths: {
					data: join(storesDir, "data", "users", user),
					state: join(storesDir, "state", "users", user),
					cache: join(storesDir, "cache", "users", user),
				},
			}),
			secrets: {
				get: async (key: string) => {
					record("stores.secrets.get", key);
					return secretsValue[key];
				},
				set: async (key: string, value: string) => {
					record("stores.secrets.set", key, value);
					secretsValue[key] = value;
				},
				delete: async (key: string) => {
					record("stores.secrets.delete", key);
					delete secretsValue[key];
				},
			},
			settings: {
				get: async () => {
					record("stores.settings.get");
					return settingsValue;
				},
				set: async (value: Record<string, unknown>) => {
					record("stores.settings.set", value);
					settingsValue = value;
				},
			},
			paths: {
				// The raw dirs are REAL: the engine's state files land here.
				get data() {
					return join(storesDir, "data");
				},
				get cache() {
					return join(storesDir, "cache");
				},
				get state() {
					return join(storesDir, "state");
				},
			},
		},

		tools: {
			setUserTools: (user, tools) => {
				record("tools.setUserTools", user, tools.map((tool) => tool.name));
			},
		},
		services: {
			connect: async (name, user) => {
				record("services.connect", name, user);
				throw new Error(`fake host: no service ${name}`);
			},
		},

		seedInteraction: async (
			conversationId: ConversationId,
			rec: InteractionRecord,
		) => {
			record("seedInteraction", conversationId, rec.callId);
			const key = `${conversationId}:${rec.callId}`;
			const existing = interactions.get(key);
			if (existing !== undefined && existing.status !== "pending") return;
			interactions.set(key, rec);
		},
		answerInteraction: async (
			conversationId: ConversationId,
			callId: string,
			answer: InteractionAnswer,
			context: HandlerContext,
			opts?: { readonly user?: string },
		) => {
			record(
				"answerInteraction",
				conversationId,
				callId,
				answer,
				opts?.user,
			);
			void context;
			const key = `${conversationId}:${callId}`;
			const rec = interactions.get(key);
			if (rec === undefined || rec.status !== "pending") return false;
			interactions.set(key, {
				...rec,
				status: "answered",
				answer,
				answeredBy: "human",
				...(opts?.user === undefined
					? {}
					: { answeredByUser: opts.user }),
			});
			return true;
		},
		declineInteraction: async (
			conversationId: ConversationId,
			callId: string,
			context: HandlerContext,
			opts?: { readonly user?: string },
		) => {
			record(
				"declineInteraction",
				conversationId,
				callId,
				...(opts === undefined ? [] : [opts]),
			);
			void context;
			const key = `${conversationId}:${callId}`;
			const rec = interactions.get(key);
			if (rec === undefined || rec.status !== "pending") return false;
			if (rec.declinable !== true) return false;
			interactions.set(key, {
				...rec,
				status: "skipped",
				declinedVia: "button",
				...(opts?.user === undefined
					? {}
					: { answeredByUser: opts.user }),
			});
			return true;
		},
		settleInteraction: async (
			conversationId: ConversationId,
			callId: string,
			status: "skipped" | "expired" | "cancelled",
		) => {
			record("settleInteraction", conversationId, callId, status);
			const key = `${conversationId}:${callId}`;
			const rec = interactions.get(key);
			if (rec === undefined || rec.status !== "pending") return false;
			interactions.set(key, { ...rec, status });
			return true;
		},
		snapshotInteraction: async (
			conversationId: ConversationId,
			callId: string,
		) => {
			record("snapshotInteraction", conversationId, callId);
			const key = `${conversationId}:${callId}`;
			const stored = interactions.get(key);
			if (stored === undefined) return undefined;
			// The OWNING extension's delivery read: an answered record with
			// an unread delivery merges the TRUE values back exactly once.
			if (stored.answer === undefined) return stored;
			const delivery = secretDeliveries.get(key);
			if (delivery === undefined) return stored;
			secretDeliveries.delete(key);
			return { ...stored, answer: { values: delivery } };
		},
		peekInteraction: async (
			conversationId: ConversationId,
			callId: string,
		) => {
			record("peekInteraction", conversationId, callId);
			// The inspection read: the stored projection, masked — NEVER
			// touches the delivery table (repeatable, non-consuming).
			return interactions.get(`${conversationId}:${callId}`);
		},
		setAmbient: async (
			conversationId: ConversationId,
			recordSpec: Parameters<SigrunHost["setAmbient"]>[1],
		) => {
			record("setAmbient", conversationId, recordSpec.key);
		},
		clearAmbient: async (conversationId: ConversationId, key: string) => {
			record("clearAmbient", conversationId, key);
		},

		conversations: {
			create: async (opts: {
				owner?: string;
				name?: string;
				source?: string;
			}) => {
				record("conversations.create", opts);
				const id = nextConversationId.value++ as ConversationId;
				conversationOwners.set(id, opts.owner ?? "tester");
				conversationNames.set(id, opts.name ?? "");
				conversationArchived.set(id, false);
				submissionsByConversation.set(id, []);
				return id;
			},
			submit: async (
				id: ConversationId,
				input: readonly SubmissionInputPart[],
				opts?: {
					user?: string;
					requestId?: string;
					whenBusy?: WhenBusyMode;
				},
			) => {
				record("conversations.submit", id, input, opts);
				const submission: SubmissionRecordWire = {
					id: nextSubmissionId.value++ as SubmissionId,
					conversationId: id,
					...(opts?.requestId === undefined
						? {}
						: { requestId: opts.requestId }),
					type: "pi.user",
					status: "queued",
				};
				submissionsByConversation.get(id)?.push(submission);
				return submission;
			},
			watch: async (
				id: ConversationId,
				listener: (view: ConversationViewWire) => void,
			) => {
				record("conversations.watch", id);
				watchList.push({ id, listener });
				return async () => {
					const index = watchList.findIndex(
						(entry) => entry.id === id && entry.listener === listener,
					);
					if (index !== -1) watchList.splice(index, 1);
				};
			},
			list: async () => {
				record("conversations.list");
				// The fake serves the MINIMAL summary surface the engine reads
				// (id + owner + archive/pin flags); every field is synthesized,
				// so this is not a wire-parity fixture.
				const summaries: ConversationSummary[] = [];
				for (const id of conversationOwners.keys()) {
					summaries.push({
						id,
					root: false,
					owner: conversationOwners.get(id),
					name: conversationNames.get(id),
					source: "gateway",
					archived: conversationArchived.get(id) ?? false,
					pinned: false,
					access: "write",
				});
				}
				return summaries;
			},
			meta: async (id: ConversationId) => {
				record("conversations.meta", id);
				return (
					metas.get(id) ?? {
						...emptyMeta(),
						owner: conversationOwners.get(id),
						name: conversationNames.get(id),
						archived: conversationArchived.get(id) ?? false,
					}
				);
			},
			abort: async (id: ConversationId) => {
				record("conversations.abort", id);
			},
			configure: async (
				id: ConversationId,
				opts: { model?: string; thinking?: unknown },
			) => {
				record("conversations.configure", id, opts);
			},
			compact: async (id: ConversationId) => {
				record("conversations.compact", id);
			},
			fork: async (
				id: ConversationId,
				opts?: { at?: EntryId; owner?: string },
			) => {
				record("conversations.fork", id, opts);
				const child = nextConversationId.value++ as ConversationId;
				conversationOwners.set(child, opts?.owner ?? conversationOwners.get(id) ?? "tester");
				conversationNames.set(child, conversationNames.get(id) ?? "");
				conversationArchived.set(child, false);
				submissionsByConversation.set(child, []);
				return child;
			},
			patchMeta: async (
				id: ConversationId,
				patch: {
					name?: string | null;
					archived?: boolean;
					sharing?: Sharing | null;
				},
			) => {
				record("conversations.patchMeta", id, patch);
				const current =
					metas.get(id) ??
					({
						...emptyMeta(),
						owner: conversationOwners.get(id),
						name: conversationNames.get(id),
					} as SessionMeta);
				const next: SessionMeta = {
					...current,
					...(patch.name === undefined ? {} : { name: patch.name ?? undefined }),
					...(patch.archived === undefined ? {} : { archived: patch.archived }),
					...(patch.sharing === undefined
						? {}
						: patch.sharing === null
							? { sharing: undefined }
							: { sharing: patch.sharing }),
				};
				metas.set(id, next);
				conversationArchived.set(id, next.archived);
				return next;
			},
			// Sittings (core 0.16.0): stubs recording the calls; the gateway
			// never drives them, but the SigrunHost type requires them.
			setAutoName: async (
				id: ConversationId,
				title: string,
			) => {
				record("conversations.setAutoName", id, title);
				const current = metas.get(id) ?? emptyMeta();
				const next: SessionMeta = { ...current, autoName: title };
				metas.set(id, next);
				return { applied: next.name === undefined };
			},
			markContext: async (
				id: ConversationId,
				mark: { at: EntryId; label: string },
			) => {
				record("conversations.markContext", id, mark);
				return { entryId: 0 as EntryId };
			},
			upload: async (
				id: ConversationId,
				file: { name: string; mime?: string; bytes: Uint8Array },
			) => {
				record("conversations.upload", id, file.name);
				const map =
					filesByConversation.get(id) ?? new Map<string, { bytes: Uint8Array; mime?: string }>();
				filesByConversation.set(id, map);
				const path = `uploads/${id}/${file.name}`;
				map.set(path, { bytes: file.bytes, mime: file.mime });
				return { path };
			},
			readFile: async (id: ConversationId, path: string) => {
				record("conversations.readFile", id, path);
				const file = filesByConversation.get(id)?.get(path);
				if (file === undefined) {
					throw new Error(`fake host: no file at ${path}`);
				}
				return { bytes: file.bytes, mime: file.mime };
			},
			// The trusted transcript reads (core 0.6.0): the gateway never
			// reads entries, so the fake serves an empty history.
			entries: async (id: ConversationId) => {
				record("conversations.entries", id);
				return { items: [] };
			},
			entry: async (id: ConversationId, entryId: EntryId) => {
				record("conversations.entry", id, entryId);
				return undefined;
			},
		},

		users: {
			list: async () => {
				record("users.list");
				if (!claimed) return [];
				return [...directory.values()];
			},
			get: async (user: string) => {
				record("users.get", user);
				return directory.get(user);
			},
		},

		access: {
			accessOf: async (
				principal: Principal | { readonly user: string },
				resource: { owner?: string; sharing?: Sharing },
			): Promise<Access> => {
				record("access.accessOf", principal, resource);
				return accessOf(
					{
						user: "user" in principal ? principal.user : undefined,
						// The fake has no superusers; the host contract trusts
						// in-process callers, and the engine passes the
						// principal it resolved from the directory.
						superuser: false,
					},
					resource,
				);
			},
		},

		identity: {
			actingUser: async (id: ConversationId) => {
				record("identity.actingUser", id);
				return conversationOwners.get(id);
			},
		},

		// External account links (multi-user M3a): the single owner of chat
		// identity links, with core's conflict and unknown-user semantics.
		accounts: {
			lookup: async (provider: string, subject: string) => {
				record("accounts.lookup", provider, subject);
				return accountLinks.get(`${provider}:${subject}`);
			},
			link: async (
				provider: string,
				subject: string,
				user: string,
				via: "login" | "self" | "pairing" | "admin",
			) => {
				record("accounts.link", provider, subject, user, via);
				const key = `${provider}:${subject}`;
				if (!directory.has(user)) {
					throw new Error(`unknown user "${user}"`);
				}
				const existing = accountLinks.get(key);
				if (existing !== undefined) {
					if (existing.user === user) return existing;
					throw new Error(
						`account_link_conflict: ${provider} is linked to another user`,
					);
				}
				const row: AccountLinkWire = {
					provider,
					subject,
					user,
					linkedAt: 0,
					via,
				};
				accountLinks.set(key, row);
				return row;
			},
			unlink: async (provider: string, subject: string) => {
				record("accounts.unlink", provider, subject);
				return accountLinks.delete(`${provider}:${subject}`);
			},
			listForUser: async (user: string) => {
				record("accounts.listForUser", user);
				return [...accountLinks.values()].filter(
						(row) => row.user === user,
				);
			},
		},

		surfaces: {
			// The engine declares no surfaces (the status route is a route,
			// not a view); the host contract's member exists so the shape
			// is whole.
			changed: (id: string, key: string) => {
				record("surfaces.changed", id, key);
			},
		},

		models: {
			list: async () => {
				record("models.list");
				return models;
			},
			// The gateway never completes on behalf of extensions; the fake
			// fails loudly rather than invent a model answer.
			complete: async () => {
				throw new Error("fake host: no model completion");
			},
			// No local providers in the fake: everything reads not-local.
			isLocal: () => false,
		},

		embeddings: {
			async embed() {
				return { ok: false, code: "no_model", message: "no embedding model is configured" };
			},
			async list() {
				return [];
			},
		},
		commands: {
			list: async () => {
				record("commands.list");
				return commands;
			},
			run: async (
				id: ConversationId,
				name: string,
				args: string,
				opts: { user: string },
			) => {
				record("commands.run", id, name, args, opts);
				return {};
			},
		},
	};

	// Metas: the map `meta`/`patchMeta` read/write (seeded lazily per
	// conversation from the owner/name records).
	const metas = new Map<ConversationId, SessionMeta>();

	const fake: FakeHost = {
		...host,
		get declaredSettings() { return declaredSettings; },
		calls,
		context: HANDLER_CONTEXT,
		setClaimed: (value: boolean) => {
			claimed = value;
		},
		pushView: (id: ConversationId, view: ConversationViewWire) => {
			for (const watcher of watchList) {
				if (watcher.id === id) watcher.listener(view);
			}
		},
		watchCount: (id: ConversationId): number =>
			watchList.filter((watcher) => watcher.id === id).length,
		interactions,
		metas,
		answerWithSecret: (
			conversationId: ConversationId,
			callId: string,
			values: Record<string, string>,
			opts?: { readonly user?: string },
		): InteractionRecord => {
			record("answerWithSecret", conversationId, callId);
			const key = `${conversationId}:${callId}`;
			const stored = interactions.get(key);
			if (stored === undefined) throw new Error(`no interaction ${key}`);
			const masked = Object.fromEntries(
				Object.keys(values).map((name) => [name, SECRET_MASK]),
			);
			const answered: InteractionRecord = {
				...stored,
				status: "answered",
				answer: { values: masked },
				answeredBy: "human",
				...(opts?.user === undefined ? {} : { answeredByUser: opts.user }),
			};
			interactions.set(key, answered);
			secretDeliveries.set(key, { ...values });
			return answered;
		},
		accountLinks: () => [...accountLinks.values()],
		close: async () => {
			// Only the dir the host OWNED (a temp dir) is removed; a
			// caller-supplied storesDir is the caller's to manage.
			if (opts.storesDir !== undefined) return;
			await rm(storesDir, { recursive: true, force: true });
		},
	};
	return fake;
}
