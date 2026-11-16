import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Connection, PublicKey, type Finality, type Logs } from "@solana/web3.js";
import type { LifecycleEvent, LifecycleEventKind } from "@agent-hooks/contracts";

export { PostgresDedupeStore } from "./postgres-dedupe.js";
export type { PostgresDedupeStoreOptions, TriggerPostgreSqlExecutor } from "./postgres-dedupe.js";
export { PostgresWakeQueue } from "./postgres-queue.js";
export type { LeasedWakeRequest, PostgresWakeQueueOptions } from "./postgres-queue.js";
export { ObservationIdConflictError, PostgresObservationStore } from "./postgres-observations.js";
export type { SequencedObservation, SolanaSourceCursor } from "./postgres-observations.js";

export { createOpenClawDispatcher, formatWakeText } from "./openclaw.js";
export type { OpenClawDispatcherOptions } from "./openclaw.js";
export { createHermesDispatcher, toHermesPayload } from "./hermes.js";
export type { HermesDispatcherOptions } from "./hermes.js";
export { createWebhookDispatcher } from "./webhook.js";
export type { WebhookDispatcherOptions } from "./webhook.js";
export { createAaeWebhookDispatcher, parseAaeEconomyEvent } from "./aae.js";
export type { AaeEconomyEvent, AaeWakeEnvelope, AaeWebhookOptions } from "./aae.js";
export { createTokenLaunchProposalClient, validateTokenLaunchRequest } from "./launch-proposals.js";
export { launchApprovedToken } from "./token-launch.js";
export type { LaunchWallet, TokenLaunchConfirmation, TokenLaunchResult } from "./token-launch.js";
export type {
  TokenLaunchNetwork,
  TokenLaunchProposal,
  TokenLaunchProposalClientOptions,
  TokenLaunchRequest,
  TokenLaunchReviewStatus,
} from "./launch-proposals.js";

/** Built-in finance alert labels; hosts may also emit `custom` with their own metric keys. */
export type FinanceAlertCategory =
  | "liquidation_risk"
  | "whale_movement"
  | "dao_proposal"
  | "price_move"
  | "custom";

export type FinanceAlertSeverity = "info" | "warning" | "critical";

export interface NumericMetricCondition {
  metric: string;
  operator: "gt" | "gte" | "lt" | "lte" | "eq";
  value: number;
}

/** Host-normalized signal. It carries context; it is not a verified protocol fact by itself. */
export interface FinanceAlertContext {
  category: FinanceAlertCategory;
  network: string;
  severity: FinanceAlertSeverity;
  assetSymbols?: readonly string[];
  metrics?: Readonly<Record<string, number | string | boolean>>;
  title?: string;
}

export interface ChainObservation {
  chain: "solana";
  source: "rpc-logs" | "webhook";
  sourceId: string;
  signature: string;
  slot: bigint;
  blockTime: number | null;
  programId: string;
  logs?: readonly string[];
  event?: LifecycleEvent;
  /** Optional host-decoded finance signal for alert categories beyond lending lifecycle events. */
  financeAlert?: FinanceAlertContext;
  sourceVerified: boolean;
  receivedAt: string;
}

export interface TriggerPredicate {
  programIds?: readonly string[];
  signatures?: readonly string[];
  alertCategories?: readonly FinanceAlertCategory[];
  networks?: readonly string[];
  assetSymbols?: readonly string[];
  minimumSeverity?: FinanceAlertSeverity;
  metricConditions?: readonly NumericMetricCondition[];
  eventKinds?: readonly LifecycleEventKind[];
  adapters?: readonly LifecycleEvent["adapter"][];
  minLtvBps?: number;
  maxLtvBps?: number;
}

export interface TriggerDefinition {
  id: string;
  predicate: TriggerPredicate;
  enabled?: boolean;
}

export interface WakeRequest {
  trigger: TriggerDefinition;
  observation: ChainObservation;
  dedupeKey: string;
}

export interface WakeDispatcher {
  wake(request: WakeRequest): Promise<void>;
}

export interface DedupeStore {
  claim(key: string): Promise<boolean>;
  release(key: string): Promise<void>;
  /** Optional lease API. Stores implementing it can recover abandoned claims safely. */
  acquire?(key: string): Promise<string | undefined>;
  complete?(key: string, token: string): Promise<void>;
  releaseClaim?(key: string, token: string): Promise<void>;
}

export class MemoryDedupeStore implements DedupeStore {
  private readonly keys = new Map<string, string>();

