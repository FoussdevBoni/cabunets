// Lots séquentiels sur un binaire MongoDB local explicite. Aucun accès à une base réelle.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const binary = process.env.MONGOMS_SYSTEM_BINARY;
if (!binary || !fs.statSync(binary).isFile()) throw Error("Binaire MongoDB local requis.");
const output = process.env.S035_VALIDATION_DIR || path.join(os.tmpdir(), "cabunets-s035-final-validation");
fs.mkdirSync(output, { recursive: true });
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
}
function inventory() {
  const files = [...walk(path.join(root, "src")), ...walk(path.join(root, "tests")),
    path.join(root, "package.json"), path.join(root, "tsconfig.json"), __filename, path.join(root, "scripts/test-isolation.cjs"), path.join(root, "scripts/run-isolated-tests.cjs")];
  return files.sort().map(file => ({ file: path.relative(root, file).replaceAll("\\", "/"),
    sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") }));
}
const before = inventory();
const tests = before.map(x => x.file).filter(x => /^tests\/.*\.test\.(ts|cjs)$/.test(x));
if (!tests.length) throw Error("Aucun fichier de test.");
const env = {};
for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "HOME", "ComSpec", "COMSPEC", "PATHEXT"]) {
  if (process.env[key]) env[key] = process.env[key];
}
Object.assign(env, { NODE_ENV: "test", MONGOMS_SYSTEM_BINARY: binary, MONGOMS_VERSION: "7.0.24",
  MONGOMS_RUNTIME_DOWNLOAD: "false", CABU_ISOLATED_TEST: "1", CABU_TEST_GUARD_READY: "1", NODE_OPTIONS: process.env.NODE_OPTIONS });
if (process.env.S06_MONGO_TOOLS_DIR) env.S06_MONGO_TOOLS_DIR = process.env.S06_MONGO_TOOLS_DIR;
fs.writeFileSync(path.join(output, "sources-before.json"), JSON.stringify(before, null, 2));
const results = [];
for (const file of tests) {
  const args = ["--test", "--test-concurrency=1", "-r", "ts-node/register/transpile-only", file];
  const run = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 600000,
    maxBuffer: 20 * 1024 * 1024, windowsHide: true });
  const log = (run.stdout || "") + (run.stderr || "") + (run.error ? "\n" + run.error.message : "");
  const name = file.replace(/^tests\//, "").replaceAll("/", "_") + ".log";
  fs.writeFileSync(path.join(output, name), log);
  const count = key => Number((log.match(new RegExp("^# " + key + " (\\d+)", "m")) || [0, 0])[1]);
  results.push({ file, command: ["node", ...args], exit: run.status, signal: run.signal,
    tests: count("tests"), pass: count("pass"), fail: count("fail"), skipped: count("skipped"),
    cancelled: count("cancelled"), log: name });
  console.log(file + " : " + run.status);
  fs.writeFileSync(path.join(output, "lots.json"), JSON.stringify(results, null, 2));
}
const after = inventory();
fs.writeFileSync(path.join(output, "sources-after.json"), JSON.stringify(after, null, 2));
const unchanged = JSON.stringify(before) === JSON.stringify(after);
const complete = results.length === tests.length && results.every(r =>
  r.exit === 0 && r.tests > 0 && r.pass === r.tests && !r.fail && !r.skipped && !r.cancelled);
fs.writeFileSync(path.join(output, "summary.json"), JSON.stringify({ files: tests.length, unchanged, complete,
  passed: unchanged && complete }, null, 2));
process.exitCode = unchanged && complete ? 0 : 1;

