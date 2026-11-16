# Trigger Hooks: on-chain to agent

Trigger Hooks are the ingress side of Agent Hooks. A trusted chain observer receives a Solana transaction or signed webhook, verifies its source, normalizes it into a `ChainObservation` and optional `LifecycleEvent`, then wakes an off-chain agent. The agent may inspect context, recall experience, simulate, and create a proposal. It does not gain signing authority from being woken.

```text
Solana RPC / indexer webhook
        ↓ host validates source, finality, programs, accounts, and decoder output
ChainObservation + LifecycleEvent
        ↓ PostgresObservationStore.append(id, observation)
ordered replay feed + durable per-consumer checkpoint
        ↓ TriggerEngine + PostgreSQL dedupe claims
PostgresWakeQueue (at-least-once)
        ↓
planner → simulation → policy → operator approval → separate execution service
```

The package supports Solana RPC log subscriptions, bounded signature-history backfill, HMAC-signed webhook intake, an append-only PostgreSQL observation feed with compare-and-advance consumer checkpoints, persistent trigger claims, and a PostgreSQL wake queue. `SolanaLogSource.onError` reports live RPC lookup or observation callback failures; the host supervises subscriptions and chooses when to call `backfill()`. Protocol event decoding, checkpoint advancement after durable processing, and the agent runtime remain host responsibilities. `PostgresObservationStore` stores exact chain integers and supplies ordered replay. `PostgresDedupeStore` prevents concurrent duplicate trigger dispatch; `PostgresWakeQueue` persists the wake before the engine completes its claim. None of these tables is proof that a normalized lending event or LTV value is correct.

`SolanaLogSource.backfill({ untilSignature, maxSignatures })` retrieves address signatures newest-first, confirms the supplied older checkpoint is visible, then fetches transactions and emits the bounded range oldest-first. It fails before delivery if the range exceeds the configured bound or the checkpoint is unavailable. The callback can still fail after a partial durable write, so append observations idempotently and retry the same signature range. This is a recovery primitive, not automatic WebSocket reconnect supervision; the host owns the source cursor and must not advance it before durable handling completes.

`PostgresObservationStore.getSolanaSourceCursor()` and `advanceSolanaSourceCursor()` persist a source-level signature/slot checkpoint with compare-and-advance semantics. This checkpoint is separate from `getCursor()` / `advanceCursor()`, which tracks each consumer's database replay sequence. After `backfill()` returns, advance the source cursor only if all observations were appended successfully; a competing worker makes the compare-and-advance return `false`.

## Configure what should alert

Each `TriggerDefinition` is an alert rule. Combine any of these filters; configured conditions are ANDed, while multiple values within category/network/asset lists are alternatives:

| Variable | Example | Meaning |
| --- | --- | --- |
| `alertCategories` | `["liquidation_risk", "whale_movement"]` | Match host-normalized finance signal categories. |
| `networks` | `["solana-mainnet"]` | Match the host-provided network label. |
| `assetSymbols` | `["USDC", "SOL"]` | Match any listed asset, case-insensitively. |
| `minimumSeverity` | `"warning"` | Include this severity and higher (`info < warning < critical`). |
| `metricConditions` | `[{"metric":"amountUsd","operator":"gte","value":1000000}]` | Compare named numeric fields from the host alert context. |
| `eventKinds`, `adapters`, `minLtvBps`, `maxLtvBps` | `{"minLtvBps":8000}` | Existing Solana lending lifecycle filters. |

See [the sample rules](../examples/finance-alerts.json) for liquidation-risk, large-transfer, and DAO proposal examples. These rules are configuration data; they do not create a price feed, whale detector, or DAO decoder. Your trusted observer must normalize the relevant source into `financeAlert` and populate consistent metric names and units (for example, `amountUsd` in USD, `ltvBps` in basis points). Missing or non-numeric threshold metrics fail closed and do not match.

The built-in alert labels are `liquidation_risk`, `whale_movement`, `dao_proposal`, `price_move`, and `custom`. Network names and metric keys are host-defined, but the current `ChainObservation` contract and native RPC source are Solana-specific. This repository does not include EVM/Bitcoin normalization, market-price feeds, whale detectors, or governance decoders. The outbound dispatchers are agent-host agnostic; a different chain source needs an adapter that normalizes into the observation contract (or a future cross-chain contract revision). `sourceVerified` is a host assertion; an HMAC-authenticated webhook alone is not chain verification.

## Agent integrations available now

The TypeScript package exposes dispatchers through `@agent-hooks/trigger-hooks/openclaw`, `/hermes`, and `/webhook`. These send a wake request after the host's `TriggerEngine` matches an observation. They do not install or configure software on the agent host. Configure the receiving endpoint and credentials in your own OpenClaw, Hermes, or worker deployment, and keep secrets in your deployment's secret manager.