  async claim(key: string): Promise<boolean> {
    return (await this.acquire(key)) !== undefined;
  }

  async acquire(key: string): Promise<string | undefined> {
    if (this.keys.has(key)) return undefined;
    const token = randomUUID();
    this.keys.set(key, token);
    return token;
  }

  async complete(_key: string, _token: string): Promise<void> {
    // The memory store already keeps successful claims in its key map.
  }

  async releaseClaim(key: string, token: string): Promise<void> {
    if (this.keys.get(key) === token) this.keys.delete(key);
  }

  async release(key: string): Promise<void> {
    this.keys.delete(key);
  }
}

export interface TriggerEngineOptions {
  triggers: readonly TriggerDefinition[];
  dispatcher: WakeDispatcher;
  dedupe?: DedupeStore;
  now?: () => Date;
}

/** Matches verified observations and wakes an off-chain worker at-least-once. */
export class TriggerEngine {
  private readonly dedupe: DedupeStore;
  private readonly now: () => Date;

  constructor(private readonly options: TriggerEngineOptions) {
    for (const trigger of options.triggers) validateTriggerDefinition(trigger);
    this.dedupe = options.dedupe ?? new MemoryDedupeStore();
    this.now = options.now ?? (() => new Date());
  }

  async ingest(observation: ChainObservation): Promise<readonly WakeRequest[]> {
    if (!observation.sourceVerified) throw new Error("cannot ingest an unverified chain observation");
    validateObservation(observation);
    const requests: WakeRequest[] = [];
    for (const trigger of this.options.triggers) {
      if (trigger.enabled === false || !matches(trigger.predicate, observation)) continue;
      const dedupeKey = `${trigger.id}:${observation.signature}:${observation.sourceId}`;
      const hasLeaseApi = typeof this.dedupe.acquire === "function" &&
        typeof this.dedupe.complete === "function" && typeof this.dedupe.releaseClaim === "function";
      const leaseToken = hasLeaseApi ? await this.dedupe.acquire!(dedupeKey) : undefined;
      if (hasLeaseApi ? leaseToken === undefined : !(await this.dedupe.claim(dedupeKey))) continue;
      const request = { trigger, observation, dedupeKey } satisfies WakeRequest;
      try {
        await this.options.dispatcher.wake(request);
      } catch (error) {
        if (leaseToken !== undefined) await this.dedupe.releaseClaim!(dedupeKey, leaseToken);
        else await this.dedupe.release(dedupeKey);
        throw error;
      }
      if (leaseToken !== undefined) await this.dedupe.complete!(dedupeKey, leaseToken);
      requests.push(request);
    }
    return requests;
  }

  /** Useful for tests and adapters that need a deterministic receive timestamp. */
  receivedAt(): string {
    return this.now().toISOString();
  }
}

function validateObservation(observation: ChainObservation): void {
  if (!observation.signature.trim() || observation.signature.length > 128) {
    throw new Error("observation signature must contain 1-128 characters");
  }
  if (typeof observation.sourceId !== "string" || !observation.sourceId.trim() ||
    observation.sourceId.length > 256 || observation.sourceId.includes("\0")) {
    throw new Error("observation sourceId must contain 1-256 characters without NUL bytes");
  }
  if (!observation.programId.trim() || observation.programId.length > 64) {
    throw new Error("observation programId must contain 1-64 characters");
  }
  if (observation.slot < 0n) throw new Error("observation slot cannot be negative");
  if (!Number.isFinite(Date.parse(observation.receivedAt))) throw new Error("observation receivedAt must be a valid date");
  if (observation.financeAlert) validateFinanceAlert(observation.financeAlert);
}

function validateFinanceAlert(alert: FinanceAlertContext): void {
  if (!["liquidation_risk", "whale_movement", "dao_proposal", "price_move", "custom"].includes(alert.category)) {
    throw new Error("finance alert category is unsupported");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(alert.network)) throw new Error("finance alert network is invalid");
  if (!["info", "warning", "critical"].includes(alert.severity)) throw new Error("finance alert severity is invalid");
  if ((alert.assetSymbols?.length ?? 0) > 64 || alert.assetSymbols?.some((asset) => !asset.trim() || asset.length > 32)) {
    throw new Error("finance alert asset symbols must be 1-32 characters, with at most 64 assets");
  }
  const entries = Object.entries(alert.metrics ?? {});
  if (entries.length > 64) throw new Error("finance alert supports at most 64 metrics");
  for (const [key, value] of entries) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key)) throw new Error("finance alert metric name is invalid");
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error(`finance alert metric ${key} must be finite`);
    if (typeof value === "string" && value.length > 256) throw new Error(`finance alert metric ${key} is too long`);
  }
  if (alert.title !== undefined && alert.title.length > 256) throw new Error("finance alert title is too long");
}

