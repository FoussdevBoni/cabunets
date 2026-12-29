const { test } = require("node:test");
const assert = require("node:assert/strict");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const { mongo: { MongoClient } } = require("mongoose");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { transform, sha256 } = require("../scripts/backup-crypto.cjs");

const hash = data => crypto.createHash("sha256").update(data).digest("hex");
function run(tool, args) {
  const result = spawnSync(tool, args, { encoding: "utf8", timeout: 120000, windowsHide: true });
  if (result.error || result.status !== 0) throw new Error("MongoDB tool failed: " + path.basename(tool) + " / " + result.status);
}

test("S06 sauvegarde chiffrée et restauration isolée des deux bases", { timeout: 180000 }, async () => {
  const tools = process.env.S06_MONGO_TOOLS_DIR || process.argv[2];
  assert.ok(tools && path.isAbsolute(tools), "Chemin absolu des outils requis");
  assert.equal(process.env.CABU_ISOLATED_TEST, "1");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cabunets-s06-restore-"));
  let rs, client;
  const start = Date.now();
  try {
    rs = await MongoMemoryReplSet.create({ binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY, version: "7.0.24" },
      replSet: { count: 1, storageEngine: "wiredTiger" } });
    client = new MongoClient(rs.getUri());
    await client.connect();
    const fixture = {
      users: [{ _id: "user-1", role: "seller" }],
      offers: [{ _id: "offer-1", owner: "user-1" }],
      orders: [{ _id: "order-1", offer: "offer-1", receipt: "private/object-1" }],
      payments: [{ _id: "pay-1", state: "CONFIRMED", amount: "100.00", currency: "CDF" },
        { _id: "pay-2", state: "UNKNOWN", amount: "20.00", currency: "CDF" }],
      withdrawals: [{ _id: "withdraw-1", state: "UNKNOWN", amount: "30.00", currency: "CDF" }],
      reservations: [{ _id: "reserve-1", reference: "withdraw-1", amount: "30.00", currency: "CDF" }],
      refunds: [{ _id: "refund-1", state: "PROCESSING", amount: "10.00", currency: "CDF" }],
      debts: [{ _id: "debt-1", amount: "5.00", currency: "CDF" }],
      adjustments: [{ _id: "adjust-1", debt: "debt-1", amount: "2.00" }],
      notifications: [{ _id: "event-1", state: "sent", reference: "pay-1" }],
      files: [{ _id: "file-1", key: "private/object-1", sha256: hash(Buffer.from("fiction")) }]
    };
    const names = ["s06_cabunets", "s06_cabupay"];
    for (const name of names) {
      const db = client.db(name);
      for (const [collection, rows] of Object.entries(fixture)) await db.collection(collection).insertMany(rows);
      await db.collection("refunds").createIndex({ _id: 1 });
      await db.collection("reservations").createIndex({ reference: 1 }, { unique: true });
    }
    const uri = rs.getUri();
    const exe = name => path.join(tools, name + (process.platform === "win32" ? ".exe" : ""));
    const key = crypto.randomBytes(32);
    let dumpMs = 0, restoreMs = 0;
    for (const name of names) {
      const archive = path.join(dir, name + ".archive");
      const protectedFile = archive + ".enc";
      const t = Date.now();
      run(exe("mongodump"), ["--uri", uri, "--db", name, "--archive=" + archive, "--gzip"]);
      dumpMs += Date.now() - t;
      const rawHash = await sha256(archive);
      await transform("encrypt", archive, protectedFile, key);
      const expected = await sha256(protectedFile);
      const tampered = await fs.readFile(protectedFile); tampered[tampered.length - 1] ^= 1;
      const damaged = protectedFile + ".damaged";
      await fs.writeFile(damaged, tampered);
      assert.notEqual(await sha256(damaged), expected);
      await assert.rejects(transform("decrypt", damaged, archive + ".refused", key));
      await transform("decrypt", protectedFile, archive + ".restored", key);
      assert.equal(await sha256(archive + ".restored"), rawHash);
      const t2 = Date.now();
      run(exe("mongorestore"), ["--uri", uri, "--archive=" + archive + ".restored", "--gzip",
        "--nsInclude=" + name + ".*", "--nsFrom=" + name + ".*", "--nsTo=" + name + "_restored.*", "--stopOnError"]);
      restoreMs += Date.now() - t2;
      const dest = client.db(name + "_restored");
      for (const [collection, rows] of Object.entries(fixture)) {
        const actual = await dest.collection(collection).find().sort({ _id: 1 }).toArray();
        assert.deepEqual(actual, [...rows].sort((a, b) => a._id.localeCompare(b._id)));
      }
      const indexes = await dest.collection("reservations").indexes();
      assert.ok(indexes.some(i => i.unique && i.key.reference === 1));
    }
    console.log(JSON.stringify({ databases: names.length, collectionsPerDatabase: Object.keys(fixture).length,
      dumpMs, restoreMs, totalMs: Date.now() - start, tamperedRejected: true }));
  } finally {
    if (client) await client.close();
    if (rs) await rs.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
