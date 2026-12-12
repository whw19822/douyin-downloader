import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { DiscoveredWork } from '../src/lib/types';
import { BatchJobStore } from './jobStore';
import { downloadBinaryFile, fetchMedia, OversizedVideoError } from './mediaDownloader';

const cdn = 'https://v26-web.douyinvod.com/video.mp4';
const media = () => new Response(new Uint8Array([1, 2, 3]), {
  headers: { 'Content-Type': 'video/mp4', 'Content-Length': '3' },
});

function workspace(t: TestContext) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));
  const previous = process.env.DOUYIN_DOWNLOAD_BASE_DIR;
  process.env.DOUYIN_DOWNLOAD_BASE_DIR = dataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.DOUYIN_DOWNLOAD_BASE_DIR;
    else process.env.DOUYIN_DOWNLOAD_BASE_DIR = previous;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return dataDir;
}

async function until(done: () => boolean) {
  for (let tries = 0; tries < 300 && !done(); tries++) await delay(10);
  assert.ok(done(), '队列未在预期时间内进入指定状态');
}

const works: DiscoveredWork[] = ['111', '222', '333'].map((id) => ({
  awemeId: id, author: 'test', authorId: 'uid', title: id, imageUrls: [],
  type: 'video', mode: 'post', sizeBytes: 3, videoUrl: cdn,
  sourceUrl: 'https://www.douyin.com/video/' + id,
  publishDate: '2026-12-12', publishTs: 0,
}));
const settings = { concurrency: 1, minFreeDiskGb: 0, retryTimes: 0 };

test('pause drains the active download, persists the backlog and resumes only unfinished works', async (t) => {
  const dataDir = workspace(t);
  const request = t.mock.method(globalThis, 'fetch', async () => media());
  const store = new BatchJobStore({ dataDir });
  const job = await store.createJob({ works }, settings);
  store.pauseJob(job.jobId);
  await until(() => job.running === 0);
  assert.equal(job.status, 'paused');
  assert.equal(job.success, 1);
  assert.equal(job.pending, 2);
  const restored = new BatchJobStore({ dataDir });
  assert.equal(restored.getJob(job.jobId)?.pending, 2);
  const resumed = restored.resumeJob(job.jobId)!;
  restored.resumeJob(job.jobId);
  await until(() => resumed.status === 'success');
  assert.equal(resumed.success, 3);
  assert.equal(request.mock.callCount(), 3);
  const files = restored.getArchiveFiles('111');
  assert.equal(files.length, 2);
  fs.truncateSync(files.find((f) => f.kind === 'video')!.absolutePath, 1);
  assert.equal(restored.listArchive().find((a) => a.awemeId === '111')?.filePresent, false);
  const repair = await restored.createJob({ works });
  await until(() => repair.status === 'success');
  assert.equal(repair.skipped, 2);
  assert.equal(request.mock.callCount(), 4);
});

test('immediate retry after cancellation waits for cleanup and keeps the concurrency limit', async (t) => {
  const store = new BatchJobStore({ dataDir: workspace(t) });
  let current = 0;
  let peak = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    peak = Math.max(peak, ++current);
    await delay(25);
    current--;
    return media();
  });
  const job = await store.createJob({ works }, settings);
  store.cancelJob(job.jobId);
  store.retryFailedItems(job.jobId);
  await until(() => job.status === 'success');
  assert.equal(job.success, 3);
  assert.equal(peak, 1);
});

test('individual oversized downloads use the same queue and respect pause and cancel', async (t) => {
  const store = new BatchJobStore({ dataDir: workspace(t) });
  const request = t.mock.method(globalThis, 'fetch', async () => media());
  const job = await store.createJob({
    works: works.map((w) => ({ ...w, sizeBytes: 2 * 1048576 })),
  }, { ...settings, maxVideoSizeMb: 1 });
  assert.equal(job.skipped, 3);
  for (const item of job.items) store.downloadSingleJobItem(job.jobId, item.itemId);
  assert.equal(job.running, 1);
  store.pauseJob(job.jobId);
  await until(() => job.running === 0);
  assert.equal(request.mock.callCount(), 1);
  store.cancelJob(job.jobId);
  assert.equal(job.status, 'cancelled');
  assert.equal(job.failed, 2);
  assert.equal(job.success, 1);
});

test('redirects are checked before connecting and CDN requests omit login cookies', async () => {
  const visits: string[] = [];
  const stub: typeof fetch = async (url, init) => {
    visits.push(String(url));
    assert.equal(init?.redirect, 'manual');
    assert.equal(new Headers(init?.headers).get('cookie'), visits.length === 1 ? 'session=test' : null);
    return Response.redirect(visits.length === 1 ? cdn : 'https://example.org', 302);
  };
  await assert.rejects(fetchMedia('https://www.douyin.com/play', {
    headers: { Cookie: 'session=test' },
  }, stub), /不受信任/);
  assert.equal(visits.length, 2);
});

test('timeouts, HTML errors, size limits and truncated data never replace the previous file', async (t) => {
  const dir = workspace(t);
  const dest = path.join(dir, 'movie.mp4');
  fs.writeFileSync(dest, 'old');
  const responses = [
    new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); } })),
    new Response('<html>', { headers: { 'Content-Type': 'text/html' } }),
    media(),
    new Response(new Uint8Array([1]), { headers: { 'Content-Length': '10' } }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  await assert.rejects(downloadBinaryFile(cdn, dest, { idleTimeoutMs: 80 }), /超时/);
  await assert.rejects(downloadBinaryFile(cdn, dest), /非媒体/);
  await assert.rejects(downloadBinaryFile(cdn, dest, { maxSizeBytes: 1 }), OversizedVideoError);
  await assert.rejects(downloadBinaryFile(cdn, dest), /不完整/);
  assert.deepEqual(fs.readdirSync(dir), ['movie.mp4']);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'old');
});
