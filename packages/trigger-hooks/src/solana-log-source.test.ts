import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey, type Connection, type Logs } from "@solana/web3.js";

import { SolanaLogSource } from "./index.js";

test("Solana log source reports durable observation failures through onError", async () => {
  let deliverLogs: ((logs: Logs) => void) | undefined;
  let transactionOptions: Parameters<Connection["getTransaction"]>[1] | undefined;
  const observedErrors: Array<{ error: unknown; signature: string }> = [];
  let resolveError!: (value: { error: unknown; signature: string }) => void;
  const errorReceived = new Promise<{ error: unknown; signature: string }>((resolve) => { resolveError = resolve; });
  const connection = {
    onLogs: (_programId: PublicKey, callback: (logs: Logs) => void) => {
      deliverLogs = callback;
      return 17;
    },
    getTransaction: async (_signature: string, options: Parameters<Connection["getTransaction"]>[1]) => {
      transactionOptions = options;
      return { slot: 42, blockTime: 1_700_000_000 };
    },
    removeOnLogsListener: async () => undefined,
  } as unknown as Connection;
  const source = new SolanaLogSource({
    connection,
    programId: PublicKey.default,
    sourceId: "solana:mainnet-beta:program",
    onObservation: async () => { throw new Error("postgres unavailable"); },
    onError: async (error, signature) => {
      observedErrors.push({ error, signature });
      resolveError({ error, signature });
    },
  });

  await source.start();
  deliverLogs?.({ signature: "sig-persist-failure", err: null, logs: [] } as Logs);
  const result = await errorReceived;
  assert.equal(result.signature, "sig-persist-failure");
  assert.match(String(result.error), /postgres unavailable/);
  assert.equal(observedErrors.length, 1);
  assert.equal(transactionOptions?.maxSupportedTransactionVersion, 1);
  await source.stop();
});

test("Solana backfill buffers a bounded gap and delivers observations oldest first", async () => {
  const delivered: string[] = [];
  const sourceIds: string[] = [];
  let signatureOptions: { before?: string; until?: string; limit?: number } | undefined;
  const page = [
    { signature: "sig-new", slot: 30, blockTime: 3, err: null, memo: null, confirmationStatus: "finalized" },
    { signature: "sig-mid", slot: 20, blockTime: 2, err: null, memo: null, confirmationStatus: "finalized" },
    { signature: "sig-old", slot: 10, blockTime: 1, err: null, memo: null, confirmationStatus: "finalized" },
    { signature: "sig-checkpoint", slot: 5, blockTime: 0, err: null, memo: null, confirmationStatus: "finalized" },
  ] as Awaited<ReturnType<Connection["getSignaturesForAddress"]>>;
  const slots: Record<string, number> = { "sig-new": 30, "sig-mid": 20, "sig-old": 10 };
  const connection = {
    getSignaturesForAddress: async (_programId: PublicKey, options: typeof signatureOptions) => {
      signatureOptions = options;
      return page;
    },
    getTransaction: async (signature: string) => ({
      slot: slots[signature],
      blockTime: null,
      meta: { logMessages: [`Program ${signature}`] },
    }),
  } as unknown as Connection;
  const source = new SolanaLogSource({
    connection,
    programId: PublicKey.default,
    sourceId: "solana:mainnet-beta:program",
    onObservation: async (observation) => {
      delivered.push(observation.signature);
      sourceIds.push(observation.sourceId);
    },
  });

  const result = await source.backfill({ untilSignature: "sig-checkpoint", maxSignatures: 3 });
  assert.deepEqual(delivered, ["sig-old", "sig-mid", "sig-new"]);
  assert.deepEqual(sourceIds, Array(3).fill("solana:mainnet-beta:program"));
  assert.equal(signatureOptions?.until, "sig-checkpoint");
  assert.equal(signatureOptions?.limit, 4);
  assert.deepEqual(result, {
    observed: 3,
    oldestSignature: "sig-old",
    newestSignature: "sig-new",
    newestSlot: 30n,
  });
});

test("Solana source requires a stable cursor-compatible feed identity", () => {
  for (const sourceId of ["../unsafe", "", null]) {
    assert.throws(() => new SolanaLogSource({
      connection: {} as Connection,
      programId: PublicKey.default,
      sourceId: sourceId as string,
      onObservation: async () => undefined,
    }), /source ID/);
  }
});

test("Solana backfill rejects gaps over its configured bound before delivery", async () => {
  let delivered = 0;
  const connection = {
    getSignaturesForAddress: async () => [
      { signature: "sig-new", slot: 2, blockTime: null, err: null, memo: null, confirmationStatus: "confirmed" },
      { signature: "sig-old", slot: 1, blockTime: null, err: null, memo: null, confirmationStatus: "confirmed" },
    ],
  } as unknown as Connection;
  const source = new SolanaLogSource({
    connection,
    programId: PublicKey.default,
    sourceId: "solana:mainnet-beta:program",
    onObservation: async () => { delivered++; },
  });

  await assert.rejects(source.backfill({ maxSignatures: 1 }), /exceeds maxSignatures/);
  assert.equal(delivered, 0);
});

test("Solana backfill paginates to its checkpoint before delivering the whole range", async () => {
  const delivered: string[] = [];
  const requests: Array<{ before?: string; until?: string; limit?: number }> = [];
  const newestFirst = Array.from({ length: 1_000 }, (_, index) => {
    const slot = 1_000 - index;
    return { signature: `sig-${slot}`, slot, blockTime: null, err: null, memo: null, confirmationStatus: "confirmed" };
  }) as Awaited<ReturnType<Connection["getSignaturesForAddress"]>>;
  const connection = {
    getSignaturesForAddress: async (_programId: PublicKey, options: { before?: string; until?: string; limit?: number }) => {
      requests.push(options);
      return options.before
        ? [{ signature: "sig-checkpoint", slot: 0, blockTime: null, err: null, memo: null, confirmationStatus: "confirmed" }]
        : newestFirst;
    },
    getTransaction: async (signature: string) => ({
      slot: Number(signature.slice(4)),
      blockTime: null,
      meta: { logMessages: [] },
    }),
  } as unknown as Connection;
  const source = new SolanaLogSource({
    connection,
    programId: PublicKey.default,
    sourceId: "solana:mainnet-beta:program",
    onObservation: async (observation) => { delivered.push(observation.signature); },
  });

  const result = await source.backfill({ untilSignature: "sig-checkpoint", maxSignatures: 1_000 });
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.before, "sig-1");
  assert.equal(requests[1]?.limit, 1);
  assert.equal(delivered.length, 1_000);
  assert.equal(delivered[0], "sig-1");
  assert.equal(delivered.at(-1), "sig-1000");
  assert.equal(result.observed, 1_000);
});
