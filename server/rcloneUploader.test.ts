import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildRcloneRemoteFilePath,
  normalizeRcloneDestination,
  parseRcloneAboutJson,
  parseRcloneListRemotes,
  testRcloneDestination,
  uploadFilesToRclone,
  type RcloneRunner,
} from './rcloneUploader';
import { BatchJobStore } from './jobStore';
import { PersistenceStore } from './persistence';
import { DEFAULT_BATCH_SETTINGS } from '../src/lib/types';

test('normalizeRcloneDestination validates and normalizes remote paths safely', () => {
  assert.deepEqual(normalizeRcloneDestination('gdrive:DouyinBackup/'), {
    valid: true,
    remoteName: 'gdrive',
    subPath: 'DouyinBackup',
    normalized: 'gdrive:DouyinBackup',
  });
  assert.deepEqual(normalizeRcloneDestination('gdrive:'), {
    valid: true,
    remoteName: 'gdrive',
    subPath: '',
    normalized: 'gdrive:',
  });
  assert.equal(normalizeRcloneDestination('').valid, false);
  assert.equal(normalizeRcloneDestination('--flag:bad').valid, false);
  assert.equal(normalizeRcloneDestination('gdrive:../escape').valid, false);
  assert.equal(normalizeRcloneDestination('no-colon-path').valid, false);
});

test('buildRcloneRemoteFilePath joins remote base and POSIX relative paths cleanly', () => {
  assert.equal(
    buildRcloneRemoteFilePath('gdrive:DouyinBackup', '博主A/2026-11-30_视频_123.mp4'),
    'gdrive:DouyinBackup/博主A/2026-11-30_视频_123.mp4',
  );
  assert.equal(
    buildRcloneRemoteFilePath('gdrive:', '博主A\\video.mp4'),
    'gdrive:博主A/video.mp4',
  );
});

test('parseRcloneListRemotes and parseRcloneAboutJson parse rclone CLI output accurately', () => {
  const remotes = parseRcloneListRemotes('gdrive:      drive\nonedrive:    onedrive\n');
  assert.deepEqual(remotes, [
    { name: 'gdrive', type: 'drive' },
    { name: 'onedrive', type: 'onedrive' },
  ]);

  const quota = parseRcloneAboutJson(
    JSON.stringify({ total: 2_000_000_000_000, used: 500_000_000_000, free: 1_500_000_000_000 }),
  );
  assert.equal(quota.freeBytes, 1_500_000_000_000);
  assert.equal(quota.totalBytes, 2_000_000_000_000);
});

