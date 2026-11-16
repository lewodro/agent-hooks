import { createHash } from "node:crypto";

import type { ChainObservation } from "./index.js";
import type { TriggerPostgreSqlExecutor } from "./postgres-dedupe.js";
import { decodeLosslessJson, encodeLosslessJson } from "./lossless-json.js";

export interface SequencedObservation {
  sequence: bigint;
  id: string;
  observation: ChainObservation;
}

export interface SolanaSourceCursor {
  signature: string;
  slot: bigint;
}

/** PostgreSQL append-only feed for verified and unverified Solana source observations. */
export class PostgresObservationStore {
  constructor(private readonly db: TriggerPostgreSqlExecutor) {}

  /** Create the additive feed schema from a controlled migration step. */
  async initialize(): Promise<void> {
    await this.db.query(`CREATE TABLE IF NOT EXISTS agent_hook_observations (
      observation_id TEXT PRIMARY KEY CHECK (char_length(observation_id) BETWEEN 1 AND 512),
      ingest_sequence BIGINT NOT NULL,
      record_hash CHAR(64) NOT NULL,
      received_at TIMESTAMPTZ NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('rpc-logs', 'webhook')),
      signature TEXT NOT NULL,
      slot NUMERIC NOT NULL CHECK (slot >= 0),
      source_verified BOOLEAN NOT NULL,
      payload JSONB NOT NULL
    )`);
    await this.db.query(`CREATE TABLE IF NOT EXISTS agent_hook_observation_sequence (
      singleton SMALLINT PRIMARY KEY CHECK (singleton = 1),
      last_sequence BIGINT NOT NULL CHECK (last_sequence >= 0)
    )`);
    await this.db.query(`CREATE TABLE IF NOT EXISTS agent_hook_observation_cursors (
      consumer_id TEXT PRIMARY KEY CHECK (char_length(consumer_id) BETWEEN 1 AND 128),
      last_sequence BIGINT NOT NULL CHECK (last_sequence >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await this.db.query(`CREATE TABLE IF NOT EXISTS agent_hook_solana_source_cursors (
      source_id TEXT PRIMARY KEY CHECK (char_length(source_id) BETWEEN 1 AND 128),
      signature TEXT NOT NULL CHECK (char_length(signature) BETWEEN 1 AND 128),
      slot NUMERIC NOT NULL CHECK (slot >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await this.db.query(`INSERT INTO agent_hook_observation_sequence (singleton, last_sequence)
      VALUES (1, 0) ON CONFLICT (singleton) DO NOTHING`);
    await this.db.query(`CREATE UNIQUE INDEX IF NOT EXISTS agent_hook_observations_sequence_idx
      ON agent_hook_observations (ingest_sequence)`);
    await this.db.query(`CREATE INDEX IF NOT EXISTS agent_hook_observations_slot_idx
      ON agent_hook_observations (slot, observation_id)`);
  }

  /** Append once by caller-supplied chain/source/event identity. */
  async append(id: string, observation: ChainObservation): Promise<void> {
    validateObservationId(id);
    validateObservation(observation);
    const payload = encodeLosslessJson(observation);
    const hash = observationHash(observation);
    const inserted = await this.db.query(
      `WITH next_sequence AS (
        UPDATE agent_hook_observation_sequence SET last_sequence = last_sequence + 1
        WHERE singleton = 1 RETURNING last_sequence
      )
      INSERT INTO agent_hook_observations (
        observation_id, ingest_sequence, record_hash, received_at, source,
        signature, slot, source_verified, payload
      ) SELECT $1, next_sequence.last_sequence, $2, $3, $4, $5, $6, $7, $8::jsonb
      FROM next_sequence
      ON CONFLICT (observation_id) DO NOTHING
      RETURNING observation_id`,
      [id, hash, observation.receivedAt, observation.source, observation.signature,
        observation.slot.toString(), observation.sourceVerified, payload],
    );
    if (inserted.rows.length > 0) return;

    const existing = await this.db.query(
      "SELECT record_hash FROM agent_hook_observations WHERE observation_id = $1",
      [id],
    );
    const storedHash = existing.rows[0]?.record_hash;
    if (typeof storedHash !== "string") throw new Error(`observation ${id} conflicted but could not be read back`);
    if (storedHash.trim() !== hash) throw new ObservationIdConflictError(id);
  }

  /** Read a bounded, commit-ordered page; persist the cursor only after processing succeeds. */
  async readAfter(cursor: bigint, limit = 100): Promise<SequencedObservation[]> {
    validateCursor(cursor, limit);
    const result = await this.db.query(
      `SELECT ingest_sequence, observation_id, record_hash, payload
       FROM agent_hook_observations WHERE ingest_sequence > $1
       ORDER BY ingest_sequence ASC LIMIT $2`,
      [cursor.toString(), limit],
    );
    return result.rows.map((row) => {
      const observation = decodeLosslessJson<ChainObservation>(row.payload);
      validateObservation(observation);
      if (observationHash(observation) !== String(row.record_hash).trim()) {
        throw new Error(`observation ${String(row.observation_id)} failed its content hash check`);
      }
      return { sequence: parseSequence(row.ingest_sequence), id: String(row.observation_id), observation };
    });
  }

  /** Read a consumer's durable checkpoint; a new consumer starts before sequence zero. */
  async getCursor(consumerId: string): Promise<bigint> {
    validateConsumerId(consumerId);
    const result = await this.db.query(
      "SELECT last_sequence FROM agent_hook_observation_cursors WHERE consumer_id = $1",
      [consumerId],
    );
    const value = result.rows[0]?.last_sequence;
    return value === undefined ? 0n : parseCursor(value);
  }

  /** Compare-and-advance a consumer checkpoint after its page has been durably processed. */
  async advanceCursor(consumerId: string, expected: bigint, next: bigint): Promise<boolean> {
    validateConsumerId(consumerId);
    validateCursorValue(expected);
    validateCursorValue(next);
    if (next <= expected) throw new RangeError("next observation cursor must be greater than expected");

    const updated = await this.db.query(
      `UPDATE agent_hook_observation_cursors SET last_sequence = $3, updated_at = now()
       WHERE consumer_id = $1 AND last_sequence = $2
         AND $3 <= (SELECT COALESCE(MAX(ingest_sequence), 0) FROM agent_hook_observations)
       RETURNING last_sequence`,
      [consumerId, expected.toString(), next.toString()],
    );
    if (updated.rows.length > 0) return true;
    if (expected !== 0n) return false;

    const inserted = await this.db.query(
      `INSERT INTO agent_hook_observation_cursors (consumer_id, last_sequence)
       SELECT $1, $2
       WHERE $2 <= (SELECT COALESCE(MAX(ingest_sequence), 0) FROM agent_hook_observations)
       ON CONFLICT (consumer_id) DO NOTHING
       RETURNING last_sequence`,
      [consumerId, next.toString()],
    );
    return inserted.rows.length > 0;
  }

  /** Read the last source signature durably handled for one Solana listener identity. */
  async getSolanaSourceCursor(sourceId: string): Promise<SolanaSourceCursor | undefined> {
    validateSourceId(sourceId);
    const result = await this.db.query(
      "SELECT signature, slot FROM agent_hook_solana_source_cursors WHERE source_id = $1",
      [sourceId],
    );
    const row = result.rows[0];
    if (!row) return undefined;
    const cursor = { signature: String(row.signature), slot: parseCursor(row.slot) };
    validateSolanaSourceCursor(cursor);
    return cursor;
  }

  /** Compare-and-advance a source checkpoint after its observations are durably appended. */
  async advanceSolanaSourceCursor(
    sourceId: string,
    expected: SolanaSourceCursor | undefined,
    next: SolanaSourceCursor,
  ): Promise<boolean> {
    validateSourceId(sourceId);
    validateSolanaSourceCursor(next);
    if (expected) {
      validateSolanaSourceCursor(expected);
      if (next.signature === expected.signature) throw new RangeError("next source signature must differ from expected");
      if (next.slot < expected.slot) throw new RangeError("next source slot cannot move backwards");
    }

    if (expected) {
      const updated = await this.db.query(
        `UPDATE agent_hook_solana_source_cursors
         SET signature = $3, slot = $4, updated_at = now()
         WHERE source_id = $1 AND signature = $2 AND slot = $5
         RETURNING signature`,
        [sourceId, expected.signature, next.signature, next.slot.toString(), expected.slot.toString()],
      );
      return updated.rows.length > 0;
    }

    const inserted = await this.db.query(
      `INSERT INTO agent_hook_solana_source_cursors (source_id, signature, slot)
       VALUES ($1, $2, $3) ON CONFLICT (source_id) DO NOTHING RETURNING signature`,
      [sourceId, next.signature, next.slot.toString()],
    );
    return inserted.rows.length > 0;
  }
}

export class ObservationIdConflictError extends Error {
  constructor(readonly observationId: string) {
    super(`observation ${observationId} already exists with different content`);
    this.name = "ObservationIdConflictError";
  }
}

function validateObservationId(id: string): void {
  if (typeof id !== "string" || id.length < 1 || id.length > 512 || id.includes("\0")) {
    throw new RangeError("observation ID must contain 1-512 characters without NUL bytes");
  }
}

function validateConsumerId(id: string): void {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) {
    throw new RangeError("observation consumer ID must contain 1-128 safe characters");
  }
}

function validateSourceId(id: string): void {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) {
    throw new RangeError("Solana source ID must contain 1-128 safe characters");
  }
}

function validateSolanaSourceCursor(cursor: SolanaSourceCursor): void {
  if (!cursor || typeof cursor.signature !== "string" || !cursor.signature.trim()
    || cursor.signature.length > 128 || cursor.signature.includes("\0")) {
    throw new TypeError("Solana source signature must contain 1-128 characters without NUL bytes");
  }
  if (typeof cursor.slot !== "bigint" || cursor.slot < 0n) {
    throw new RangeError("Solana source slot must be a non-negative bigint");
  }
}

function validateObservation(observation: ChainObservation): void {
  if (!observation || observation.chain !== "solana") throw new TypeError("observation feed currently supports Solana observations only");
  if (observation.source !== "rpc-logs" && observation.source !== "webhook") throw new TypeError("observation source is invalid");
  if (typeof observation.sourceId !== "string" || !observation.sourceId.trim() || observation.sourceId.length > 256 || observation.sourceId.includes("\0")) {
    throw new TypeError("observation sourceId must contain 1-256 characters without NUL bytes");
  }
  if (typeof observation.signature !== "string" || !observation.signature.trim() || observation.signature.length > 128) {
    throw new TypeError("observation signature must contain 1-128 characters");
  }
  if (typeof observation.slot !== "bigint" || observation.slot < 0n) throw new TypeError("observation slot must be an unsigned bigint");
  if (typeof observation.programId !== "string" || !observation.programId.trim() || observation.programId.length > 64) {
    throw new TypeError("observation programId must contain 1-64 characters");
  }
  if (typeof observation.sourceVerified !== "boolean") throw new TypeError("observation sourceVerified must be boolean");
  if (typeof observation.receivedAt !== "string" || !Number.isFinite(Date.parse(observation.receivedAt))) {
    throw new TypeError("observation receivedAt must be a valid date");
  }
}

function validateCursor(cursor: bigint, limit: number): void {
  if (typeof cursor !== "bigint" || cursor < 0n) throw new RangeError("observation cursor must be a non-negative bigint");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError("observation page size must be between 1 and 500");
}

function parseSequence(value: unknown): bigint {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") {
    throw new TypeError("stored observation sequence is invalid");
  }
  const sequence = BigInt(value);
  if (sequence < 1n) throw new RangeError("stored observation sequence must be positive");
  return sequence;
}

function validateCursorValue(cursor: bigint): void {
  if (typeof cursor !== "bigint" || cursor < 0n) throw new RangeError("observation cursor must be a non-negative bigint");
}

function parseCursor(value: unknown): bigint {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") {
    throw new TypeError("stored observation cursor is invalid");
  }
  const cursor = BigInt(value);
  if (cursor < 0n) throw new RangeError("stored observation cursor cannot be negative");
  return cursor;
}

function recordHash(payload: string): string {
  return createHash("sha256").update(payload).digest("hex");
}

function observationHash(observation: ChainObservation): string {
  const { receivedAt: _receivedAt, ...sourceContent } = observation;
  return recordHash(encodeLosslessJson(sourceContent));
}
