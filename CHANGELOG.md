# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.53] - 2026-12-28

### Changed

- **`send_message` waits for the receipt on an event, not a 25 ms poll.**

  The tool re-read the ledger every 25 ms for up to 30 s to learn whether the
  platform took the message. The delivery worker is the only writer of a
  terminal state, so the poll could only rediscover what the worker already
  knew — and a slow confirmation spun the tool, and the run, for the whole
  bound. The worker now reports every terminal outcome through `onSettled` and
  the tool is resolved from it, returning the moment the answer exists.

  The ledger read survives in two honest places: a row already terminal when
  the wait begins, and a caller with no waiter wired (the integration tests).

## [0.1.52] - 2026-12-26

### Changed

- Every schema is built with pi-schema instead of TypeBox. pi-durable 1.5.0 dropped TypeBox for its own library, and 1.12.0's tool and published-hook contracts are typed through `JsonSchema` and validated with pi-schema's `compile`, so the host no longer carries a compatible TypeBox copy. No behaviour change: objects stay open, and the emitted JSON Schema keeps the same shape apart from pi-schema's own rendering of a literal union (`{ enum }` where TypeBox wrote an `anyOf` of consts). `typebox` is no longer a dependency.

## [0.1.51] - 2026-12-26

### Changed

- pi-durable 1.6.1 tagged tool parks flat (`result.kind`), so the tools suite's no-park helper tests the tag instead of the old nested shape. No gateway tool parks; the helper keeps asserting that by throwing.
- pi-durable 1.12.0, pi-ai 1.12.0 and chord 1.12.0, with the declared peers moved to `~1.12.0` and the dev pins to `1.12.0` — the shape a 1.12.0 host requires, since its loader quarantines an extension whose declared peer excludes the running host and treats pi-durable as an EXACT host module.
- The dev toolchain moves with the family: TypeScript 7.1.2 and vitest 5.1.2.

## [0.1.50] - 2026-12-13

### Fixed
- The fake host in the tests satisfies the host contract core 0.23.0
  added (`spillHints`), so the typecheck passes again. No runtime change.

## [0.1.49] - 2026-11-24

### Changed

- pi-durable 1.6.0 (and the chord 1.6.0 it pulls in). chord moved `Context`,
  `Draft`, `JsonValue` and `copyJson` off its root into
  `@earendil-works/chord/context`, `/delta` and `/json`, so imports point
  there; a tool's `execute()` may now return a `ToolPark` instead of a
  result, so callers that annotate or read a result handle the union.
  The declared `@earendil-works/*` peers are raised to `~1.6.0`, which is
  what makes this release installable under a 1.6.0 host.

## [0.1.47] - 2026-11-15
- The @sigrun/shared peer gains the 0.20.2 line (companion to
  sigrun-core 0.20.2, second re-cut of 0.20.0). No runtime change.

## [0.1.46] - 2026-11-15
- The @sigrun/shared peer gains the 0.20.1 line (companion to
  sigrun-core 0.20.1, the re-cut of 0.20.0). No runtime change.

## [0.1.45] - 2026-11-15
- The @sigrun/shared peer gains the 0.20.0 line (companion to
  sigrun-core 0.20.0 — attachments by kind, bounded recall queries,
  crash guards). No runtime change.

## [0.1.44] - 2026-11-15
- The @sigrun/shared peer gains the 0.19.1 line (companion to
  sigrun-core 0.19.1); check-manifest's allowed line widens with it.
  No runtime change.

## [0.1.43] - 2026-11-15
- The @sigrun/shared peer gains the 0.19.0 line (companion to
  sigrun-core 0.19.0); check-manifest's allowed line widens with it.
  No runtime change.

## [0.1.42] - 2026-11-15
- The @sigrun/shared peer gains the 0.18.1 line (companion to
  sigrun-core 0.18.1); check-manifest's allowed line widens with it.
  No runtime change.

## [0.1.41] - 2026-11-14
- The @sigrun/shared peer gains the 0.18.0 line (companion to
  sigrun-core 0.18.0); check-manifest's allowed line widens with it.
  No runtime change.

## [0.1.39] - 2026-11-12
- The @sigrun/shared peer gains the 0.16.1 line (companion to
  sigrun-core 0.16.1); check-manifest's allowed line widens with it.
  No runtime change.

