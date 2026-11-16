import assert from "node:assert/strict";
import test from "node:test";

import type { ChainObservation } from "./index.js";
import { ObservationIdConflictError, PostgresObservationStore } from "./postgres-observations.js";
import type { TriggerPostgreSqlExecutor } from "./postgres-dedupe.js";

test("PostgreSQL observation feed is idempotent and preserves exact chain integers", async () => {
  const observation = sampleObservation();
  let storedHash = "";
  let storedPayload: unknown;
  let inserted = true;
  const db: TriggerPostgreSqlExecutor = {
    query: async (sql, parameters = []) => {
      if (sql.includes("INSERT INTO agent_hook_observations")) {
        if (inserted) {
          storedHash = String(parameters[1]);
          storedPayload = JSON.parse(String(parameters[7]));
          return { rows: [{ observation_id: parameters[0] }] };
        }
        return { rows: [] };
      }
      if (sql.includes("SELECT record_hash FROM agent_hook_observations")) return { rows: [{ record_hash: storedHash }] };
      if (sql.includes("SELECT ingest_sequence, observation_id")) {
        return { rows: [{ ingest_sequence: "7", observation_id: "solana:mainnet:sig:0", record_hash: storedHash, payload: storedPayload }] };
      }
      return { rows: [] };
    },
  };
  const feed = new PostgresObservationStore(db);

  await feed.append("solana:mainnet:sig:0", observation);
  inserted = false;
  await feed.append("solana:mainnet:sig:0", {
    ...structuredClone(observation),
    receivedAt: "2026-11-16T12:01:00.000Z",
  });
  await assert.rejects(feed.append("solana:mainnet:sig:0", { ...observation, slot: observation.slot + 1n }),
    ObservationIdConflictError);

  const page = await feed.readAfter(0n, 10);
  assert.equal(page[0]?.sequence, 7n);
  assert.equal(page[0]?.observation.slot, observation.slot);
  assert.equal(page[0]?.observation.event?.market.oraclePoints[0]?.priceE8, observation.event?.market.oraclePoints[0]?.priceE8);
  await assert.rejects(feed.readAfter(-1n), /cursor/);
  await assert.rejects(feed.readAfter(0n, 501), /page size/);
});

test("observation consumer checkpoints compare-and-advance within the committed feed", async () => {
  const cursors = new Map<string, bigint>();
  const highWater = 9n;
  const db: TriggerPostgreSqlExecutor = {
    query: async (sql, parameters = []) => {
      const consumerId = String(parameters[0]);
      if (sql.includes("SELECT last_sequence FROM agent_hook_observation_cursors")) {
        const cursor = cursors.get(consumerId);
        return { rows: cursor === undefined ? [] : [{ last_sequence: cursor.toString() }] };
      }
      if (sql.includes("UPDATE agent_hook_observation_cursors")) {
        const expected = BigInt(String(parameters[1]));
        const next = BigInt(String(parameters[2]));
        if (cursors.get(consumerId) === expected && next <= highWater) {
          cursors.set(consumerId, next);
          return { rows: [{ last_sequence: next.toString() }] };
        }
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO agent_hook_observation_cursors")) {
        const next = BigInt(String(parameters[1]));
        if (!cursors.has(consumerId) && next <= highWater) {
          cursors.set(consumerId, next);
          return { rows: [{ last_sequence: next.toString() }] };
        }
      }
      return { rows: [] };
    },
  };
  const feed = new PostgresObservationStore(db);

  assert.equal(await feed.getCursor("planner:one"), 0n);
  assert.equal(await feed.advanceCursor("planner:one", 0n, 3n), true);
  assert.equal(await feed.getCursor("planner:one"), 3n);
  assert.equal(await feed.advanceCursor("planner:one", 0n, 4n), false, "stale expected cursor cannot overwrite progress");
  assert.equal(await feed.advanceCursor("planner:one", 3n, 10n), false, "cursor cannot advance beyond committed observations");
  assert.equal(await feed.advanceCursor("planner:one", 3n, 9n), true);
  await assert.rejects(feed.advanceCursor("planner:one", 9n, 9n), /greater than expected/);
  await assert.rejects(feed.getCursor("unsafe id"), /consumer ID/);
});

test("Solana source checkpoints use signature-and-slot compare-and-advance", async () => {
  const cursors = new Map<string, { signature: string; slot: string }>();
  const db: TriggerPostgreSqlExecutor = {
    query: async (sql, parameters = []) => {
      const sourceId = String(parameters[0]);
      if (sql.includes("SELECT signature, slot FROM agent_hook_solana_source_cursors")) {
        const cursor = cursors.get(sourceId);
        return { rows: cursor ? [cursor] : [] };
      }
      if (sql.includes("UPDATE agent_hook_solana_source_cursors")) {
        const current = cursors.get(sourceId);
        if (current?.signature === String(parameters[1]) && current.slot === String(parameters[4])) {
          const cursor = { signature: String(parameters[2]), slot: String(parameters[3]) };
          cursors.set(sourceId, cursor);
          return { rows: [cursor] };
        }
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO agent_hook_solana_source_cursors")) {
        if (cursors.has(sourceId)) return { rows: [] };
        const cursor = { signature: String(parameters[1]), slot: String(parameters[2]) };
        cursors.set(sourceId, cursor);
        return { rows: [cursor] };
      }
      return { rows: [] };
    },
  };
  const feed = new PostgresObservationStore(db);
  const first = { signature: "sig-1", slot: 100n };
  const next = { signature: "sig-2", slot: 101n };

  assert.equal(await feed.getSolanaSourceCursor("solana:mainnet:program"), undefined);
  assert.equal(await feed.advanceSolanaSourceCursor("solana:mainnet:program", undefined, first), true);
  assert.deepEqual(await feed.getSolanaSourceCursor("solana:mainnet:program"), first);
  assert.equal(await feed.advanceSolanaSourceCursor("solana:mainnet:program", undefined, next), false,
    "a concurrent initializer cannot replace the existing source cursor");
  assert.equal(await feed.advanceSolanaSourceCursor("solana:mainnet:program", first, next), true);
  assert.equal(await feed.advanceSolanaSourceCursor("solana:mainnet:program", first, { signature: "sig-3", slot: 102n }), false,
    "a stale source cursor cannot overwrite progress");
  await assert.rejects(
    feed.advanceSolanaSourceCursor("solana:mainnet:program", next, { signature: "sig-old", slot: 100n }),
    /cannot move backwards/,
  );
});

function sampleObservation(): ChainObservation {
  const slot = (1n << 53n) + 19n;
  return {
    chain: "solana",
    source: "rpc-logs",
    sourceId: "listener-1",
    signature: "sig-observation-1",
    slot,
    blockTime: null,
    programId: "program-1",
    sourceVerified: true,
    receivedAt: "2026-11-16T12:00:00.000Z",
    event: {
      kind: "beforeBorrow",
      adapter: "solend",
      position: {
        owner: "owner",
        collateralMint: "collateral",
        debtMint: "debt",
        collateralAmount: 10,
        debtAmount: 5,
        ltvBps: 5_000,
        liquidationThresholdBps: 8_000,
      },
      market: {
        slot,
        timestamp: 1_700_000_000,
        realisedVolBps: 400,
        utilisationBps: 5_000,
        oraclePoints: [{ mint: "oracle", priceE8: slot + 3n, confidenceE8: 100n, slot }],
      },
      payload: [1, 2, 3],
    },
  };
}
