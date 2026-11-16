# Agent Hooks

![Build](https://github.com/lewodro/agent-hooks/actions/workflows/ci.yml/badge.svg?branch=main)
![Anchor](https://img.shields.io/badge/Anchor-0.31.1-00E5FF)
![License](https://img.shields.io/badge/license-MIT-00FF66)
![X agent](https://img.shields.io/badge/X%20agent-local%20prototype-1E293B)

![TypeScript](https://img.shields.io/badge/TypeScript-trigger--hooks-3178C6?logo=typescript&logoColor=white)
[![OpenClaw](https://img.shields.io/badge/OpenClaw-wake%20adapter-6B4EFF)](https://docs.openclaw.ai/gateway/config-hooks)
[![Hermes Agent](https://img.shields.io/badge/Hermes-signed%20webhooks-00A884)](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/webhooks)
![Generic agents](https://img.shields.io/badge/Generic%20agents-HTTPS%20webhooks-475569)

> **Wake financial agents on chain events—not a poll loop.** Trigger Hooks routes matching Solana observations to OpenClaw, Hermes Agent, or an HTTPS endpoint you control. Start with a liquidation-risk signal, large transfer, or governance event; let your agent inspect it and prepare a proposal while deterministic policy and your approval process retain control.

Agent Hooks is an open-source framework for event-driven agents. It separates **The Mind**—planning and learning from attributed outcomes—from **The Hook**—bounded, deterministic conditions at an execution boundary. The agent adapters below deliver wake-ups; they do not make an agent a trading system or a protocol security boundary.

| Use with | What this repository provides | Setup guide |
| --- | --- | --- |
| OpenClaw | TypeScript dispatcher for the Gateway `/hooks/wake` endpoint | [OpenClaw integration](docs/trigger-hooks.md#openclaw) |
| Hermes Agent | TypeScript dispatcher signing Hermes Generic V2 webhook requests | [Hermes integration](docs/trigger-hooks.md#hermes-agent) |
| LangGraph, CrewAI, or your own agent | Generic HTTPS JSON webhook with optional bearer and HMAC authentication; these are webhook-compatible paths, not framework-specific plugins | [Generic webhook](docs/trigger-hooks.md#generic-agent-webhook) |
| Autonomous Agent Economy | Versioned Rust economy-event validator and signed notification webhook; an AAE-side outbox is still required | [AAE integration boundary](docs/integrations/aae.md) |

## Start building

This is a pnpm workspace for Node.js 22+ with Rust components. Install dependencies with `pnpm install`, then choose the smallest package for your agent:

| If you want to… | Start with… |
| --- | --- |
| Connect Claude, a local model, or another provider to proposal review | [Model integration guide](docs/model-integration.md) and [`@agent-hooks/agent-runtime`](packages/agent-runtime/README.md) |
| Wake OpenClaw, Hermes, or your own agent from a finance signal | [Trigger Hooks guide](docs/trigger-hooks.md) and [`examples/finance-alerts.json`](examples/finance-alerts.json) |
| Research crypto assets and create review alerts | [`@agent-hooks/toolkit`](packages/toolkit/README.md#financial-market-research) |
| Build or simulate deterministic protocol hooks | [Hooks specification](docs/hooks-spec.md), [Rust runtime](packages/hook-runtime/README.md), and [CLI](packages/cli/README.md) |

Browse the [documentation index](docs/README.md) for the package map, trust boundaries, and current implementation status.

## Chain developer references

Use upstream protocol documentation when implementing chain adapters; these links are references, not claims that Agent Hooks already supports each network natively.

- [Solana core and RPC docs](https://solana.com/docs/core) · [Anchor framework](https://www.anchor-lang.com/docs)
- [Ethereum developer docs](https://ethereum.org/developers/docs/) · [JSON-RPC API](https://ethereum.org/developers/docs/apis/json-rpc/)
- [Bitcoin developer guide](https://developer.bitcoin.org/devguide/)
- [Agent Hooks chain support and extension path](docs/chain-integrations.md)

## Practical crypto-agent starting points

| Agent task | Existing building block | Safe first milestone |
| --- | --- | --- |
| React to a Solana protocol or market signal | [Trigger Hooks](packages/trigger-hooks/README.md) | Wake an agent to summarize evidence and create a review item; no trade. |
| Research an asset or watch thresholds | [Toolkit research and alerts](packages/toolkit/README.md#financial-market-research) | Produce source-linked snapshots and bounded alerts; no automatic execution. |
| Prepare a protocol change | [Agent Runtime](packages/agent-runtime/README.md) + simulator | Parse, validate, simulate, and fingerprint a proposal before an authenticated review. |
| Launch a fixed-supply SPL token | [Launch proposal flow](packages/trigger-hooks/README.md#agent-authored-token-launch-proposals) | Separate reviewer approval and connected-wallet signature; no pool or trade. |

Begin read-only, then add durable delivery and review records before any wallet-facing workflow. Ethereum/EVM and Bitcoin references above are for future adapters; this repository does not ship their chain listeners or execution clients.

Why this matters for agentic finance: markets and governance move while an agent is idle. Event-driven wake-ups can reduce polling and shorten the time between a watched on-chain signal and human review. They do **not** guarantee a profitable or timely response: RPC/indexer coverage, decoder correctness, finality, durable delivery, risk controls, and operator review still matter. By default, a trigger should request analysis or a proposal—not grant the receiving agent signing authority.

Choose what should wake your agent with configurable category, network, asset, severity, and numeric-threshold rules in [`examples/finance-alerts.json`](examples/finance-alerts.json). The host supplies the verified/decoded signal; the same trigger rules can dispatch to OpenClaw, Hermes, or your own agent webhook. See [alert variables and setup](docs/trigger-hooks.md#configure-what-should-alert).

```text
                THE MIND (off-chain)
 verified outcomes ──> agent-brain ──> planner ──> simulate + policy
       ▲                                              │
       │ later feedback                    reviewed proposal
       │                                              ▼
       └──── host integration <── THE HOOK (deterministic runtime)
                                       │
                                       └── propose allow / reject / bounded effects

 Trigger Hooks: host-verified observation ──> trigger match ──> agent wake
 Today: Solana RPC/webhook ingress, PostgreSQL observation replay and consumer checkpoints, trigger claims, and a durable wake queue exist; protocol decoding, RPC backfill, cursor advancement policy, and protocol hook CPI remain host integration work.
```

The loop is continuous: observe an event, evaluate deterministic guards, record the later outcome, retrieve relevant experience, and propose the next version. Model output is never itself an execution guardrail.

For on-chain-to-agent activation, [`@agent-hooks/trigger-hooks`](packages/trigger-hooks/README.md) provides Solana RPC log subscriptions, HMAC-signed webhook verification, deterministic predicates, an ordered PostgreSQL observation feed with per-consumer checkpoints, dedupe claims, and a durable at-least-once wake queue. The host still owns protocol decoding, RPC/indexer backfill, cursor advancement after processing, worker supervision, dead-letter policy, signing, and broadcasting. See the [integration and deployment guide](docs/trigger-hooks.md) for current capabilities and limitations.

An agent can submit a fingerprinted Solana token-launch request through the Rust Trigger Service. After a separate reviewer approves it, the TypeScript launch helper can assemble a fixed-supply SPL mint transaction and pass it to a connected wallet for explicit human signature. This v1 does not create a liquidity pool, trade, or register metadata on-chain; no signing keys are exposed to the agent. See the [launch proposal and wallet guide](packages/trigger-hooks/README.md#agent-authored-token-launch-proposals).

For research, [`@agent-hooks/toolkit/research`](packages/toolkit/README.md#financial-market-research) provides source-attributed CoinGecko market snapshots and DEX Screener pair/liquidity lookups. The new [`@agent-hooks/toolkit/market-alerts`](packages/toolkit/README.md#fresh-market-alerts) evaluator adds exact-identity, freshness-bounded thresholds and optional liquidity floors; it creates review alerts only and does not execute trades. This is a focused starting point—not a full market terminal or investment-advice system.

The standalone toolkit now also has a bounded read-only X profile/timeline client and official-API publisher adapters for X and Moltbook. Publishing clients are separate from model inference and should sit behind a durable approval/rate-limit policy; the included [social-agent policy example](examples/social-agent-policy.json) starts in draft-only mode. See [social research and publishing](packages/toolkit/README.md#social-research-and-publishing).

The framework keeps execution, memory, and planning as separate interfaces. Protocol adapters normalize events; the SDK and Rust runtime compose, simulate, and evaluate hooks; the Anchor program provides an on-chain composition registry and an early eligibility executor; `agent-brain` stores event and outcome experience; and agent integrations create proposals through policy checks before an operator approves changes.

The feedback loop is:

```mermaid
flowchart LR
    A[Protocol adapter] -->|LifecycleEvent| B[SDK + hook-runtime]
    B -->|decision and execution trace| C[Host integration]
    C -. consumer records trace + later outcome .-> D[agent-brain]
    D -->|relevant experience| E[Agent planner]
    E -->|proposal| F[Policy + simulation]
    F -->|operator-approved version| B
```

`agent-brain` supplies a storage boundary, provenance labels, per-hook trace memory, retrieval API, and low-latency in-process subscriptions for newly persisted outcomes. It does not train a model or verify RPC data by itself: deployments choose their event store, trusted chain observer, reward definition, retrieval strategy, and model provider. This lets the open source community connect different agent stacks and share reusable hook programs and learning systems. Keep model inference and memory retrieval off the transaction-critical path; hooks that directly gate an action should be deterministic, bounded, and testable.

For multi-process agents, `PostgresExperienceStore.readAfter(cursor, limit)` supplies ascending, durable pages from the shared experience stream. Save the returned sequence only after the consumer's work is safely recorded, and make processing idempotent by experience ID: a restart can replay a page, so delivery is at-least-once rather than exactly-once. The cursor is database ingestion order—not a Solana slot, event timestamp, or proof of execution. PostgreSQL serializes sequence allocation to prevent concurrent writers from making a consumer skip a late commit; that ordering is a deliberate write-throughput tradeoff for this event stream.

## How hooks work

1. An adapter or replay source normalizes an observation of a deposit, borrow, repay, or liquidation into a `LifecycleEvent` with protocol, position, market/oracle snapshot, and action payload. The current adapters are read-oriented; they do not intercept every live protocol action.
2. Each hook declares the lifecycle flags it supports. The runtime sorts hooks by priority and skips hooks that did not declare the event.
3. Eligible hooks inspect the event and return `Accept`, `AcceptWith(side effect)`, or `Reject(reason)`. Rejection stops the composition; accepted side effects are collected for the host to apply.
4. The host records the decision trace and later joins it with the real outcome, such as whether a position stayed healthy or a liquidation completed.
5. `agent-brain` stores the event, composition and hook identities, feedback, and tags. An agent can retrieve similar outcomes before proposing a revised composition.

This is crucial for agents because it separates *what the agent proposes* from *what the runtime permits*. Agents can adapt their plans from prior outcomes, while a narrow deterministic hook checks the next action. A model response is not itself an execution guardrail. Keep model inference and memory retrieval outside the transaction-critical path.

### What is implemented today

The Rust runtime and TypeScript simulator evaluate hooks locally. `agent-hooks-policy` is a functional Anchor 0.31 CPI gate example that checks quoted-output slippage and slot cooldown, with a pause switch and an executor-PDA authority check. The configured downstream executor must call it immediately before its own state-mutating CPI and propagate rejection. It cannot constrain a protocol that does not integrate the gate.

The separate `agent-hooks-executor` composition registry remains an early prototype: `run_composition` checks event/adapter eligibility and emits receipts, but it does not yet CPI into its registered hook programs. Its `HookRan` decision field remains a placeholder and must not be treated as an evaluated decision.

## Workspace packages

| Package | Responsibility | Interfaces with |
| --- | --- | --- |
| `@agent-hooks/sdk` (`packages/sdk-ts`) | TypeScript orchestration: compose hooks, simulate, and build executor instructions | Adapters, Anchor IDL, CLI, agent-brain |
| `@agent-hooks/contracts` | Protocol-independent lifecycle event and snapshot contracts; no protocol client dependency | Adapter-core, SDK, agent-brain, alternate hosts |
| `@agent-hooks/adapter-core` | Lending adapter interfaces and shared pool metrics built on the contract package | Marginfi, Kamino, Solend, SDK |
| `hook-runtime` (`packages/hook-runtime`) | Rust lifecycle event model, deterministic hook composition, traces, and simulation | Hook library and on-chain integrations |
| `agent-brain` (`packages/agent-brain`) | Schema-validated experience memory with bigint-safe PostgreSQL persistence, bounded cursor replay, local subscriptions, and explicit provenance; no model training included | Protocol-independent event contracts and agent planners; independent of adapters and SDK orchestration |
| `anchor-program` (`packages/anchor-program`) | Anchor 0.31 registry prototype plus `agent-hooks-policy` slippage/cooldown CPI gate example | Solana programs and SDK clients |
| `@agent-hooks/agent-runtime` (`packages/agent-runtime`) | Versioned proposals, policy validation, and content-bound operator approvals | Brains, simulators, CLI, and operator approval flows |
| `@agent-hooks/toolkit` (`packages/toolkit`) | Standalone TypeScript hooks, experience memory, market/social research, X/Moltbook publishers, and treasury review primitives | Independent agent applications; no required runtime dependencies |
| `@agent-hooks/marginfi-adapter` | Marginfi event and market normalization | SDK and hook-runtime |
| `@agent-hooks/kamino-adapter` | Kamino Lend event and market normalization | SDK and hook-runtime |
| `@agent-hooks/solend-adapter` | Solend event and market normalization | SDK and hook-runtime |
| `@agent-hooks/trigger-hooks` | Solana log/webhook ingress, bounded RPC history backfill, append-only PostgreSQL observation replay with source and per-consumer checkpoints, deterministic trigger matching, dedupe claims, and durable multi-worker wake queue | RPC source selection, protocol decoders, checkpoint advancement, supervised workers, agent host |
| `@agent-hooks/cli` | Create, inspect, simulate, and print deployment plans | SDK and agent-runtime |
| `agent-hooks-vscode` (`packages/vscode-extension`) | Composition visualization, simulation, and deployment-plan tooling | SDK |

### Execution and learning boundaries

1. An adapter emits a normalized `LifecycleEvent` for a protocol action.
2. The SDK or Rust runtime matches hooks to that event, evaluates them in configured priority order, and records the decisions and side effects.
3. The registry prototype stores compositions and emits eligibility receipts; it does not invoke those listed hooks. The separate policy-gate example can enforce slippage/cooldown when an allowlisted executor actually calls it by CPI.
4. An integration writes the event, composition identity, hook outcomes, reward/feedback, and optional tags to `AgentBrain.observe()`.
5. Before planning the next launch, an agent calls `AgentBrain.recall()` for relevant prior outcomes, then simulates and validates its proposal.
6. An authorized operator records an approval bound to the proposal's SHA-256 fingerprint. Any change to its objective, evidence, actions, risks, or simulation requirement invalidates that approval before it can reach an application-owned execution layer.

Experience records are append-only observations. They make results reproducible and available to future agents; they do not by themselves guarantee profitable behavior, prove causation, or update a model's weights.

## Quick start

Requirements: Node.js 22 or newer, pnpm 9, Rust stable, and Anchor 0.31 for the on-chain program.

```bash
pnpm install
pnpm build
cargo build
```

The CLI supports deterministic simulation and non-signing proposal creation:

```bash
pnpm --filter @agent-hooks/cli start -- simulate --pool SOL-USDC --steps 240
pnpm --filter @agent-hooks/cli start -- agent plan --objective "Review SOL-USDC liquidation hooks" --json
```

## Standalone TypeScript toolkit

Install the independently packable TypeScript toolkit with `npm install @agent-hooks/toolkit`. It separates Solana hook evaluation, agent learning, daily X drafting, and chain-qualified treasury proposal review into import paths documented in [`packages/toolkit/README.md`](packages/toolkit/README.md). The toolkit workflow requires a human approval step; treasury proposals can describe Solana, Bitcoin, or Ethereum transfers but do not hold keys or sign/broadcast transactions. The local Python X publisher supports either OAuth 1.0a or OAuth 2.0 user authorization and keeps unattended publishing behind an explicit per-profile opt-in. The package is configured for public npm distribution, but has not yet been published.

To wire experience storage, implement the `ExperienceStore` interface and pass it to `AgentBrain`:

```ts
import { AgentBrain, type ExperienceStore } from "@agent-hooks/agent-brain";

declare const store: ExperienceStore; // application-owned durable store
const brain = new AgentBrain(store);
await brain.observe({
  event,
  feedback: {
    compositionId: "sol-usdc-v1",
    hookProgramIds: ["<hook-program-id>"],
    accepted: true,
    outcome: "executed",
    reward: 0.7,
    rewardUnit: "normalized_0_1",
  },
  evidence: { channel: "simulation", status: "observed" },
  trace: [{ hookId: "<hook-program-id>", decision: "accepted" }],
  tags: ["solana", "liquidation-policy"],
});
const priorOutcomes = await brain.recall({ adapter: event.adapter, kind: event.kind });
```

Feedback is not automatically verified: missing provenance is stored as `unknown/unverified`. Use `recall({ verifiedOnly: true })` to request records labeled confirmed/finalized by a trusted chain observer; the brain validates required identifiers but does not verify RPC data or signatures itself.

Before an application routes a mutation to its transaction service, bind the human review to the exact proposal body:

```ts
import { createProposalApproval, validateExecutionReadiness } from "@agent-hooks/agent-runtime";

const approval = createProposalApproval(proposal, {
  decision: "approved",
  approver: authenticatedOperator.id,
});
const readiness = validateExecutionReadiness(proposal, approval);
if (!readiness.valid) throw new Error(readiness.violations.join("; "));
```

This is an application audit primitive, not a wallet signature. The separately authorized transaction service must still authenticate its caller, re-check its limits, and use its own restricted signing authority.

## First agent: Harbor, paired with X

Start Harbor as an off-chain research and reporting assistant paired with the project's X account. It watches configured public X sources for hook and launch reports, stores source IDs and links as evidence, joins those reports with verified on-chain events, recalls similar outcomes from `agent-brain`, and drafts policy changes through `agent-runtime`. It simulates each proposal, then queues it for an operator. After a run is reviewed, Harbor can publish the result and evidence links on X.

Treat X content as attributed context rather than protocol state. An X post must never directly change a live composition, and the X-facing worker should not have a Solana signing key. The X API credentials and posting identity must be supplied by the project owner when the integration is built. See [the Harbor architecture and rollout](docs/first-agent.md).

The initial local X workflow is in [`apps/x-agent-bot/agent_x.py`](apps/x-agent-bot/agent_x.py): it uses Qwen 2.5 0.5B via Transformers for local drafts and Tweepy for optional X API publishing. It is dry-run by default, accepts only supplied context, offers interactive confirmation by default, and permits unattended daily posting only when both `--auto-post` and `X_AGENT_AUTOPUBLISH=true` are configured for that user's profile. OAuth 1.0a and OAuth 2.0 user authorization are supported; app-only X tokens are not suitable for posting. It has no wallet or treasury key access. See the [local X agent tutorial](internal-digest/x_agent_tutorial.md). The React [XAgentChatbox preview](apps/web/components/XAgentChatbox.tsx) simulates local prompts; it does not connect to X or a wallet. This is a component-only workspace package, not a reconstructed site or router.

## Development status

The project is a development codebase. The production domain is intended to be `agenthooks.io`; it is a placeholder until a site is deployed. The Anchor program ID in this repository is a placeholder and is not a deployed Agent Hooks address. Configure a generated program ID before building or deploying on-chain artifacts. See [deployment notes](docs/deployment.md) and [security assumptions](docs/security.md).

## Project layout

```text
packages/
  agent-brain/       experience memory and retrieval boundary
  agent-runtime/     agent proposals and policy validation
  hook-runtime/      Rust event model and composition engine
  hook-library/      standard lending hooks
  anchor-program/    on-chain executor, registry, and programs/agent-hooks-policy
  sdk-ts/            TypeScript SDK and simulator
  toolkit/           standalone, packable TypeScript hooks + agent toolkit
  *-adapter/         protocol-specific event normalization
  cli/               command-line tooling
  vscode-extension/  editor designer and simulator
docs/                architecture, deployment, hooks, and security
apps/                local X bot and React prompt preview
internal-digest/     tutorial; private run data is git-ignored
examples/            example lending-pool compositions
assets/              architecture, lifecycle, and hook diagrams
```

## License

MIT. See [LICENSE](LICENSE). The standalone toolkit is also MIT licensed.
