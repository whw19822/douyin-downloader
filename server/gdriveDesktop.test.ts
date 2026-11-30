import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  detectGoogleDriveDesktopStatus,
  normalizeGdriveSubfolder,
  resolveGdriveTargetDir,
  testGdriveDesktopDestination,
  transferStagedFilesToGdriveDesktop,
  waitForSufficientDiskSpace,
} from './gdriveDesktop';
import { BatchJobStore, serializeJobForClient } from './jobStore';

test('normalizeGdriveSubfolder and resolveGdriveTargetDir validate and normalize paths', () => {
  assert.deepEqual(normalizeGdriveSubfolder('  /DouyinBackup/Likes/ '), {
    valid: true,
    normalized: 'DouyinBackup/Likes',
  });
  assert.equal(normalizeGdriveSubfolder('../escape').valid, false);
  assert.equal(normalizeGdriveSubfolder('bad:name').valid, false);

  const ok = resolveGdriveTargetDir(
    '/Users/demo/Library/CloudStorage/GoogleDrive-a@gmail.com/我的云端硬盘',
    'DouyinBackup/2026',
  );
  assert.equal(ok.valid, true);
  assert.equal(
    ok.targetDir,
    '/Users/demo/Library/CloudStorage/GoogleDrive-a@gmail.com/我的云端硬盘/DouyinBackup/2026',
  );

  assert.equal(resolveGdriveTargetDir('').valid, false);
  assert.equal(resolveGdriveTargetDir('relative/path').valid, false);
  assert.equal(resolveGdriveTargetDir('/Users/demo/../etc').valid, false);
});

