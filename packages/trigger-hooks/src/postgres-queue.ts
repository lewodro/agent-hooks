import { createHash, randomUUID } from "node:crypto";

import type { WakeDispatcher, WakeRequest } from "./index.js";
import type { TriggerPostgreSqlExecutor } from "./postgres-dedupe.js";

export interface PostgresWakeQueueOptions {
  leaseMilliseconds?: number;
  now?: () => Date;
}

export interface LeasedWakeRequest extends WakeRequest {
  leaseToken: string;
  attempt: number;
}

/** A durable at-least-once queue for wakes; it never grants transaction authority. */
export class PostgresWakeQueue implements WakeDispatcher {
  private readonly leaseMilliseconds: number;
  private readonly now: () => Date;

  constructor(private readonly db: TriggerPostgreSqlExecutor, options: PostgresWakeQueueOptions = {}) {
    this.leaseMilliseconds = options.leaseMilliseconds ?? 60_000;
    this.now = options.now ?? (() => new Date());
    if (!Number.isSafeInteger(this.leaseMilliseconds) || this.leaseMilliseconds < 1 || this.leaseMilliseconds > 86_400_000) {
      throw new RangeError("wake queue lease must be between 1 ms and 24 hours");
    }
  }

  /** Create the additive queue schema from an application-controlled migration step. */
  async initialize(): Promise<void> {
    await this.db.query(`CREATE TABLE IF NOT EXISTS agent_hook_wake_queue (
      dedupe_key TEXT PRIMARY KEY CHECK (char_length(dedupe_key) BETWEEN 1 AND 1024),
      trigger_id TEXT NOT NULL,
      payload_hash CHAR(64) NOT NULL,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      available_at TIMESTAMPTZ NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      lease_token UUID,
      lease_expires_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ,
      last_error TEXT,
      CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL))
    )`);
    await this.db.query(`CREATE INDEX IF NOT EXISTS agent_hook_wake_queue_ready_idx
      ON agent_hook_wake_queue (available_at, created_at)
      WHERE completed_at IS NULL`);
  }

  /** Persist a matching observation before TriggerEngine considers its dispatch complete. */
  async wake(request: WakeRequest): Promise<void> {
    validateDedupeKey(request.dedupeKey);
    const payload = encodeRequest(request);
    const payloadHash = hash(payload);
    const inserted = await this.db.query(
      `INSERT INTO agent_hook_wake_queue
        (dedupe_key, trigger_id, payload_hash, payload, available_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING dedupe_key`,
      [request.dedupeKey, request.trigger.id, payloadHash, payload, this.validNow()],
    );
    if (inserted.rows.length > 0) return;

    const existing = await this.db.query(
      "SELECT payload_hash FROM agent_hook_wake_queue WHERE dedupe_key = $1",
      [request.dedupeKey],
    );
    if (existing.rows[0]?.payload_hash !== payloadHash) {
      throw new Error("wake queue dedupe key already exists with different content");
    }
  }