function validateTriggerDefinition(trigger: TriggerDefinition): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(trigger.id)) throw new Error("trigger id must be 1-128 safe characters");
  const predicate = trigger.predicate;
  for (const condition of predicate.metricConditions ?? []) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(condition.metric)) throw new Error("metric condition name is invalid");
    if (!Number.isFinite(condition.value)) throw new Error(`metric threshold for ${condition.metric} must be finite`);
  }
  for (const value of [predicate.minLtvBps, predicate.maxLtvBps]) {
    if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 10_000)) {
      throw new Error("LTV threshold must be an integer from 0 to 10000 bps");
    }
  }
  if (predicate.minimumSeverity && !["info", "warning", "critical"].includes(predicate.minimumSeverity)) {
    throw new Error("minimumSeverity must be info, warning, or critical");
  }
}

function matches(predicate: TriggerPredicate, observation: ChainObservation): boolean {
  const expectedAssets = predicate.assetSymbols?.map((asset) => asset.toLowerCase());
  if (predicate.programIds && !predicate.programIds.includes(observation.programId)) return false;
  if (predicate.signatures && !predicate.signatures.includes(observation.signature)) return false;
  if (predicate.alertCategories && (!observation.financeAlert || !predicate.alertCategories.includes(observation.financeAlert.category))) return false;
  if (predicate.networks && (!observation.financeAlert || !predicate.networks.includes(observation.financeAlert.network))) return false;
  if (expectedAssets && !observation.financeAlert?.assetSymbols?.some((asset) => expectedAssets.includes(asset.toLowerCase()))) return false;
  if (predicate.minimumSeverity && (!observation.financeAlert || severityRank(observation.financeAlert.severity) < severityRank(predicate.minimumSeverity))) return false;
  if (predicate.metricConditions?.some((condition) => !matchesMetric(condition, observation.financeAlert?.metrics))) return false;
  const event = observation.event;
  if (predicate.eventKinds && (!event || !predicate.eventKinds.includes(event.kind))) return false;
  if (predicate.adapters && (!event || !predicate.adapters.includes(event.adapter))) return false;
  if (predicate.minLtvBps !== undefined && (!event || event.position.ltvBps < predicate.minLtvBps)) return false;
  if (predicate.maxLtvBps !== undefined && (!event || event.position.ltvBps > predicate.maxLtvBps)) return false;
  return true;
}

function severityRank(severity: FinanceAlertSeverity): number {
  return severity === "critical" ? 2 : severity === "warning" ? 1 : 0;
}

function matchesMetric(condition: NumericMetricCondition, metrics: FinanceAlertContext["metrics"]): boolean {
  const actual = metrics?.[condition.metric];
  if (typeof actual !== "number" || !Number.isFinite(actual)) return false;
  switch (condition.operator) {
    case "gt": return actual > condition.value;
    case "gte": return actual >= condition.value;
    case "lt": return actual < condition.value;
    case "lte": return actual <= condition.value;
    case "eq": return actual === condition.value;
  }
}

export interface RpcLogSourceOptions {
  connection: Connection;
  programId: PublicKey;
  /** Stable identity for this network/program/RPC feed; use the same value for its PostgreSQL cursor. */
  sourceId: string;
  commitment?: Finality;
  onObservation: (observation: ChainObservation) => Promise<void>;
  onError?: (error: unknown, signature: string) => void | Promise<void>;
}

export interface SolanaBackfillOptions {
  /** Known signature at the older edge of the gap. It must be visible to this RPC provider. */
  untilSignature?: string;
  /** Maximum buffered signatures for one chronological replay, from 1 through 10,000. */
  maxSignatures?: number;
}

export interface SolanaBackfillResult {
  observed: number;
  oldestSignature: string | null;
  newestSignature: string | null;
  newestSlot: bigint | null;
}

const MAX_SOLANA_BACKFILL_SIGNATURES = 10_000;
const SOLANA_SIGNATURE_PAGE_SIZE = 1_000;

/** RPC log source. It authenticates the subscribed program, but does not decode protocol events. */
export class SolanaLogSource {
  private subscriptionId: number | undefined;

