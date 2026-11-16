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
  return JSON.stringify(request, (_key, value: unknown) =>
    typeof value === "bigint" ? { $agentHooksBigInt: value.toString() } : value,
  );
}

function hash(payload: string): string {
  return createHash("sha256").update(payload).digest("hex");
}
