import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";
import { PublicKey, type Connection } from "@solana/web3.js";

import { SolanaLogSource, type ChainObservation } from "./index.js";
import { ObservationIdConflictError, PostgresObservationStore } from "./postgres-observations.js";
import type { TriggerPostgreSqlExecutor } from "./postgres-dedupe.js";

const databaseUrl = process.env.AGENT_HOOKS_TEST_DATABASE_URL;

test("PostgreSQL observations support idempotent concurrent appends and ordered replay", { skip: !databaseUrl }, async () => {
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const schema = `agent_hooks_observations_it_${process.pid}_${Date.now()}`;
  const quotedSchema = `"${schema}"`;
  let poolA: Pool | undefined;
  let poolB: Pool | undefined;

  try {
    await admin.query(`CREATE SCHEMA ${quotedSchema}`);
    poolA = new Pool({ connectionString: databaseUrl, max: 8, options: `-c search_path=${schema}` });
    poolB = new Pool({ connectionString: databaseUrl, max: 8, options: `-c search_path=${schema}` });
    const executor = (pool: Pool): TriggerPostgreSqlExecutor => ({
      query: async (statement, parameters = []) => {
        const result = await pool.query(statement, parameters);
        return { rows: result.rows as Record<string, unknown>[] };
      },
    });
    const feedA = new PostgresObservationStore(executor(poolA));
    const feedB = new PostgresObservationStore(executor(poolB));
    await feedA.initialize();

    const sourceCursor = { signature: "sig-source-1", slot: 80n };
    assert.equal(await feedA.advanceSolanaSourceCursor("solana:mainnet:program", undefined, sourceCursor), true);
    const nextSourceCursors = [
      { signature: "sig-source-2", slot: 81n },
      { signature: "sig-source-3", slot: 82n },
    ] as const;
    const sourceCursorRaces = await Promise.all([
      feedA.advanceSolanaSourceCursor("solana:mainnet:program", sourceCursor, nextSourceCursors[0]),
      feedB.advanceSolanaSourceCursor("solana:mainnet:program", sourceCursor, nextSourceCursors[1]),
    ]);
    assert.equal(sourceCursorRaces.filter(Boolean).length, 1, "only one worker can move the shared source cursor");
    const storedSourceCursor = await feedA.getSolanaSourceCursor("solana:mainnet:program");
    assert.ok(nextSourceCursors.some((cursor) => cursor.signature === storedSourceCursor?.signature));

    const first = observation("sig-first", (1n << 53n) + 23n);
    await feedA.append("solana:mainnet:sig-first:0", first);
    await feedB.append("solana:mainnet:sig-first:0", {
      ...structuredClone(first),
      receivedAt: "2026-11-16T12:01:00.000Z",
    });
    await assert.rejects(
      feedB.append("solana:mainnet:sig-first:0", observation("sig-first", first.slot + 1n)),
      ObservationIdConflictError,
    );

    const laterObservations = Array.from({ length: 12 }, (_, index) => {
      const signature = `sig-${index + 2}`;
      return [`solana:mainnet:${signature}:0`, observation(signature, BigInt(index + 100))] as const;
    });
    await Promise.all(laterObservations.map(([id, item], index) =>
      (index % 2 ? feedA : feedB).append(id, item)));

    const all = await feedA.readAfter(0n, 100);
    const sequences = all.map(({ sequence }) => sequence);
    assert.equal(all.length, 13, "same-ID replay is stored once");
    assert.deepEqual(sequences, [...sequences].sort((left, right) => left < right ? -1 : left > right ? 1 : 0));
    assert.equal(new Set(sequences.map(String)).size, sequences.length, "committed sequence is unique");
    assert.equal(all[0]?.observation.slot, first.slot);
    assert.equal(all[0]?.observation.event?.market.oraclePoints[0]?.priceE8, first.event?.market.oraclePoints[0]?.priceE8);

    const replayedPage = await feedB.readAfter(all[0]!.sequence, 3);
    assert.equal(replayedPage.length, 3);
    assert.ok(replayedPage.every(({ sequence }) => sequence > all[0]!.sequence));

    assert.equal(await feedA.getCursor("agent:harbor"), 0n);
    assert.equal(await feedA.advanceCursor("agent:harbor", 0n, all[0]!.sequence), true);
    assert.equal(await feedB.getCursor("agent:harbor"), all[0]!.sequence, "checkpoint is shared across database connections");
    assert.equal(await feedB.advanceCursor("agent:harbor", 0n, all[3]!.sequence), false,
      "a stale worker cannot overwrite the current checkpoint");
    assert.equal(await feedB.advanceCursor("agent:harbor", all[0]!.sequence, all.at(-1)!.sequence + 1n), false,
      "a checkpoint cannot move past committed observations");
    assert.equal(await feedA.advanceCursor("agent:harbor", all[0]!.sequence, all[3]!.sequence), true);

    const racingUpdates = await Promise.all([
      feedA.advanceCursor("agent:concurrent", 0n, all[2]!.sequence),
      feedB.advanceCursor("agent:concurrent", 0n, all[4]!.sequence),
    ]);
    assert.equal(racingUpdates.filter(Boolean).length, 1, "only one worker can advance a shared checkpoint at a time");
    assert.ok([all[2]!.sequence, all[4]!.sequence].includes(await feedA.getCursor("agent:concurrent")));
  } finally {
    await poolA?.end();
    await poolB?.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
    await admin.end();
  }
});