  constructor(private readonly options: RpcLogSourceOptions) {
    if (typeof options.sourceId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(options.sourceId)) {
      throw new RangeError("Solana log source ID must contain 1-128 safe characters");
    }
  }

  async start(): Promise<number> {
    if (this.subscriptionId !== undefined) return this.subscriptionId;
    this.subscriptionId = this.options.connection.onLogs(
      this.options.programId,
      (logs: Logs) => {
        void this.handle(logs).catch(async (error: unknown) => {
          if (!this.options.onError) {
            process.emitWarning(asError(error), {
              code: "AGENT_HOOKS_SOLANA_LOG_ERROR",
              detail: `Observation callback failed for ${logs.signature}`,
            });
            return;
          }
          try {
            await this.options.onError(error, logs.signature);
          } catch (reportError) {
            process.emitWarning(asError(reportError), {
              code: "AGENT_HOOKS_SOLANA_LOG_ERROR_HANDLER",
              detail: `Error handler failed for ${logs.signature}`,
            });
          }
        });
      },
      this.options.commitment ?? "confirmed",
    );
    return this.subscriptionId;
  }

  async stop(): Promise<void> {
    if (this.subscriptionId === undefined) return;
    await this.options.connection.removeOnLogsListener(this.subscriptionId);
    this.subscriptionId = undefined;
  }

  /** Replay a bounded RPC range oldest-first; persist each observation idempotently before checkpointing. */
  async backfill(options: SolanaBackfillOptions = {}): Promise<SolanaBackfillResult> {
    const maxSignatures = options.maxSignatures ?? SOLANA_SIGNATURE_PAGE_SIZE;
    if (!Number.isSafeInteger(maxSignatures) || maxSignatures < 1 || maxSignatures > MAX_SOLANA_BACKFILL_SIGNATURES) {
      throw new RangeError(`maxSignatures must be an integer from 1 to ${MAX_SOLANA_BACKFILL_SIGNATURES}`);
    }
    if (options.untilSignature !== undefined && !options.untilSignature.trim()) {
      throw new TypeError("untilSignature must not be empty");
    }

    const signatures = [] as Awaited<ReturnType<Connection["getSignaturesForAddress"]>>;
    let before: string | undefined;
    let boundaryReached = false;
    let exhausted = false;
    while (!boundaryReached && !exhausted) {
      const limit = Math.min(SOLANA_SIGNATURE_PAGE_SIZE, maxSignatures + 1 - signatures.length);
      const page = await this.options.connection.getSignaturesForAddress(
        this.options.programId,
        { ...(before ? { before } : {}), ...(options.untilSignature ? { until: options.untilSignature } : {}), limit },
        this.options.commitment ?? "confirmed",
      );
      if (page.length === 0) {
        exhausted = true;
        break;
      }

      const boundaryIndex = options.untilSignature
        ? page.findIndex(({ signature }) => signature === options.untilSignature)
        : -1;
      signatures.push(...(boundaryIndex === -1 ? page : page.slice(0, boundaryIndex)));
      if (signatures.length > maxSignatures) {
        throw new RangeError(`Solana backfill exceeds maxSignatures (${maxSignatures}); increase the bound or use an indexer`);
      }
      if (boundaryIndex !== -1) {
        boundaryReached = true;
      } else if (page.length < limit) {
        exhausted = true;
      } else {
        const nextBefore = page.at(-1)!.signature;
        if (nextBefore === before) throw new Error("Solana RPC backfill pagination made no progress");
        before = nextBefore;
      }
    }

    if (options.untilSignature && !boundaryReached) {
      throw new Error(`Solana RPC backfill boundary was not found: ${options.untilSignature}`);
    }

    const chronological = [...signatures].reverse();
    for (const status of chronological) {
      const transaction = await this.options.connection.getTransaction(status.signature, {
        commitment: this.options.commitment ?? "confirmed",
        maxSupportedTransactionVersion: 1,
      });
      if (!transaction) throw new Error(`Solana transaction is unavailable at the configured commitment: ${status.signature}`);
      if (transaction.slot !== status.slot) throw new Error(`Solana RPC returned inconsistent slots for ${status.signature}`);
      await this.options.onObservation({
        chain: "solana",
        source: "rpc-logs",
        sourceId: this.options.sourceId,
        signature: status.signature,
        slot: BigInt(status.slot),
        blockTime: transaction.blockTime ?? status.blockTime ?? null,
        programId: this.options.programId.toBase58(),
        logs: transaction.meta?.logMessages ?? [],
        sourceVerified: status.err === null,
        receivedAt: new Date().toISOString(),
      });
    }

    return {
      observed: chronological.length,
      oldestSignature: chronological[0]?.signature ?? null,
      newestSignature: chronological.at(-1)?.signature ?? null,
      newestSlot: chronological.length ? BigInt(chronological.at(-1)!.slot) : null,
    };
  }