  /** Lease a bounded batch; SKIP LOCKED lets independent workers proceed concurrently. */
  async claimBatch(limit = 10): Promise<readonly LeasedWakeRequest[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError("wake queue batch size must be between 1 and 100");
    }
    const now = this.validNow();
    const token = randomUUID();
    const expiresAt = new Date(now.getTime() + this.leaseMilliseconds);
    const result = await this.db.query(
      `WITH ready AS (
        SELECT dedupe_key FROM agent_hook_wake_queue
        WHERE completed_at IS NULL AND available_at <= $1
          AND (lease_expires_at IS NULL OR lease_expires_at <= $1)
        ORDER BY available_at, created_at, dedupe_key
        LIMIT $2 FOR UPDATE SKIP LOCKED
      )
      UPDATE agent_hook_wake_queue AS queue SET
        lease_token = $3, lease_expires_at = $4, attempt_count = attempt_count + 1
      FROM ready WHERE queue.dedupe_key = ready.dedupe_key
      RETURNING queue.dedupe_key, queue.payload, queue.attempt_count`,
      [now, limit, token, expiresAt],
    );
    return result.rows.map((row) => ({
      ...decodeRequest(row.payload),
      leaseToken: token,
      attempt: Number(row.attempt_count),
    }));
  }

  /** Complete only a job still held by this worker's lease token. */
  async acknowledge(dedupeKey: string, leaseToken: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE agent_hook_wake_queue SET completed_at = $3, lease_token = NULL, lease_expires_at = NULL
       WHERE dedupe_key = $1 AND lease_token = $2 AND completed_at IS NULL
       RETURNING dedupe_key`,
      [dedupeKey, leaseToken, this.validNow()],
    );
    return result.rows.length > 0;
  }

  /** Schedule a failed delivery for retry; callers choose their backoff policy. */
  async retry(dedupeKey: string, leaseToken: string, error: unknown, delayMilliseconds = 0): Promise<boolean> {
    if (!Number.isSafeInteger(delayMilliseconds) || delayMilliseconds < 0 || delayMilliseconds > 86_400_000) {
      throw new RangeError("wake queue retry delay must be between 0 ms and 24 hours");
    }
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
    const now = this.validNow();
    const result = await this.db.query(
      `UPDATE agent_hook_wake_queue SET available_at = $3, lease_token = NULL,
        lease_expires_at = NULL, last_error = $4
       WHERE dedupe_key = $1 AND lease_token = $2 AND completed_at IS NULL
       RETURNING dedupe_key`,
      [dedupeKey, leaseToken, new Date(now.getTime() + delayMilliseconds), message],
    );
    return result.rows.length > 0;
  }

  /** Retention only removes completed jobs; pending and leased work is preserved. */
  async pruneCompleted(before: Date, limit = 500): Promise<number> {
    if (!Number.isFinite(before.getTime())) throw new TypeError("wake queue cutoff must be a valid date");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new RangeError("wake queue prune limit must be between 1 and 10000");
    }
    const result = await this.db.query(
      `WITH old_jobs AS (
        SELECT dedupe_key FROM agent_hook_wake_queue WHERE completed_at <= $1
        ORDER BY completed_at LIMIT $2
      ) DELETE FROM agent_hook_wake_queue AS queue USING old_jobs
        WHERE queue.dedupe_key = old_jobs.dedupe_key RETURNING queue.dedupe_key`,
      [before, limit],
    );
    return result.rows.length;
  }

  private validNow(): Date {
    const now = this.now();
    if (!Number.isFinite(now.getTime())) throw new TypeError("wake queue clock must return a valid date");
    return now;
  }
}

function validateDedupeKey(key: string): void {
  if (typeof key !== "string" || key.length < 1 || key.length > 1024 || key.includes("\0")) {
    throw new RangeError("wake queue dedupe key must contain 1-1024 characters");
  }
}

function encodeRequest(request: WakeRequest): string {
  return JSON.stringify(canonicalize(request));
}

function canonicalize(value: unknown): unknown {
  if (typeof value === "bigint") return { $agentHooksBigInt: value.toString() };
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalize(item)]));
  }
  return value;
}

function decodeRequest(value: unknown): WakeRequest {
  const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value;
  const decoded = JSON.parse(JSON.stringify(parsed), (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const fields = Object.entries(item);
    if (fields.length !== 1 || fields[0]?.[0] !== "$agentHooksBigInt") return item;
    const digits = fields[0][1];
    if (typeof digits !== "string" || !/^(0|[1-9]\d*)$/.test(digits)) throw new Error("wake queue contains an invalid bigint");
    return BigInt(digits);
  }) as WakeRequest;
  if (!decoded || typeof decoded.dedupeKey !== "string" || !decoded.trigger || !decoded.observation) {
    throw new Error("wake queue contains an invalid request payload");
  }
  return decoded;
}

function hash(payload: string): string {
  return createHash("sha256").update(payload).digest("hex");
}
