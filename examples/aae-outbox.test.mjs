import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import fixture from "./aae-economy-event.json" with { type: "json" };
import { demo, drain, memoryJournal } from "./aae-outbox.mjs";

test("lose the first ACK, then replay the outbox", async () => {
  assert.deepEqual(await demo(memoryJournal()), { requests: 2, accepted: 1 });
});

test("reject a remote plaintext endpoint before consuming a record", async () => {
  await assert.rejects(drain([fixture], "http://example.org", memoryJournal()), /HTTPS/);
});

test("park after three attempts and hold back later records", async (t) => {
  const received = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { delivery_id, event, trust } = JSON.parse(body);
    received.push([delivery_id, event.projection.payment_mode, trust]);
    res.writeHead(event.seq === 14 ? 503 : 204).end();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const rows = ["mock", "local-validator", "devnet", "mock"].map((payment_mode, i) => ({
    ...fixture, seq: 12 + i, projection: { ...fixture.projection, payment_mode },
  }));
  const journal = memoryJournal();
  const delays = [];
  for (let pass = 0; pass < 2; pass++) {
    assert.equal(await drain(rows, url, journal, ms => delays.push(ms)), "aae:match_01:14");
  }
  assert.deepEqual(delays, [100, 200]);
  assert.deepEqual(received, [0, 1, 2, 2, 2].map(i =>
    [`aae:match_01:${12 + i}`, rows[i].projection.payment_mode, "notification_only"]));
});

test("a journal failure after acceptance leaves the send loop", async (t) => {
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    req.resume();
    res.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const journal = memoryJournal();
  journal.write = () => { throw new Error("checkpoint failed"); };
  const url = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(drain([fixture], url, journal), /checkpoint failed/);
  assert.equal(requests, 1);
});