  private async handle(logs: Logs): Promise<void> {
    const slot = await this.options.connection.getTransaction(logs.signature, {
      commitment: this.options.commitment ?? "confirmed",
      maxSupportedTransactionVersion: 1,
    });
    await this.options.onObservation({
      chain: "solana",
      source: "rpc-logs",
      sourceId: this.options.sourceId,
      signature: logs.signature,
      slot: BigInt(slot?.slot ?? 0),
      blockTime: slot?.blockTime ?? null,
      programId: this.options.programId.toBase58(),
      logs: logs.logs,
      sourceVerified: logs.err === null && slot !== null,
      receivedAt: new Date().toISOString(),
    });
  }
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export interface SignedWebhookOptions {
  secret: string;
  maxAgeSeconds?: number;
  nowSeconds?: () => number;
}

/** Verifies `sha256=<hex>` over `${timestamp}.${body}` before JSON parsing. */
export function verifySignedWebhook(
  body: string,
  signature: string,
  timestamp: string,
  options: SignedWebhookOptions,
): boolean {
  const timestampSeconds = Number(timestamp);
  const now = options.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
  const maxAge = options.maxAgeSeconds ?? 300;
  if (!Number.isInteger(timestampSeconds) || Math.abs(now - timestampSeconds) > maxAge) return false;
  const expected = `sha256=${createHmac("sha256", options.secret).update(`${timestamp}.${body}`).digest("hex")}`;
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

export function parseSignedWebhook(
  body: string,
  headers: { signature?: string; timestamp?: string },
  options: SignedWebhookOptions,
): ChainObservation {
  if (!headers.signature || !headers.timestamp || !verifySignedWebhook(body, headers.signature, headers.timestamp, options)) {
    throw new Error("invalid or expired webhook signature");
  }
  const parsed = JSON.parse(body) as Record<string, unknown>;
  if (parsed.chain !== "solana" || parsed.source !== "webhook" || typeof parsed.signature !== "string") {
    throw new Error("webhook payload is not a valid Solana observation");
  }
  if (typeof parsed.sourceId !== "string" || typeof parsed.programId !== "string" || typeof parsed.receivedAt !== "string") {
    throw new Error("webhook payload is missing observation identifiers");
  }
  const slot = exactInteger(parsed.slot, "slot");
  return {
    chain: "solana",
    source: "webhook",
    sourceId: parsed.sourceId,
    signature: parsed.signature,
    slot,
    blockTime: typeof parsed.blockTime === "number" ? parsed.blockTime : null,
    programId: parsed.programId,
    sourceVerified: true,
    receivedAt: parsed.receivedAt,
    ...(Array.isArray(parsed.logs) ? { logs: parsed.logs.filter((item): item is string => typeof item === "string") } : {}),
    ...(parsed.event ? { event: decodeLifecycleEvent(parsed.event) } : {}),
  };
}

function exactInteger(value: unknown, label: string): bigint {
  if ((typeof value !== "string" && typeof value !== "number") || !/^\d+$/.test(String(value))) {
    throw new Error(`${label} must be an unsigned integer string or number`);
  }
  return BigInt(value);
}

function decodeLifecycleEvent(value: unknown): LifecycleEvent {
  const event = value as LifecycleEvent & { market: LifecycleEvent["market"] & { slot: string | number; oraclePoints: Array<LifecycleEvent["market"]["oraclePoints"][number] & { slot: string | number; priceE8: string | number; confidenceE8: string | number }> } };
  if (!event || typeof event !== "object" || !event.market || !Array.isArray(event.market.oraclePoints)) {
    throw new Error("webhook lifecycle event is malformed");
  }
  return {
    ...event,
    market: {
      ...event.market,
      slot: exactInteger(event.market.slot, "event.market.slot"),
      oraclePoints: event.market.oraclePoints.map((point, index) => ({
        ...point,
        slot: exactInteger(point.slot, `event.market.oraclePoints[${index}].slot`),
        priceE8: exactInteger(point.priceE8, `event.market.oraclePoints[${index}].priceE8`),
        confidenceE8: exactInteger(point.confidenceE8, `event.market.oraclePoints[${index}].confidenceE8`),
      })),
    },
  };
}
