# `@agent-hooks/trigger-hooks`

Solana-first event ingress and TypeScript adapters for waking an off-chain agent when a verified observation matches a deterministic trigger.

| Target | Adapter | Transport |
| --- | --- | --- |
| [OpenClaw Gateway](https://docs.openclaw.ai/gateway/config-hooks) | `@agent-hooks/trigger-hooks/openclaw` | Bearer-authenticated `/hooks/wake` |
| [Hermes Agent](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/webhooks) | `@agent-hooks/trigger-hooks/hermes` | Signed Generic V2 webhook |
| LangGraph, CrewAI, custom worker | `@agent-hooks/trigger-hooks/webhook` | HTTPS JSON, optional bearer token and HMAC |
| Agent-created Solana token proposal | `@agent-hooks/trigger-hooks/launch-proposals` | Authenticated request to Rust Trigger Service; human review required |
| Autonomous Agent Economy events | `@agent-hooks/trigger-hooks/aae` | Signed, idempotent notification webhook for versioned Rust economy events |
| Approved fixed-supply Solana token launch | `@agent-hooks/trigger-hooks/token-launch` | Token transaction sent only through an explicitly invoked connected wallet |

These are outbound dispatchers: configure the receiving endpoint on your own agent host. LangGraph and CrewAI are webhook-compatible examples, not bundled framework plugins.

For AAE economy events, use the explicit `@agent-hooks/trigger-hooks/aae` adapter. AAE currently exposes match snapshots/projections over SSE, not individual coordinator event records, so an AAE-side event sink/outbox is required before live delivery. See the [AAE integration guide](../../docs/integrations/aae.md).

## Install

The package is configured for public npm publication, but has not been published yet. For development inside this repository:

```bash
pnpm install
pnpm --filter @agent-hooks/trigger-hooks build
```

After a release, install with `npm install @agent-hooks/trigger-hooks`. The package requires Node.js 22 or newer. Its Solana event types import `@agent-hooks/contracts`, which is currently a workspace dependency; publishing/releasing this package requires that dependency to be independently resolvable from npm.

### npm release path

This repository has not published either package. Before the first public release, an npm maintainer needs to:

1. Confirm the `@agent-hooks` npm organization and release permissions, then build and publish `@agent-hooks/contracts` first (currently version `0.1.0`).
2. Build `@agent-hooks/trigger-hooks`, inspect its packed contents with `pnpm --filter @agent-hooks/trigger-hooks pack:check`, and confirm its packed dependency points to a released `@agent-hooks/contracts` version—not a workspace-only specifier.
3. Publish the trigger package only after the tarball can install in a clean external TypeScript project. Verify all three adapter subpath imports from the installed tarball and keep the published README, license, and declarations in the package.
4. For later releases, increment package versions intentionally and publish the contracts dependency before any consumer that requires its new API. Do not commit npm tokens; use the maintainer's trusted publishing or local npm login flow.

The `pack:check` script currently runs `npm pack --dry-run`; it is a contents preview, not proof that the package installs outside this pnpm workspace. The `prepack` lifecycle runs this package's tests and build when pnpm packs it.

## Choose an agent dispatcher

```ts
import { createOpenClawDispatcher } from "@agent-hooks/trigger-hooks/openclaw";

const openclaw = createOpenClawDispatcher({
  gatewayUrl: process.env.OPENCLAW_GATEWAY_URL!,
  token: process.env.OPENCLAW_HOOK_TOKEN!,
  agentId: "finance-reviewer",
  mode: "now",
});
```

Or configure Hermes:

```ts
import { createHermesDispatcher } from "@agent-hooks/trigger-hooks/hermes";

const hermes = createHermesDispatcher({
  gatewayUrl: process.env.HERMES_GATEWAY_URL!,
  route: "finance-review",
  secret: process.env.HERMES_WEBHOOK_SECRET!,
});
```

Or send to your own worker endpoint:

```ts
import { createWebhookDispatcher } from "@agent-hooks/trigger-hooks/webhook";

const customAgent = createWebhookDispatcher({
  url: process.env.AGENT_WAKE_URL!,
  bearerToken: process.env.AGENT_WAKE_TOKEN,
  hmacSecret: process.env.AGENT_WAKE_HMAC_SECRET,
});
```

Use exactly one dispatcher as the `TriggerEngine`'s `dispatcher`. URLs must use HTTPS except for loopback development addresses. Never commit tokens or webhook secrets.

## Agent-authored token launch proposals

Expose this client only as a narrow tool in your agent runtime. It submits a validated, fingerprinted request to the Rust service using a separate agent credential:

```ts
import { createTokenLaunchProposalClient } from "@agent-hooks/trigger-hooks/launch-proposals";

const launchClient = createTokenLaunchProposalClient({
  serviceUrl: process.env.TRIGGER_SERVICE_URL!,
  agentToken: process.env.TRIGGER_AGENT_TOKEN!,
});

const proposal = await launchClient.propose({
  name: "Example Finance Token",
  symbol: "EFT",
  decimals: 6,
  initialSupply: 1_000_000_000n, // exact integer base units
  network: "devnet",
  metadataUri: "https://example.com/token.json",
});
console.log(proposal.id, proposal.status); // pending_review
```

An independent reviewer credential is required to approve/reject the proposal. The Rust service only stores/reviews proposals. A separate TypeScript wallet helper can assemble a classic SPL fixed-supply mint transaction from an approved proposal and invoke the connected wallet adapter; the wallet signs and pays, and the helper checks the RPC genesis hash against the proposal's cluster. Keep this call behind an explicit human-facing launch action. Test on devnet first.

```ts
import { Connection } from "@solana/web3.js";
import { launchApprovedToken } from "@agent-hooks/trigger-hooks/token-launch";

// `proposal` came from the reviewer-controlled service; `wallet` is the
// connected wallet adapter. Render every value below to the user first.
const result = await launchApprovedToken(
  proposal,
  wallet,
  new Connection(process.env.SOLANA_RPC_URL!, "confirmed"),
  { async confirm(details) { return await showReviewDialog(details); } },
);
console.log(result.mintAddress, result.signature, result.explorerUrl);
```

The helper recomputes the Rust service's canonical request fingerprint and requires an explicit UI confirmation callback before it contacts the RPC or wallet. The v1 transaction creates a standard SPL mint, creates the launcher's associated token account, mints the exact approved base-unit supply, then permanently revokes mint authority. It does not create a DEX pool, establish liquidity, or place/route trades. Although proposals include a metadata URI for the host workflow, this v1 transaction does not register that URI on-chain. Audit the transaction in the wallet before signing; mainnet execution spends SOL and creates a public asset. See the [Rust service setup](../../packages/trigger-service/README.md).

## Match and deliver a trigger

```ts
import {
  MemoryDedupeStore,
  TriggerEngine,
  type ChainObservation,
} from "@agent-hooks/trigger-hooks";
import { createOpenClawDispatcher } from "@agent-hooks/trigger-hooks/openclaw";

const engine = new TriggerEngine({
  triggers: [{
    id: "liquidation-review",
    predicate: { eventKinds: ["beforeLiquidate"], minLtvBps: 8_000 },
  }],
  dispatcher: createOpenClawDispatcher({
    gatewayUrl: process.env.OPENCLAW_GATEWAY_URL!,
    token: process.env.OPENCLAW_HOOK_TOKEN!,
  }),
  // Demo only. Supply an atomic durable store in a multi-process deployment.
  dedupe: new MemoryDedupeStore(),
});

declare const verifiedObservation: ChainObservation; // produced by your trusted observer/decoder
await engine.ingest(verifiedObservation);
```

`TriggerEngine` rejects observations unless `sourceVerified` is true, checks deterministic predicates, and uses the injected dedupe store before calling the dispatcher. The boolean is an assertion supplied by the host—not a cryptographic proof. `SolanaLogSource` filters logs for a subscribed program but does not decode Marginfi/Kamino/Solend events or independently verify account ownership, whale transfer meaning, or DAO proposal state.

For durable observation replay, pass a stable, chain-qualified event ID to `PostgresObservationStore.append(id, observation)`. Its ordered `readAfter(cursor, limit)` pages preserve exact slot/oracle integers and reject an ID reused for changed source content. Replays may update `receivedAt` without creating a content conflict. The store preserves the host's `sourceVerified` flag; it does not establish chain truth or fetch gaps from an RPC/indexer.

The observation feed cursor (`getCursor`) belongs to one downstream consumer and advances by committed database sequence. The Solana source cursor (`getSolanaSourceCursor`) belongs to one listener identity and advances by chain signature/slot after source recovery. Keep them separate: one RPC observation stream can serve multiple independent agents.

```ts
import { PostgresObservationStore } from "@agent-hooks/trigger-hooks";

const observations = new PostgresObservationStore(applicationPool);
await observations.initialize(); // Run from a controlled migration step.
await observations.append(
  `solana:mainnet-beta:${observation.source}:${observation.signature}:${observation.programId}`,
  observation,
);

const consumerId = "harbor-trigger-worker";
let cursor = await observations.getCursor(consumerId);
for (const record of await observations.readAfter(cursor, 100)) {
  if (record.observation.sourceVerified) {
    await engine.ingest(record.observation); // Use PostgresWakeQueue as dispatcher for durable delivery.
  } else {
    await recordUnverifiedForReview(record); // Never send unverified observations to the trigger engine.
  }
  if (!await observations.advanceCursor(consumerId, cursor, record.sequence)) {
    throw new Error("another worker advanced this consumer cursor");
  }
  cursor = record.sequence;
}
```

The store persists one compare-and-advance cursor per consumer and prevents a cursor moving beyond the committed feed. Advance it only after each observation has been durably handled. Replay remains at-least-once if a worker fails after the side effect but before checkpointing, so consumers should use `TriggerEngine`'s dedupe store and an idempotent queue.

For persistent atomic claims, inject `PostgresDedupeStore` with an application-owned PostgreSQL pool and call `initialize()` from a controlled migration step. Incomplete claims expire after five minutes by default; successful deliveries remain deduplicated until explicitly pruned. `pruneRetained(cutoff, limit)` is an operational retention choice: set the cutoff beyond the source replay/backfill horizon.

For durable delivery, use `PostgresWakeQueue` as the engine dispatcher. Apply its additive schema from a controlled migration, then let worker processes lease jobs. PostgreSQL time drives lease and retry deadlines, avoiding worker clock skew. The queue preserves exact `bigint` fields, rejects a reused dedupe key with changed content, and delivers at least once; a worker crash after the remote agent accepts a wake can still cause a repeat after lease expiry.

```ts
import { PostgresDedupeStore, PostgresWakeQueue, TriggerEngine } from "@agent-hooks/trigger-hooks";

const queue = new PostgresWakeQueue(applicationPool);
await queue.initialize(); // Run from a controlled migration step.
const engine = new TriggerEngine({ triggers, dispatcher: queue, dedupe: new PostgresDedupeStore(applicationPool) });

for (const job of await queue.claimBatch(10)) {
  try {
    await agentHostDispatcher.wake(job);
    await queue.acknowledge(job.dedupeKey, job.leaseToken);
  } catch (error) {
    await queue.retry(job.dedupeKey, job.leaseToken, error, retryDelayMs(job.attempt));
  }
}
```

The host owns the worker loop, retry backoff, maximum-attempt/dead-letter policy, and observability. Keep its agent dispatcher and credentials off the transaction signer. `pruneCompleted(cutoff, limit)` removes only completed queue rows; coordinate queue and dedupe retention with the observer's replay window.

The native source uses Solana's [WebSocket log subscription](https://solana.com/docs/rpc/websocket/logssubscribe) and fetches the transaction context at the configured commitment. Provide `onError(error, signature)` to capture live RPC lookup or observation persistence failures; without it, the source emits a process warning. The callback reports failures but does not retry or reconnect automatically.

For operator-managed recovery, `SolanaLogSource.backfill()` reads a bounded range from [getSignaturesForAddress](https://solana.com/docs/rpc/http/getsignaturesforaddress), fetches each transaction with support for transaction version 1, and emits the range oldest-first. Pass the last durably handled signature as `untilSignature`; the call verifies that checkpoint is visible before delivering any observations. It rejects gaps above `maxSignatures` (maximum 10,000) before delivery. If `onObservation` fails after some records were written, retry the same range and make persistence idempotent. The source does not detect disconnects or serialize a live listener with a backfill; the host owns reconnect detection, range selection, deduplication, and checkpoint advancement. Ethereum log subscriptions and Bitcoin block/transaction observation are not implemented here; consult the [chain integration map](../../docs/chain-integrations.md) before adding a source.

```ts
const sourceId = `solana:mainnet-beta:${programId}`;
const previous = await observations.getSolanaSourceCursor(sourceId);
const replay = await source.backfill({ untilSignature: previous?.signature, maxSignatures: 5_000 });
if (replay.newestSignature && replay.newestSlot !== null) {
  const advanced = await observations.advanceSolanaSourceCursor(sourceId, previous, {
    signature: replay.newestSignature,
    slot: replay.newestSlot,
  });
  if (!advanced) throw new Error("another recovery worker advanced the source cursor");
}
```

## Delivery and trust boundaries

- Delivery is at-least-once, not exactly-once. A failed dispatch releases its dedupe claim so the host can retry; the receiving worker must be idempotent.
- `MemoryDedupeStore` is process-local and volatile. `PostgresDedupeStore` supplies atomic expiring claims; `PostgresWakeQueue` supplies durable leases, acknowledgement, retry scheduling, and completed-row cleanup. Neither is a source cursor or chain observation log. Production still requires replay/reconciliation, a host worker, retry/dead-letter policy, monitoring, and idempotent receiver behavior.
- HMAC authenticates payload integrity between parties that share the secret; it does not establish source-chain truth. Validate RPC/indexer results and decode protocol events before creating trusted observations.
- Endpoint validation: dispatchers require HTTPS except for `localhost`, `127.0.0.1`, `::1` and `[::1]`. They send `redirect: "error"`, so a 3xx response fails the wake instead of being followed to another host, and an empty bearer token or HMAC secret is rejected when the dispatcher is created rather than silently sending an unsigned wake.
- A wake asks an agent to inspect an event. Keep the agent's analysis tools separate from signing authority; proposal, simulation, policy, human approval, and transaction execution belong in separately controlled services.

See the repository's [Trigger Hooks integration guide](../../docs/trigger-hooks.md), [architecture](../../docs/architecture.md), and [security assumptions](../../docs/security.md).