test('uploadFilesToRclone uploads files, forwards proxy env, and deletes local staging files when enabled', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-rclone-test-'));
  const fakeBin = path.join(tmpDir, 'rclone');
  fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n');
  const stageDir = path.join(tmpDir, 'stage');
  const authorDir = path.join(stageDir, '摄影博主A');
  fs.mkdirSync(authorDir, { recursive: true });
  const videoFile = path.join(authorDir, 'clip.mp4');
  fs.writeFileSync(videoFile, 'fake-mp4-data');

  const calls: Array<{ args: string[]; proxy?: string }> = [];
  const mockRunner: RcloneRunner = async (_bin, args, opts) => {
    calls.push({ args, proxy: opts.env.HTTPS_PROXY });
    return { code: 0, stdout: '', stderr: '' };
  };

  try {
    const res = await uploadFilesToRclone(
      [
        {
          kind: 'video',
          filename: 'clip.mp4',
          absolutePath: videoFile,
          relativePath: path.join('摄影博主A', 'clip.mp4'),
          sizeBytes: 13,
        },
      ],
      {
        remoteBase: 'gdrive:DouyinBackup',
        deleteLocalAfterUpload: true,
        customBinaryPath: fakeBin,
        proxyUrl: 'http://127.0.0.1:7890',
        stagingRootToClean: stageDir,
        runner: mockRunner,
      },
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[0], 'copyto');
    assert.equal(calls[0].args[1], videoFile);
    assert.equal(calls[0].args[2], 'gdrive:DouyinBackup/摄影博主A/clip.mp4');
    assert.equal(calls[0].proxy, 'http://127.0.0.1:7890');
    assert.deepEqual(res.remotePaths, ['gdrive:DouyinBackup/摄影博主A/clip.mp4']);
    assert.equal(fs.existsSync(videoFile), false);
    assert.equal(fs.existsSync(stageDir), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('testRcloneDestination reports free quota on success', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-rclone-about-'));
  const fakeBin = path.join(tmpDir, 'rclone');
  fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n');
  try {
    const res = await testRcloneDestination('gdrive:DouyinBackup', {
      customBinaryPath: fakeBin,
      runner: async (_bin, args) => {
        if (args[0] === 'about') {
          return {
            code: 0,
            stdout: JSON.stringify({ total: 107374182400, used: 0, free: 107374182400 }),
            stderr: '',
          };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(res.ok, true);
    assert.match(res.message, /100\.0 GB/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BatchJobStore persists rclone settings and skips cloud-archived works in rclone mode even after local temp cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-rclone-store-'));
  try {
    const persistence = new PersistenceStore(tmpDir);
    persistence.saveSettings(
      {
        ...DEFAULT_BATCH_SETTINGS,
        storageTarget: 'rclone',
        rcloneRemote: 'gdrive:DouyinLikes',
        rcloneDeleteLocalAfterUpload: true,
        incremental: true,
        redownloadMissingFiles: true,
      },
      { theme: 'light', draftInput: '' },
    );
    persistence.saveState({
      jobs: [],
      archive: [
        {
          awemeId: '7999000000000000001',
          title: '已上传至 Google Drive 的作品',
          author: '博主C',
          authorId: 'SEC_C',
          type: 'video',
          mode: 'like',
          publishDate: '2026-11-29',
          downloadedAt: '2026-11-30T10:00:00.000Z',
          quality: 'highest',
          sizeBytes: 12_000_000,
          filename: '2026-11-29_已上传至 Google Drive 的作品_7999000000000000001',
          folderName: '2026-11-29_已上传至 Google Drive 的作品_7999000000000000001',
          sourceUrl: 'https://www.douyin.com/video/7999000000000000001',
          artifacts: ['MP4 视频 (highest)'],
          savedFiles: [],
          remotePaths: ['gdrive:DouyinLikes/博主C/2026-11-29_clip.mp4'],
          filePresent: false,
        },
      ],
      itemDiskFiles: {},
      archiveDiskFiles: {},
    });

    const store = new BatchJobStore({ dataDir: tmpDir });
    const loaded = store.getSettings();
    assert.equal(loaded.storageTarget, 'rclone');
    assert.equal(loaded.rcloneRemote, 'gdrive:DouyinLikes');
    assert.equal(loaded.rcloneDeleteLocalAfterUpload, true);

    const job = await store.createJob({
      works: [
        {
          awemeId: '7999000000000000001',
          sourceUrl: 'https://www.douyin.com/video/7999000000000000001',
          type: 'video',
          mode: 'like',
          title: '已上传至 Google Drive 的作品',
          author: '博主C',
          authorId: 'SEC_C',
          publishDate: '2026-11-29',
          publishTs: 1795900000,
          videoUrl: 'https://v26-web.douyinvod.com/play/demo.mp4',
          imageUrls: [],
          sizeBytes: 12_000_000,
        },
      ],
    });

    assert.equal(job.status, 'success');
    assert.equal(job.skipped, 1);
    assert.equal(job.items[0].status, 'skipped');
    assert.match(job.items[0].message, /已上传至云盘档案/);
    assert.deepEqual(job.items[0].remotePaths, ['gdrive:DouyinLikes/博主C/2026-11-29_clip.mp4']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
