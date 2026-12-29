const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const express = require("express");
const { MongoMemoryReplSet, MongoMemoryServer } = require("mongodb-memory-server");
const infra = require("../src/operations/infrastructure.ts");
const diagnostics = require("../src/operations/diagnostics.ts");

test("S06 les initiations sont suspendues en reprise et les configurations invalides refusées", () => {
  const previous = process.env.FINANCIAL_RECOVERY_MODE;
  try {
    delete process.env.FINANCIAL_RECOVERY_MODE;
    assert.doesNotThrow(infra.assertFinancialInitiationsEnabled);
    process.env.FINANCIAL_RECOVERY_MODE = "1";
    assert.throws(infra.assertFinancialInitiationsEnabled, e => e.statusCode === 503);
    process.env.FINANCIAL_RECOVERY_MODE = "invalid";
    assert.throws(infra.assertFinancialInitiationsEnabled, e => e.statusCode === 503);
  } finally {
    if (previous === undefined) delete process.env.FINANCIAL_RECOVERY_MODE;
    else process.env.FINANCIAL_RECOVERY_MODE = previous;
  }
});

test("S06 arrêt attend la tâche en cours et interdit une nouvelle exécution", async () => {
  let release, calls = 0, finished = false;
  const gate = new Promise(resolve => { release = resolve; });
  const job = infra.managedTask(async () => { calls++; await gate; finished = true; });
  const first = job.run();
  assert.equal(job.run(), first);
  let stopped = false;
  const stopping = job.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  release(); await stopping;
  assert.equal(finished, true);
  assert.equal(job.run(), undefined);
  assert.equal(calls, 1);
});

test("S06 santé et index vérifiés en lecture seule sur replica set isolé", { timeout: 90000 }, async () => {
  let rs, server;
  const app = express(); app.use("/health", infra.healthRoutes());
  try {
    server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    assert.equal((await fetch(base + "/health/live")).status, 200);
    assert.equal((await fetch(base + "/health/ready")).status, 503);
    rs = await MongoMemoryReplSet.create({ binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY, version: "7.0.24" },
      replSet: { count: 1, storageEngine: "wiredTiger" } });
    await mongoose.connect(rs.getUri(), { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 3000 });
    assert.equal((await fetch(base + "/health/ready")).status, 200);
    const col = mongoose.connection.db.collection("test_indexes");
    await col.createIndex({ owner: 1, reference: 1 }, { unique: true, name: "owner_ref" });
    await infra.verifyIndex(col, { owner: 1, reference: 1 }, { unique: true, name: "owner_ref" });
    await assert.rejects(infra.verifyIndex(col, { reference: 1, owner: 1 }, { unique: true }));
    await assert.rejects(infra.verifyIndex(col, { owner: 1, reference: 1 }));
    await mongoose.connection.db.collection("worker_health").insertOne({
      _id: "cabupay_inbox", result: "failed", lastAttemptAt: new Date()
    });
    const snapshot = await diagnostics.operationalSnapshot();
    assert.equal(snapshot.workers.find(w => w.name === "cabupay_inbox").state, "degraded");
    assert.equal(snapshot.workers.find(w => w.name === "withdrawal_sync").state, "unknown");
    assert.ok(snapshot.alerts.includes("WORKER_cabupay_inbox_degraded"));
    assert.equal(diagnostics.workerState({ lastAttemptAt: new Date(0), result: "ok" }, Date.now(), 90000), "stale");
    assert.equal(snapshot.external.backup, "unverified");
    await mongoose.disconnect();
    assert.equal((await fetch(base + "/health/ready")).status, 503);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
    if (rs) await rs.stop();
  }
});
