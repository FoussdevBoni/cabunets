const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
test('les connexions externes sont bloquées avant la résolution réseau', () => {
  assert.throws(() => net.connect({ host: 'provider.invalid', port: 443 }), /Connexion externe interdite/);
  assert.deepEqual(require('dotenv').config({ path: '.env' }), { parsed: {} });
});
test('une configuration héritée incompatible arrête le processus avant les imports', () => {
  const env = { ...process.env, NODE_OPTIONS: '', CABU_TEST_GUARD_READY: '', MONGO_URI: 'mongodb://remote.invalid:27017/test' };
  const child = spawnSync(process.execPath, ['--require', path.resolve(__dirname, '../scripts/test-isolation.cjs'), '-e', 'process.exit(42)'],
    { env, encoding: 'utf8', windowsHide: true });
  assert.notEqual(child.status, 0);
  assert.notEqual(child.status, 42);
  assert.match(child.stderr, /Configuration héritée interdite/);
  assert.doesNotMatch(child.stderr, /remote\.invalid/);
});
test('NODE_ENV seul ne permet pas de démarrer le garde', () => {
  const env = { ...process.env, NODE_OPTIONS: '', CABU_ISOLATED_TEST: '', CABU_TEST_GUARD_READY: '' };
  const child = spawnSync(process.execPath, ['--require', path.resolve(__dirname, '../scripts/test-isolation.cjs'), '-e', 'process.exit(42)'],
    { env, encoding: 'utf8', windowsHide: true });
  assert.notEqual(child.status, 42);
  assert.match(child.stderr, /Tests isolés requis/);
});