## [0.1.38] - 2026-11-12
- The @sigrun/shared peer gains the 0.16.0 line (companion to
  sigrun-core 0.16.0, the sittings release); check-manifest's
  allowed line widens with it. No runtime change.

## [0.1.37] - 2026-11-11
- The @sigrun/shared peer gains the 0.15.0 line (companion to
  sigrun-core 0.15.0, the settings-split release); check-manifest's
  allowed line widens with it. No runtime change.

## [0.1.36] - 2026-11-11
- The @sigrun/shared peer gains the 0.14.0 line (companion to
  sigrun-core 0.14.0, the settings quick-fixes release); check-manifest's
  allowed line widens with it. No runtime change.

## [0.1.29] - 2026-11-09
- The @sigrun/shared peer gains the 0.12.0 line (companion to
  sigrun-core 0.12.0, the embedding-providers release); check-manifest's
  allowed line widens with it. No runtime change.

## [0.1.28] - 2026-11-08
- The @sigrun/shared peer gains the 0.11.6 line (companion to
  sigrun-core 0.11.6, the CI-noise release); check-manifest's allowed
  line widens with it. No runtime change.

## [0.1.27] - 2026-11-08
- Tell the chat when its conversation was deleted: the chat surface
  sees a deleted-notice code when a submission is refused with
  `conversation_deleted` (requires sigrun core's deleted-conversations
  release; older cores keep the plain error).
- The @sigrun/shared peer gains the 0.11.5 line (companion to
  sigrun-core 0.11.5); check-manifest's allowed line widens with it.

## [0.1.26] - 2026-11-08
- The @sigrun/shared peer gains the 0.11.4 line (companion to
  sigrun-core 0.11.4, continue after a failed run); check-manifest's
  allowed line widens with it. No runtime change.

## [0.1.25] - 2026-11-08
- The @sigrun/shared peer gains the 0.11.3 line (companion to
  sigrun-core 0.11.3); check-manifest's allowed line widens with it. No
  runtime change.

## [0.1.24] - 2026-11-08
- The @sigrun/shared peer gains the 0.11.2 line (companion to
  sigrun-core 0.11.2); check-manifest's allowed line widens with it. No
  runtime change.

## [0.1.23] - 2026-11-07
- The @sigrun/shared peer gains the 0.11.1 line (companion to sigrun-core
  0.11.1); check-manifest's allowed line widens with it. No runtime change.

## [0.1.22] - 2026-11-07

### Changed