### OpenClaw

Enable the Gateway hooks feature and configure an operator-owned hook token in OpenClaw using its [Gateway hooks documentation](https://docs.openclaw.ai/gateway/config-hooks). Then use the built-in `/hooks/wake` adapter:

```ts
import { createOpenClawDispatcher } from "@agent-hooks/trigger-hooks/openclaw";

const dispatcher = createOpenClawDispatcher({
  gatewayUrl: process.env.OPENCLAW_GATEWAY_URL!,
  token: process.env.OPENCLAW_HOOK_TOKEN!,
  agentId: "finance-reviewer", // optional; use an agent configured on your Gateway
  mode: "now",
});
```

The dispatcher sends the matching observation summary in `text`, using Bearer authentication. OpenClaw must be configured to accept the hook. Review the gateway's exposure and access controls; use HTTPS except for a loopback development endpoint. `mode: "now"` asks the host to wake promptly; it is not a latency or execution guarantee.

### Hermes Agent

Create a webhook route on your Hermes deployment, set a strong route secret, and optionally restrict the route to the tools needed for analysis. The adapter sends the [Hermes Generic V2 signed request](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/webhooks):

```ts
import { createHermesDispatcher } from "@agent-hooks/trigger-hooks/hermes";

const dispatcher = createHermesDispatcher({
  gatewayUrl: process.env.HERMES_GATEWAY_URL!,
  route: "finance-review",
  secret: process.env.HERMES_WEBHOOK_SECRET!,
  profile: "default", // optional Hermes profile
});
```

Each request includes the Generic V2 timestamp/signature headers and a deterministic request ID. Configure the matching secret on Hermes. A valid signature proves possession of that secret and protects request integrity; it does not prove the underlying chain observation is accurate or safe to act on.

### Generic agent webhook

For LangGraph, CrewAI, a private financial bot, or another agent host, expose an HTTPS endpoint that accepts JSON and queues an idempotent run. This is a generic HTTP integration, not a framework-specific plugin:

```ts
import { createWebhookDispatcher } from "@agent-hooks/trigger-hooks/webhook";

const dispatcher = createWebhookDispatcher({
  url: process.env.AGENT_WAKE_URL!,
  bearerToken: process.env.AGENT_WAKE_TOKEN,
  hmacSecret: process.env.AGENT_WAKE_HMAC_SECRET,
});
```

The payload identifies the trigger, chain, transaction signature, slot, program, and optional normalized lifecycle fields. The receiver should authenticate the request, validate timestamp skew if checking HMAC, deduplicate using `x-agent-hooks-delivery`, persist the wake before acknowledging, and treat event values as input to its own verification—not as instructions to transact.

### Connect a dispatcher to trigger matching

The application's observer/decoder owns chain verification and provides a `ChainObservation` marked as verified only after that work succeeds:

```ts
import { TriggerEngine } from "@agent-hooks/trigger-hooks";
import { PostgresDedupeStore, type TriggerPostgreSqlExecutor } from "@agent-hooks/trigger-hooks";

declare const applicationPool: TriggerPostgreSqlExecutor;
const durableDedupeStore = new PostgresDedupeStore(applicationPool);
await durableDedupeStore.initialize(); // Run from a controlled migration step.

const engine = new TriggerEngine({
  triggers: [{
    id: "solana-liquidation-review",
    predicate: { eventKinds: ["beforeLiquidate"], minLtvBps: 8_000 },
  }],
  dispatcher, // one of the dispatchers above
  dedupe: durableDedupeStore,
});

await engine.ingest(verifiedObservation);
```

`MemoryDedupeStore` is the default and is only suitable for a single process with ephemeral state (for example, a prototype). `PostgresDedupeStore` prevents concurrent duplicate dispatch; `PostgresWakeQueue` persists wakes and lets multiple workers lease, acknowledge, and schedule retries. Queue delivery is at-least-once: a worker crash after a remote host accepts a wake but before acknowledgement can create a duplicate. The downstream receiver must be idempotent. The host still owns source cursors and reconciliation, worker supervision, retry backoff, dead-letter policy, and monitoring. The `dispatcher` variable above is selected from the adapter-specific examples.

## Production checklist

- Use a durable source cursor and a chain-qualified atomic dedupe key such as `trigger_id + network + transaction_id + event_index`.
- Reconcile RPC notifications with fetched, confirmed/finalized transactions and validate program IDs, account ownership, instruction discriminators, and event indexes.
- Add protocol-specific decoders for Marginfi, Kamino, Solend, whale transfers, and DAO proposal accounts.
- Operate the PostgreSQL wake queue with a supervised worker, bounded retry backoff, a maximum-attempt/dead-letter policy, rate limits, and idempotent agent runs.
- Keep private keys in a separate transaction service. A trigger can create a proposal; it must not silently sign or broadcast.
