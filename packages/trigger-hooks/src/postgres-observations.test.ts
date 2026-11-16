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
