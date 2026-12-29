// Préchargé avant les imports applicatifs et propagé aux processus de test enfants.
const net = require('node:net');
const fs = require('node:fs');
const sensitive = /(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASS|API_KEY|SERVICE_ROLE_KEY|CLIENTS_JSON|MONGO_URI|MONGODB_URI|DATABASE_URL|SMTP_HOST|MAIL_USER)(?:$|_)/i;
if (process.env.NODE_ENV !== 'test' || process.env.CABU_ISOLATED_TEST !== '1') {
  throw new Error('Tests isolés requis. Utiliser le lanceur de tests du projet.');
}
// Le lanceur ne transmet aucun secret. Les processus enfants héritent des fixtures
// créées après le préchargement par les tests eux-mêmes.
if (process.env.CABU_TEST_GUARD_READY !== '1') {
  const forbidden = Object.keys(process.env).filter(k => sensitive.test(k) && process.env[k]);
  if (forbidden.length) throw new Error('Configuration héritée interdite dans les tests : ' + forbidden.join(', '));
}
if (process.env.MONGOMS_RUNTIME_DOWNLOAD !== 'false' ||
    (process.env.MONGOMS_SYSTEM_BINARY && !fs.existsSync(process.env.MONGOMS_SYSTEM_BINARY))) {
  throw new Error('MongoDB de test doit utiliser un binaire local, sans téléchargement.');
}
process.env.CABU_TEST_GUARD_READY = '1';
// Neutralise dotenv avant que les modules applicatifs puissent lire un fichier .env.
const dotenv = require('dotenv');
dotenv.config = dotenv.configDotenv = () => ({ parsed: {} });
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const a = Array.isArray(args[0]) ? args[0] : args;
  const o = a[0];
  let host;
  if (o && typeof o === 'object') {
    if (o.path) throw new Error('Socket local non autorisé dans les tests.');
    host = o.host || o.hostname;
  } else if (typeof o === 'number' || (typeof o === 'string' && /^\d+$/.test(o))) {
    host = typeof a[1] === 'string' ? a[1] : undefined;
  } else {
    throw new Error('Type de connexion non autorisé dans les tests.');
  }
  if (host && !/^(?:localhost|127(?:\.\d{1,3}){3}|::1|\[::1\])$/i.test(host)) {
    throw new Error('Connexion externe interdite dans les tests.');
  }
  return connect.apply(this, args);
};
// Configuration Supabase fictive pour les imports qui exigent une URL et une clé.
process.env.SUPABASE_URL ||= 'https://example.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'isolated-test-only';
