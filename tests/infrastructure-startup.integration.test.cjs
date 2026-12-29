const { test } = require("node:test");
const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function start(app, uri) {
  const port = await freePort();
  const child = fork(path.join(__dirname, "fixtures/s06-start-service.cjs"), [app], {
    env: { ...process.env, MONGO_URI: uri, PORT: String(port), FINANCIAL_RECOVERY_MODE: "1" },
    execArgv: [], silent: true
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  try {
    const deadline = Date.now() + 45000;
    let response;
    while (Date.now() < deadline && child.exitCode === null) {
      try { response = await fetch("http://127.0.0.1:" + port + "/health/ready"); if (response.ok) break; }
      catch { /* startup in progress */ }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.equal(response?.status, 200, "Service local non disponible : " + output.slice(-1500));
    const exit = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
    child.send("stop");
    const timer = setTimeout(() => child.kill(), 15000);
    const result = await exit; clearTimeout(timer);
    assert.equal(result.code, 0, "Arrêt non propre : " + output.slice(-1500));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}
test("S06 démarrage et arrêt contrôlé de Cabunets et Cabupay", { timeout: 120000 }, async () => {
  const rs = await MongoMemoryReplSet.create({ binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY, version: "7.0.24" },
    replSet: { count: 1, storageEngine: "wiredTiger" } });
  try {
    await start(path.resolve(__dirname, "../src/app.ts"), rs.getUri("s06_cabunets"));
    await start(path.resolve(__dirname, "../../../cabupay/src/app.ts"), rs.getUri("s06_cabupay"));
  } finally { await rs.stop(); }
});
