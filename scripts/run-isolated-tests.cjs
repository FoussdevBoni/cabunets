const path = require('node:path');
const { spawnSync } = require('node:child_process');
const guard = path.join(__dirname, 'test-isolation.cjs').replaceAll('\\', '/');
const env = {};
for (const key of ['PATH','Path','SystemRoot','SYSTEMROOT','WINDIR','TEMP','TMP','USERPROFILE','HOME','ComSpec','COMSPEC','PATHEXT','MONGOMS_SYSTEM_BINARY','S035_VALIDATION_DIR','S06_MONGO_TOOLS_DIR']) {
  if (process.env[key]) env[key] = process.env[key];
}
Object.assign(env, { NODE_ENV: 'test', CABU_ISOLATED_TEST: '1', MONGOMS_RUNTIME_DOWNLOAD: 'false',
  MONGOMS_VERSION: '7.0.24', NODE_OPTIONS: '--require="' + guard + '"' });
if (env.MONGOMS_SYSTEM_BINARY) env.CP05_MONGOD = env.MONGOMS_SYSTEM_BINARY;
const run = spawnSync(process.execPath, process.argv.slice(2), { env, stdio: 'inherit', windowsHide: true });
if (run.error) console.error(run.error.message);
process.exitCode = run.status ?? 1;