- peer pi-durable/pi-ai/chord ~1.5.0 (requires sigrun 0.11.0); @sigrun/shared accepts 0.11.0. The pi-durable 1.5.0 line (0.1.21's registry tarball still carries the 1.4-era peers; this release supersedes it for the 0.11.0 family).

## [0.1.35] - 2026-11-10
- The @sigrun/shared peer gains the 0.13.4 line (companion to
  sigrun-core 0.13.4, the image-only release); check-manifest's allowed
  line widens with it. No runtime change.

## [0.1.34] - 2026-11-10
- The @sigrun/shared peer gains the 0.13.3 line (companion to
  sigrun-core 0.13.3); check-manifest's allowed line widens with it. No
  runtime change.

## [0.1.33] - 2026-11-10
- The @sigrun/shared peer gains the 0.13.2 line (companion to
  sigrun-core 0.13.2); check-manifest's allowed line widens with it. No
  runtime change.

## [0.1.32] - 2026-11-10
- The @sigrun/shared peer gains the 0.13.1 line (companion to
  sigrun-core 0.13.1); check-manifest's allowed line widens with it. No
  runtime change.

## [0.1.31] - 2026-11-09
- check-manifest widens the `@sigrun/shared` peer pin to 0.13.0 (the v0.1.30 tag's test job failed on the stale pin before publishing, so the version was never live).

## [0.1.30] - 2026-11-09

### Changed

- Channels, media and notify settings are declared as a JSON Schema via
  `host.settings.declare` (channels as a table keyed by id, groups and
  allow lists as entries) and edited as generated forms on the extension's
  settings page; the hand-written parser is gone (selfLink-from-dm and the
  anyone-requires-tools rules still apply after the checked read, group
  failures still disable only that group). Raises the `@sigrun/sigrun`
  peer floor to the settings-rework core.
- peer pi-durable/pi-ai/chord ~1.5.0 (requires sigrun 0.10.0).

## [0.1.17] - 2026-11-05
### Fixed
- `@earendil-works/pi-ai` is declared as a peer. `dist/tools.js` imports
  `Type` from it at runtime but the manifest listed only chord and
  pi-durable, so a standalone install (outside a sigrun host that links
  the module) could not resolve it. The host link masked this in
  practice; the declaration now matches the import.

## [0.1.18] - 2026-11-05
- Decline button and declined outcomes in chat: a declinable interaction record renders
  a danger-styled Decline button (any plan kind; budgeted against the channel's
  `buttons.max`, falling back to a numbered list with just the Decline row at the
  boundary), `declineFromChat` (write-access re-checked, terminal peek,
  `host.declineInteraction`), declinedVia-aware settlement edits, and the
  `Reply here to decline.` line for no-button channels. Companion to sigrun-core's
  ask-user release line; the `@sigrun/shared` peer gains the 0.9.0 line.

## [0.1.21] - 2026-11-06
- The @sigrun/shared peer gains the 0.10.2 line (companion to sigrun-core
  0.10.2); check-manifest's allowed line widens with it. No runtime change.

## [0.1.20] - 2026-11-06
- The @sigrun/shared peer gains the 0.10.1 line (companion to sigrun-core
  0.10.1); check-manifest's allowed line widens with it. No runtime change.

## [0.1.19] - 2026-11-06
- The @sigrun/shared peer gains the 0.10.0 line (companion to sigrun-core
  0.10.0); check-manifest's allowed line widens with it. No runtime change.

## [0.1.48] - 2026-11-17
- The `@sigrun/shared` peer becomes an open floor (`>=0.4.2`) instead of a
  `||` line chain (decisions C5). The floor is 0.4.2 rather than the plan's
  0.3.0 because the published 0.3.0/0.4.0/0.4.1 tarballs pack
  metadata-only with no `dist/`, so they can serve none of the exports
  this extension imports; 0.4.2 is the first line that does. `check-manifest`
  enforces the same floor. No runtime change.

## [0.1.15] - 2026-11-04
- Peer `@sigrun/shared` gains the 0.8.0 line (companion to sigrun 0.8.0's
  core-notices release). 0.1.15 was tagged before the fake host carried
  the `SigrunHost.notices` member core 0.8.0 adds, so its CI typecheck
  failed against core @main; this is the real release.

## [0.1.14] - 2026-11-04
- Peer `@sigrun/shared` gains the 0.7.0 line (companion to sigrun 0.7.0). 0.1.13 was
  tagged on a commit whose own manifest guard rejected the widened peer (the exact
  0.1.11 failure class); this is the real release.


## [0.1.12] - 2026-11-03
- 0.1.11 was tagged on a commit whose own manifest check rejected the widened peer; never published. This is the real release.

## [0.1.11] - 2026-11-03
- Peer `@sigrun/shared` gains the 0.6.1 line (no gateway-source changes).

## [0.1.10] - 2026-11-02
### Changed

- Widened the `@sigrun/shared` peer to `0.3.0 || 0.4.0 || 0.4.1 || 0.4.2 || 0.5.0 || 0.6.0`
  for the sigrun 0.6.0 release. No behaviour change.
- The test fake host carries core 0.6.0's new host members
  (`conversations.entries`/`entry`, `jobs.get`, `notify`) so the
  package typechecks against the 0.6.0 contract.

## [0.1.9] - 2026-11-02
### Fixed
- The test fake-host carries the (inert) `curation` host member the
  contract requires since sigrun 0.5.0 — the v0.1.8 tag's release run
  failed typecheck against core main. No runtime change (the peer line
  from 0.1.8 rides here; 0.1.8 never published).
## [0.1.8] - 2026-11-02
### Changed

- Widened the `@sigrun/shared` peer to `0.3.0 || 0.4.0 || 0.4.1 || 0.4.2 || 0.5.0`
  for the sigrun 0.5.0 curator release. No behaviour change.
## [0.1.7] - 2026-10-31
### Changed

- Widened the `@sigrun/shared` peer to `0.3.0 || 0.4.0 || 0.4.1 || 0.4.2` for
  the sigrun 0.4.2 dist-fix release. No behaviour change.

## [0.1.6] - 2026-10-31
### Changed

- Widened the `@sigrun/shared` peer to `0.3.0 || 0.4.0 || 0.4.1` for the
  sigrun 0.4.1 hotfix release. No behaviour change.

## [0.1.5] - 2026-10-31
### Changed

- Widened the `@sigrun/shared` peer to `0.3.0 || 0.4.0` so the gateway
  co-installs with the sigrun 0.4.0 core family (and keeps co-installing
  with 0.3.0) without `ERESOLVE`. No behaviour change.

## [0.1.4] - 2026-10-30
### Changed

- Widened the `@sigrun/shared` peer to `0.2.1 || 0.3.0` so the gateway
  co-installs with the sigrun 0.3.0 core family without `ERESOLVE`.
  No behaviour change.
- Forward-compatible with pi-durable 1.4.0 (explicit `checkpointWhen`;
  widened peer range). No behaviour change.

## [0.1.2] - 2026-10-28

### Fixed
- The interaction notifier and chat answer correlation now inspect
  records through core's non-consuming `peekInteraction` instead of the
  one-shot delivery read. The early-answer race is closed: a secret
  interaction answered in the webui before the notifier's first pass no
  longer loses the owning extension's raw-secret delivery (the gateway
  owns no delivery; regression-tested with a fixture owner).
- Home-DM settled notices report failed/aborted runs truthfully:
  `Reply ready` only for answered runs; unanswered runs read `Run ended
  without a reply` with the settle reason (empty reasons included).
  Recipient, dedup, bound-conversation suppression, and `notify.home`
  gating are unchanged.

## [0.1.1] - 2026-10-27
### Fixed
- First real publish. `0.1.0` was registered with the npm name bootstrap but
  never published: a staged `0.1.0` entry (left by the bootstrap) made the
  registry reject the release with `E409 Cannot publish over previously
  staged version`. Rejecting that entry removed the package name entirely,
  so the name was re-bootstrapped and `0.1.1` published past it. The package
  contents are the 0.1.0 contents plus the `@sigrun/shared` 0.2.0 peer.

### Changed

- `@sigrun/shared` peer follows the family 0.2.0 cut.

## [0.1.0] - 2026-10-23
### Added
- Channel supervision with retry/backoff, adapter status and pairing
  health surfaces, and bounded ordered shutdown.
- The live inbound pipeline: dedupe, allowlist/pairing/self-link access,
  DM and group routing, albums, media uploads, and chat commands.
- Durable final delivery with access re-checks, retry classification,
  crash recovery, home notifications, and one-shot job targets.
- Live response previews through adapter editing, typing fallback,
  authoritative final hand-off, and preview cleanup at shutdown.
- `send_message` and `list_chats` agent tools and the bound-chat prompt
  section.
- User-deletion cleanup for gateway identity links and home chats.
- Operator guide covering configuration, pairing, groups, jobs, and
  disabling the engine or one channel.
- Repository scaffold from the sigrun-ext-codemode shape (host modules as
  `peerDependencies` mirrored in `devDependencies`; `@sigrun/sigrun` and
  `@sigrun/shared` as `file:` devDependencies; manifest hygiene check
  wired into `npm test`; dist committed).
- The loader-contract factory: `createGateway(host)` →
  `{ extension, gateway }` with the pi-durable extension (declared name
  `gateway`) and the engine skeleton — `start` creates
  `<stateDir>/gateway/`, starts every READY channel adapter, and records
  the channel set; `stopIntake`/`stop` resolve; `health` reads `"ok"`.
- `parseGatewayConfig`/`readConfig` (live per-read parsing of
  `settings/gateway.json`; malformed channel/group blocks parse to
  `{failed}` forms without affecting siblings).
- `JsonFile<T>` state primitive (serialized updates, atomic 0600 writes,
  malformed-file errors naming the path).
- `hashId` + the scoped `createLog` logger with per-key `once` dedupe.
- `test/fake-host.ts`: the in-memory `SigrunHost` (conversations, users,
  access, identity, models, commands, interactions, stores; `fake.calls`
  ordered log, `fake.setClaimed`, `fake.pushView`).
