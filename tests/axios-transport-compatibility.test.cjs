const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const axios = require('axios');

async function localServer(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, close: async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  } };
}

test('Axios preserves a definitive HTTP rejection', async () => {
  const server = await localServer((_req, res) => { res.writeHead(409); res.end('rejected'); });
  try {
    await assert.rejects(axios.post(server.url, {}, { maxRedirects: 0, timeout: 2000 }),
      error => axios.isAxiosError(error) && error.response?.status === 409);
  } finally { await server.close(); }
});

test('Axios does not repeat an initiation when the response body stalls', async () => {
  let requests = 0;
  const server = await localServer((_req, res) => {
    requests++; res.writeHead(200, { 'Content-Type': 'text/plain' }); res.write('partial');
  });
  try {
    await assert.rejects(axios.post(server.url, {}, { maxRedirects: 0, timeout: 150 }),
      error => axios.isAxiosError(error) && ['ECONNABORTED', 'ETIMEDOUT'].includes(error.code));
    assert.equal(requests, 1);
  } finally { await server.close(); }
});

test('Axios does not follow redirects with authenticated requests when disabled', async () => {
  let redirected = 0;
  const server = await localServer((req, res) => {
    if (req.url === '/redirected') { redirected++; res.end('unexpected'); }
    else { res.writeHead(302, { Location: '/redirected' }); res.end(); }
  });
  try {
    await assert.rejects(axios.get(server.url, { maxRedirects: 0, timeout: 2000,
      headers: { Authorization: 'Bearer local-test-only' } }), error => error.response?.status === 302);
    assert.equal(redirected, 0);
  } finally { await server.close(); }
});