test('detectGoogleDriveDesktopStatus discovers macOS CloudStorage GoogleDrive mounts', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-gdrive-detect-'));
  try {
    const cloudDir = path.join(tmpDir, 'Library', 'CloudStorage');
    const cnMount = path.join(cloudDir, 'GoogleDrive-alice@gmail.com', '我的云端硬盘');
    const enMount = path.join(cloudDir, 'GoogleDrive-bob@gmail.com', 'My Drive');
    const appsDir = path.join(tmpDir, 'Applications');
    fs.mkdirSync(cnMount, { recursive: true });
    fs.mkdirSync(enMount, { recursive: true });
    fs.mkdirSync(path.join(appsDir, 'Google Drive.app'), { recursive: true });

    const status = detectGoogleDriveDesktopStatus({
      homeDir: tmpDir,
      cloudStorageDir: cloudDir,
      legacyVolumesDir: path.join(tmpDir, 'Volumes'),
      applicationsDir: appsDir,
      diskProbePath: tmpDir,
    });

    assert.equal(status.appInstalled, true);
    assert.equal(status.mounts.length, 2);
    assert.ok(
      status.mounts.some(
        (m) => m.account === 'alice@gmail.com' && m.mountPath === cnMount,
      ),
    );
    assert.ok(
      status.mounts.some(
        (m) => m.account === 'bob@gmail.com' && m.mountPath === enMount,
      ),
    );
    assert.ok(status.localDisk && status.localDisk.totalBytes > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('testGdriveDesktopDestination creates subfolder and verifies write permission', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-gdrive-write-'));
  try {
    const res = await testGdriveDesktopDestination(tmpDir, 'DouyinBackup/Likes', {
      diskProbePath: tmpDir,
    });
    assert.equal(res.ok, true);
    assert.equal(res.targetDir, path.join(tmpDir, 'DouyinBackup', 'Likes'));
    assert.equal(fs.existsSync(res.targetDir!), true);
    // Probe temp file must be cleaned up
    assert.equal(fs.readdirSync(res.targetDir!).length, 0);

    const missing = await testGdriveDesktopDestination(
      path.join(tmpDir, 'does-not-exist'),
      'DouyinBackup',
    );
    assert.equal(missing.ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('waitForSufficientDiskSpace pauses while low on space and resumes when freed', async () => {
  const GiB = 1073741824;
  let calls = 0;
  let waitedCount = 0;

  await waitForSufficientDiskSpace({
    minFreeDiskGb: 5,
    pollIntervalMs: 25,
    getDiskSpace: () => {
      calls += 1;
      return {
        path: '/',
        totalBytes: 256 * GiB,
        usedBytes: (calls < 3 ? 253 : 246) * GiB,
        freeBytes: (calls < 3 ? 3 : 10) * GiB,
      };
    },
    onWaiting: () => {
      waitedCount += 1;
    },
  });

  assert.equal(calls, 3);
  assert.equal(waitedCount, 2);

  // Supports aborting immediately while waiting
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(
    () =>
      waitForSufficientDiskSpace({
        minFreeDiskGb: 5,
        pollIntervalMs: 500,
        signal: ac.signal,
        getDiskSpace: () => ({
          path: '/',
          totalBytes: 256 * GiB,
          usedBytes: 255 * GiB,
          freeBytes: 1 * GiB,
        }),
      }),
    /已取消/,
  );
});

test('transferStagedFilesToGdriveDesktop moves staged files into Drive mount and cleans staging', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-gdrive-move-'));
  try {
    const stageRoot = path.join(tmpDir, 'stage');
    const mountRoot = path.join(tmpDir, 'mount');
    fs.mkdirSync(path.join(stageRoot, '我的喜欢'), { recursive: true });
    fs.mkdirSync(mountRoot, { recursive: true });

    const stagedVideo = path.join(stageRoot, '我的喜欢', '2026-11-30_demo_123.mp4');
    fs.writeFileSync(stagedVideo, 'video-payload-bytes');

    const res = await transferStagedFilesToGdriveDesktop(
      [
        {
          kind: 'video',
          filename: '2026-11-30_demo_123.mp4',
          absolutePath: stagedVideo,
          relativePath: '我的喜欢/2026-11-30_demo_123.mp4',
          sizeBytes: 19,
        },
      ],
      {
        mountPath: mountRoot,
        subfolder: 'DouyinBackup',
        stagingRootToClean: stageRoot,
      },
    );

    const expectedDest = path.join(
      mountRoot,
      'DouyinBackup',
      '我的喜欢',
      '2026-11-30_demo_123.mp4',
    );
    assert.equal(fs.existsSync(expectedDest), true);
    assert.equal(fs.readFileSync(expectedDest, 'utf8'), 'video-payload-bytes');
    assert.equal(fs.existsSync(stageRoot), false);
    assert.equal(res.transferredFiles[0].absolutePath, expectedDest);
    assert.deepEqual(res.remotePaths, [
      'gdrive://DouyinBackup/我的喜欢/2026-11-30_demo_123.mp4',
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BatchJobStore persists Google Drive Desktop settings and skips cloud-archived works', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-gdrive-store-'));
  const fakeMount = path.join(tmpDir, 'GoogleDriveMount');
  fs.mkdirSync(fakeMount, { recursive: true });

  try {
    const store = new BatchJobStore({ dataDir: tmpDir });
    store.updateSettings({
      storageTarget: 'gdrive_desktop',
      gdriveMountPath: fakeMount,
      gdriveSubfolder: 'DouyinLikes',
      minFreeDiskGb: 8,
      incremental: true,
      redownloadMissingFiles: true,
    });

    const statePath = path.join(tmpDir, 'state.json');
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        jobs: [],
        archive: [
          {
            awemeId: '7777777777777777777',
            title: '云盘已同步作品',
            author: 'Tester',
            authorId: 'u1',
            type: 'video',
            mode: 'like',
            publishDate: '2026-11-30',
            downloadedAt: new Date().toISOString(),
            quality: 'highest',
            sizeBytes: 1024,
            filename: 'demo',
            folderName: 'demo',
            sourceUrl: 'https://www.douyin.com/video/7777777777777777777',
            artifacts: ['MP4 视频 (highest)'],
            savedFiles: [],
            remotePaths: ['gdrive://DouyinLikes/我的喜欢/demo.mp4'],
            filePresent: false,
          },
        ],
        itemDiskFiles: {},
        archiveDiskFiles: {},
      }),
    );

    const reloaded = new BatchJobStore({ dataDir: tmpDir });
    const loaded = reloaded.getSettings();
    assert.equal(loaded.storageTarget, 'gdrive_desktop');
    assert.equal(loaded.gdriveMountPath, fakeMount);
    assert.equal(loaded.gdriveSubfolder, 'DouyinLikes');
    assert.equal(loaded.minFreeDiskGb, 8);

    const job = await reloaded.createJob({
      works: [
        {
          awemeId: '7777777777777777777',
          sourceUrl: 'https://www.douyin.com/video/7777777777777777777',
          type: 'video',
          mode: 'like',
          title: '云盘已同步作品',
          author: 'Tester',
          authorId: 'u1',
          publishDate: '2026-11-30',
          publishTs: 0,
          videoUrl: 'https://v3-web.douyinvod.com/demo.mp4',
          imageUrls: [],
          sizeBytes: 1024,
        },
      ],
    });

    assert.equal(job.items.length, 1);
    assert.equal(job.items[0].status, 'skipped');
    assert.match(job.items[0].message, /Google Drive/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BatchJobStore caches discovered works by discoveryId so large jobs submit without huge JSON bodies', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-discovery-cache-'));
  try {
    const store = new BatchJobStore({ dataDir: tmpDir });
    const fakeWorks = Array.from({ length: 5 }, (_, idx) => ({
      awemeId: `990000000000000000${idx}`,
      sourceUrl: `https://www.douyin.com/video/990000000000000000${idx}`,
      type: 'video' as const,
      mode: 'like' as const,
      title: `作品 ${idx}`,
      author: '作者',
      authorId: 'u1',
      publishDate: '2026-11-30',
      publishTs: 0,
      videoUrl: 'https://v3-web.douyinvod.com/demo.mp4',
      imageUrls: [],
      sizeBytes: 1024,
    }));

    // Seed archive so createJob skips immediately without performing network downloads
    fs.writeFileSync(
      path.join(tmpDir, 'state.json'),
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        jobs: [],
        archive: fakeWorks.map((w) => ({
          awemeId: w.awemeId,
          title: w.title,
          author: w.author,
          authorId: w.authorId,
          type: w.type,
          mode: w.mode,
          publishDate: w.publishDate,
          downloadedAt: new Date().toISOString(),
          quality: 'highest',
          sizeBytes: 1024,
          filename: w.awemeId,
          folderName: w.awemeId,
          sourceUrl: w.sourceUrl,
          artifacts: ['MP4 视频'],
          savedFiles: [],
          filePresent: false,
        })),
        itemDiskFiles: {},
        archiveDiskFiles: {},
      }),
    );

    const reloaded = new BatchJobStore({ dataDir: tmpDir });
    reloaded.updateSettings({ incremental: true, redownloadMissingFiles: false });

    // Inject into server-side discovery cache directly as discoverFromText does
    const discoveryId = (
      reloaded as unknown as {
        cacheDiscoveredWorks: (works: typeof fakeWorks) => string;
      }
    ).cacheDiscoveredWorks(fakeWorks);

    const job = await reloaded.createJob({
      discoveryId,
      selectedAwemeIds: [fakeWorks[1].awemeId, fakeWorks[3].awemeId],
    });

    assert.deepEqual(
      job.items.map((i) => i.awemeId),
      [fakeWorks[1].awemeId, fakeWorks[3].awemeId],
    );
    assert.ok(job.items.every((i) => i.status === 'skipped'));
    void store;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BatchJobStore.cancelJobItem cancels only the targeted item without cancelling sibling items', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-cancel-item-'));
  try {
    const store = new BatchJobStore({ dataDir: tmpDir });
    const now = new Date().toISOString();
    const jobId = 'job-cancel-single';
    const itemA = {
      itemId: `${jobId}-1`,
      awemeId: '1001',
      sourceUrl: 'https://www.douyin.com/video/1001',
      resolvedUrl: 'https://www.douyin.com/video/1001',
      type: 'video' as const,
      mode: 'post' as const,
      title: '作品 A',
      author: '作者',
      authorId: 'u1',
      publishDate: '2026-11-30',
      quality: 'highest' as const,
      sizeBytes: 0,
      filename: 'a',
      folderName: 'a',
      status: 'running' as const,
      progress: 40,
      retries: 0,
      message: '正在下载',
      upstreamStatus: 'live' as const,
      artifacts: ['MP4 视频'],
      savedFiles: [],
      downloadReady: false,
      updatedAt: now,
    };
    const itemB = {
      ...itemA,
      itemId: `${jobId}-2`,
      awemeId: '1002',
      title: '作品 B',
      status: 'pending' as const,
      progress: 0,
      message: '等待中',
    };

    const jobsMap = (store as unknown as { jobs: Map<string, unknown> }).jobs;
    const itemControllers = (
      store as unknown as { itemAbortControllers: Map<string, AbortController> }
    ).itemAbortControllers;
    const ctrlA = new AbortController();
    itemControllers.set(`${jobId}:${itemA.itemId}`, ctrlA);

    jobsMap.set(jobId, {
      jobId,
      label: '测试任务',
      createdAt: now,
      status: 'running',
      sourceUrls: [],
      settingsSnapshot: {
        ...store.getSettings(),
        hasCookie: false,
      },
      items: [itemA, itemB],
      total: 2,
      success: 0,
      skipped: 0,
      failed: 0,
      pending: 1,
      running: 1,
      progressPercent: 20,
      downloadableCount: 0,
    });

    const updated = store.cancelJobItem(jobId, itemA.itemId);
    assert.ok(updated);
    assert.equal(ctrlA.signal.aborted, true);
    assert.equal(updated!.items[0].status, 'cancelled');
    assert.equal(updated!.items[0].message, '已手动取消该作品');
    assert.equal(updated!.items[1].status, 'pending');
    assert.equal(updated!.status, 'running');

    // Cancelling the last remaining pending item finalizes the job as cancelled
    const afterAll = store.cancelJobItem(jobId, itemB.itemId);
    assert.ok(afterAll);
    assert.equal(afterAll!.items[1].status, 'cancelled');
    assert.equal(afterAll!.status, 'cancelled');
    assert.ok(afterAll!.finishedAt);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BatchJobStore skips oversized videos when maxVideoSizeMb is set and serializeJobForClient strips heavy URL fields', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-oversized-test-'));
  try {
    const store = new BatchJobStore({ dataDir: tmpDir });
    store.updateSettings({ maxVideoSizeMb: 100 });
    assert.equal(store.getSettings().maxVideoSizeMb, 100);

    const job = await store.createJob({
      works: [
        {
          awemeId: '8800001',
          sourceUrl: 'https://www.douyin.com/video/8800001',
          type: 'video',
          mode: 'like',
          title: '250MB 超大 4K 视频',
          author: '摄影师',
          authorId: 'u1',
          publishDate: '2026-11-30',
          publishTs: 0,
          videoUrl: 'https://v3-web.douyinvod.com/huge.mp4',
          coverUrl: 'https://p3-pc.douyinpic.com/cover.jpg',
          imageUrls: [],
          sizeBytes: 250 * 1048576,
        },
        {
          awemeId: '8800002',
          sourceUrl: 'https://www.douyin.com/note/8800002',
          type: 'gallery',
          mode: 'like',
          title: '普通图文不受视频体积阈值影响',
          author: '摄影师',
          authorId: 'u1',
          publishDate: '2026-11-30',
          publishTs: 0,
          imageUrls: [
            'https://p3-pc.douyinpic.com/1.jpg',
            'https://p3-pc.douyinpic.com/2.jpg',
          ],
          sizeBytes: 200 * 1048576,
        },
      ],
    });

    // Cancel immediately so gallery item doesn't attempt live CDN fetch
    store.cancelJob(job.jobId);

    assert.equal(job.items[0].status, 'skipped');
    assert.equal(job.items[0].skippedReason, 'oversized');
    assert.match(job.items[0].message, /超过阈值 100 MB/);

    const lean = serializeJobForClient(job);
    assert.equal(lean.items[0].mediaUrl, undefined);
    assert.equal(lean.items[0].coverUrl, undefined);
    assert.equal(lean.items[1].imageUrls, undefined);
    assert.equal(lean.items[1].imageCount, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
