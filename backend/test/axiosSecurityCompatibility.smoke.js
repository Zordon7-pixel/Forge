// Actual installed Axios over loopback only; the retired SDK is not involved.
const assert = require('node:assert/strict');
const http = require('node:http');
const axios = require('axios');
async function main() {
  assert.equal(axios.VERSION, '1.20.0');
  const manifest = require('../package.json'), lock = require('../package-lock.json');
  assert.equal(manifest.dependencies.axios, '1.20.0');
  assert.equal(manifest.dependencies['garmin-connect'], undefined);
  assert.equal(lock.packages[''].dependencies['garmin-connect'], undefined);
  assert.equal(lock.packages['node_modules/garmin-connect'], undefined);
  assert.throws(() => require.resolve('garmin-connect'), { code: 'MODULE_NOT_FOUND' });
  const seen = []; let hanging;
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    if (req.url === '/hang') { hanging?.(); return; }
    res.writeHead(req.url === '/401' ? 401 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([{ activityId: 7, distance: 0 }]));
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const client = axios.create({ baseURL: base, proxy: false, timeout: 1000, maxRedirects: 0,
      headers: { Authorization: 'Bearer synthetic-token' } });
    client.interceptors.request.use(config => {
      assert.equal(new URL(config.url, config.baseURL).origin, base, 'loopback only'); return config;
    });
    assert.deepEqual((await client.get('/activities', { params: { start: 0, limit: 2 } })).data, [{ activityId: 7, distance: 0 }]);
    assert.equal(seen[0].url, '/activities?start=0&limit=2');
    assert.equal(seen[0].auth, 'Bearer synthetic-token');
    assert.deepEqual((await client.get('/activity/7')).data, [{ activityId: 7, distance: 0 }]);
    await assert.rejects(client.get('/401'), e => axios.isAxiosError(e) && e.response?.status === 401 && e.code === 'ERR_BAD_REQUEST');
    const controller = new AbortController(), arrived = new Promise(resolve => { hanging = resolve; });
    const rejected = assert.rejects(client.get('/hang', { signal: controller.signal }), e => axios.isCancel(e) && e.code === 'ERR_CANCELED');
    await arrived; controller.abort(); await rejected;
    await assert.rejects(client.get('/hang', { timeout: 25 }), e => axios.isAxiosError(e) && e.code === 'ECONNABORTED');
    console.log('Axios 1.20.0 PASS: loopback auth/query/detail/401/cancel/timeout; retired dependency absent');
  } finally { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
