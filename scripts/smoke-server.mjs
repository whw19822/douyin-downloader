import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DOUYIN_EMBEDDED_SERVER = '1';
process.env.DOUYIN_COOKIE = '';
process.env.DOUYIN_PROXY = '';
const { createAndStartServer } = await import('../dist-server/server.mjs');
const dataDir = await mkdtemp(join(tmpdir(), 'studio-smoke-'));
process.env.DOUYIN_DOWNLOAD_BASE_DIR = dataDir;
let handle;
try {
  handle = await createAndStartServer({ dataDir, port: 0, host: '127.0.0.1' });
  const origin = `http://127.0.0.1:${handle.port}`;
  const request = (route, init) => fetch(origin + route, init);
  const post = (route, body) => request(route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(body),
  });
  assert.match(await (await request('/')).text(), /id="root"/);
  assert.equal((await request('/api/health')).status, 200);
  assert.equal((await request('/api/unknown')).status, 404);
  assert.equal((await request('/api/settings', { headers: { Origin: 'https://example.com' } })).status, 403);
  assert.equal((await post('/api/settings', { startDate: '2026-12-12', endDate: '2026-01-01' })).status, 400);
  assert.equal((await post('/api/jobs', { discoveryId: 'test', selectedAwemeIds: [] })).status, 400);
  const works = Array.from({ length: 20 }, (_, i) => ({
    awemeId: String(1000 + i), title: '测试', author: '示例', authorId: 'example',
    type: 'video', mode: 'post', sourceUrl: `https://www.douyin.com/video/${1000 + i}`,
    imageUrls: [], sizeBytes: 0, publishDate: '2026-12-12', publishTs: 0,
  }));
  const created = await post('/api/jobs', {
    works,
    settings: { includeVideo: false, includeCover: false, includeJson: true, minFreeDiskGb: 0, concurrency: 1 },
  });
  assert.equal(created.status, 201);
  const { job } = await created.json();
  const route = '/api/jobs/' + job.jobId;
  const pause = await (await post(route + '/pause')).json();
  assert.ok(['paused', 'success'].includes(pause.job.status));
  assert.ok((await post(route + '/resume')).ok);
  for (let i = 0; i < 100; i++) {
    if ((await (await request(route)).json()).job.status === 'success') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal((await (await request('/api/archive')).json()).items.length, works.length);
  const zip = await request('/api/files/job/' + job.jobId + '/zip');
  assert.equal(zip.headers.get('content-type'), 'application/zip');
  const bytes = Buffer.from(await zip.arrayBuffer());
  assert.equal(bytes.readUInt32LE(0), 0x04034b50);
  assert.equal(bytes.readUInt16LE(bytes.length - 12), works.length);
  console.log('Production smoke test passed (HTTP, queue, archive, ZIP).');
} finally {
  await handle?.close();
  await rm(dataDir, { recursive: true, force: true });
}
