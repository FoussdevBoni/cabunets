import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import config from '../vite.config.ts';

// Configuration réservée au serveur de réception local, sans lecture des fichiers .env.
export default async (env) => {
  const base = typeof config === 'function' ? await config(env) : config;
  return { ...base, envDir: false, define: { ...base.define,
    'import.meta.env.VITE_API_URL': JSON.stringify('http://127.0.0.1:3109/api') },
    plugins: [...(base.plugins || []), { name: 's035-local-fixtures', configureServer(server) {
      server.middlewares.use('/__s035_bootstrap', (req, res) => {
        const role = new URL(req.url, 'http://127.0.0.1').searchParams.get('role');
        const routes = { admin: '/admin/soldes-historiques', client: '/client/achats', vendeur: '/vendeur/retraits' };
        if (!role || !routes[role]) { res.writeHead(400).end(); return; }
        const marker = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'cabunets-compat-ui.json'), 'utf8'));
        const value = JSON.stringify({ userData: JSON.stringify({ token: marker.tokens[role] }),
          _persist: JSON.stringify({ version: -1, rehydrated: true }) });
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        const allowed = ['/admin/soldes-historiques', '/admin/wallets', '/admin/settings', '/admin/retraits', '/admin/remboursements',
          '/client/achats', '/vendeur/retraits', '/vendeur/orders'];
        const requested = new URL(req.url, 'http://127.0.0.1').searchParams.get('route');
        const destination = requested && allowed.includes(requested) && requested.startsWith('/' + role + '/') ? requested : routes[role];
        res.end(`<script>localStorage.setItem('persist:root', ${JSON.stringify(value)}); location.replace('/');</script>`);
      });
    } }] };
};