test("Solana RPC backfill persists chronological observations idempotently in PostgreSQL", { skip: !databaseUrl }, async () => {
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  const schema = `agent_hooks_backfill_it_${process.pid}_${Date.now()}`;
  const quotedSchema = `"${schema}"`;
  let pool: Pool | undefined;

  try {
    await admin.query(`CREATE SCHEMA ${quotedSchema}`);
    pool = new Pool({ connectionString: databaseUrl, max: 2, options: `-c search_path=${schema}` });
    const executor: TriggerPostgreSqlExecutor = {
      query: async (statement, parameters = []) => {
        const result = await pool!.query(statement, parameters);
        return { rows: result.rows as Record<string, unknown>[] };
      },
    };
    const store = new PostgresObservationStore(executor);
    await store.initialize();

    const page = [
      { signature: "sig-new", slot: 30, blockTime: 3, err: null, memo: null, confirmationStatus: "confirmed" },
      { signature: "sig-mid", slot: 20, blockTime: 2, err: null, memo: null, confirmationStatus: "confirmed" },
      { signature: "sig-old", slot: 10, blockTime: 1, err: null, memo: null, confirmationStatus: "confirmed" },
      { signature: "sig-checkpoint", slot: 5, blockTime: 0, err: null, memo: null, confirmationStatus: "confirmed" },
    ];
    const slots: Record<string, number> = { "sig-new": 30, "sig-mid": 20, "sig-old": 10 };
    const connection = {
      getSignaturesForAddress: async () => page,
      getTransaction: async (signature: string) => ({
        slot: slots[signature],
        blockTime: null,
        meta: { logMessages: [`Program ${signature}`] },
      }),
    } as unknown as Connection;
    const source = new SolanaLogSource({
      connection,
      programId: PublicKey.default,
      sourceId: "solana:mainnet:program",
      onObservation: (item) => store.append(`solana:${item.signature}`, item),
    });

    const options = { untilSignature: "sig-checkpoint", maxSignatures: 3 };
    await source.backfill(options);
    await source.backfill(options);
    const records = await store.readAfter(0n, 10);
    assert.deepEqual(records.map(({ observation }) => observation.signature), ["sig-old", "sig-mid", "sig-new"]);
    assert.deepEqual(records.map(({ observation }) => observation.slot), [10n, 20n, 30n]);
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
    await admin.end();
  }
});

function observation(signature: string, slot: bigint): ChainObservation {
  return {
    chain: "solana",
    source: "rpc-logs",
    sourceId: "indexer-mainnet",
    signature,
    slot,
    blockTime: 1_790_000_000,
    programId: "program-1",
    sourceVerified: true,
    receivedAt: "2026-11-16T12:00:00.000Z",
    event: {
      kind: "afterBorrow",
      adapter: "kamino",
      position: {
        owner: "owner",
        collateralMint: "collateral",
        debtMint: "debt",
        collateralAmount: 100,
        debtAmount: 50,
        ltvBps: 5_000,
        liquidationThresholdBps: 8_000,
      },
      market: {
        slot,
        timestamp: 1_790_000_000,
        realisedVolBps: 500,
        utilisationBps: 6_000,
        oraclePoints: [{ mint: "oracle", priceE8: slot + 17n, confidenceE8: 200n, slot }],
      },
      payload: [1, 2, 3],
    },
  };
}
