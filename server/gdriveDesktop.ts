import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DownloadedFileRecord } from './mediaDownloader';

export interface GoogleDriveMountInfo {
  account: string;
  mountPath: string;
  rootPath: string;
  driveFolderName: string;
}

export interface DiskSpaceInfo {
  path: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
}

export interface GoogleDriveDesktopStatus {
  appInstalled: boolean;
  cloudStorageDir: string;
  mounts: GoogleDriveMountInfo[];
  localDisk?: DiskSpaceInfo;
  message?: string;
}

export interface GoogleDriveDesktopTestResult {
  ok: boolean;
  message: string;
  targetDir?: string;
  localDisk?: DiskSpaceInfo;
}

const PREFERRED_MY_DRIVE_NAMES = [
  '我的云端硬盘',
  'My Drive',
  '我的雲端硬碟',
  'マイドライブ',
  '내 드라이브',
  'Mon Drive',
  'Meine Ablage',
  'Mi unidad',
];

const IGNORED_CLOUD_ENTRIES = new Set([
  '.shortcut-targets-by-id',
  '.Trash',
  '.TemporaryItems',
  '.DS_Store',
]);

export function getDefaultCloudStorageDir(homeDir = os.homedir()): string {
  return path.join(homeDir, 'Library', 'CloudStorage');
}

export function normalizeGdriveSubfolder(rawSubfolder?: string): {
  valid: boolean;
  normalized: string;
  error?: string;
} {
  const cleaned = (rawSubfolder || '').trim().replace(/\\/g, '/');
  if (!cleaned) {
    return { valid: true, normalized: '' };
  }
  const segments = cleaned
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.some((s) => s === '.' || s === '..')) {
    return { valid: false, normalized: '', error: '云盘子目录不允许包含 . 或 ..' };
  }
  if (segments.some((s) => /[<>:"|?*\0]/.test(s))) {
    return { valid: false, normalized: '', error: '云盘子目录包含非法文件名字符' };
  }
  return { valid: true, normalized: segments.join('/') };
}

export function resolveGdriveTargetDir(
  mountPath: string,
  subfolder?: string,
): {
  valid: boolean;
  mountPath?: string;
  subfolder?: string;
  targetDir?: string;
  error?: string;
} {
  const trimmedMount = (mountPath || '').trim();
  if (!trimmedMount) {
    return {
      valid: false,
      error: '请先选择或填写 Google Drive 本地挂载目录（例如 .../我的云端硬盘）',
    };
  }
  if (!path.isAbsolute(trimmedMount)) {
    return { valid: false, error: 'Google Drive 挂载目录必须是完整的绝对路径' };
  }
  if (trimmedMount.split(/[\\/]/).some((seg) => seg === '..')) {
    return { valid: false, error: 'Google Drive 挂载目录不允许包含 .. 路径跳转' };
  }

  const subCheck = normalizeGdriveSubfolder(subfolder);
  if (!subCheck.valid) {
    return { valid: false, error: subCheck.error };
  }

  const resolvedMount = path.resolve(trimmedMount);
  const targetDir = subCheck.normalized
    ? path.join(resolvedMount, ...subCheck.normalized.split('/'))
    : resolvedMount;

  return {
    valid: true,
    mountPath: resolvedMount,
    subfolder: subCheck.normalized,
    targetDir,
  };
}

export function getDiskSpaceInfoSync(targetPath = os.homedir()): DiskSpaceInfo | undefined {
  let probePath = path.resolve(targetPath || os.homedir());
  while (!fs.existsSync(probePath)) {
    const parent = path.dirname(probePath);
    if (parent === probePath) {
      probePath = os.homedir();
      break;
    }
    probePath = parent;
  }

  try {
    if (typeof fs.statfsSync !== 'function') return undefined;
    const stats = fs.statfsSync(probePath);
    const blockSize = Number(stats.bsize || 0);
    const totalBlocks = Number(stats.blocks || 0);
    const availBlocks = Number(stats.bavail ?? stats.bfree ?? 0);
    if (blockSize <= 0 || totalBlocks <= 0) return undefined;
    const totalBytes = blockSize * totalBlocks;
    const freeBytes = Math.max(0, blockSize * availBlocks);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    return {
      path: probePath,
      totalBytes,
      freeBytes,
      usedBytes,
    };
  } catch {
    return undefined;
  }
}

export function formatGb(bytes: number): string {
  return (bytes / 1073741824).toFixed(1);
}

function findMyDriveSubdir(accountRootDir: string): {
  mountPath: string;
  driveFolderName: string;
} {
  for (const preferred of PREFERRED_MY_DRIVE_NAMES) {
    const candidate = path.join(accountRootDir, preferred);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return { mountPath: candidate, driveFolderName: preferred };
      }
    } catch {
      // ignore inaccessible entry
    }
  }

  try {
    const entries = fs.readdirSync(accountRootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || IGNORED_CLOUD_ENTRIES.has(entry.name)) continue;
      if (entry.isDirectory()) {
        return {
          mountPath: path.join(accountRootDir, entry.name),
          driveFolderName: entry.name,
        };
      }
    }
  } catch {
    // ignore read error
  }

  return {
    mountPath: accountRootDir,
    driveFolderName: path.basename(accountRootDir),
  };
}

export function detectGoogleDriveDesktopStatus(options: {
  homeDir?: string;
  cloudStorageDir?: string;
  legacyVolumesDir?: string;
  applicationsDir?: string;
  diskProbePath?: string;
} = {}): GoogleDriveDesktopStatus {
  const homeDir = options.homeDir ?? os.homedir();
  const cloudStorageDir =
    options.cloudStorageDir ?? getDefaultCloudStorageDir(homeDir);
  const legacyVolumesDir = options.legacyVolumesDir ?? '/Volumes';
  const applicationsDir = options.applicationsDir ?? '/Applications';
  const localDisk = getDiskSpaceInfoSync(options.diskProbePath ?? homeDir);

  const appInstalled =
    fs.existsSync(path.join(applicationsDir, 'Google Drive.app')) ||
    fs.existsSync(path.join(homeDir, 'Applications', 'Google Drive.app'));

  const mounts: GoogleDriveMountInfo[] = [];
  const seenMountPaths = new Set<string>();

  // 1. Modern macOS File Provider mounts: ~/Library/CloudStorage/GoogleDrive-<account>
  try {
    if (fs.existsSync(cloudStorageDir) && fs.statSync(cloudStorageDir).isDirectory()) {
      const entries = fs.readdirSync(cloudStorageDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (!entry.name.toLowerCase().startsWith('googledrive')) continue;
        const accountRoot = path.join(cloudStorageDir, entry.name);
        const account =
          entry.name.replace(/^GoogleDrive[-_]?/i, '').trim() || entry.name;
        const { mountPath, driveFolderName } = findMyDriveSubdir(accountRoot);
        if (!seenMountPaths.has(mountPath)) {
          seenMountPaths.add(mountPath);
          mounts.push({
            account,
            mountPath,
            rootPath: accountRoot,
            driveFolderName,
          });
        }
      }
    }
  } catch {
    // ignore CloudStorage scan failures (e.g. TCC not granted yet)
  }

  // 2. Legacy macOS FUSE volume mount: /Volumes/GoogleDrive/My Drive
  const legacyRoot = path.join(legacyVolumesDir, 'GoogleDrive');
  try {
    if (fs.existsSync(legacyRoot) && fs.statSync(legacyRoot).isDirectory()) {
      const { mountPath, driveFolderName } = findMyDriveSubdir(legacyRoot);
      if (!seenMountPaths.has(mountPath)) {
        seenMountPaths.add(mountPath);
        mounts.push({
          account: 'GoogleDrive',
          mountPath,
          rootPath: legacyRoot,
          driveFolderName,
        });
      }
    }
  } catch {
    // ignore
  }

  let message: string;
  if (mounts.length > 0) {
    message = `已检测到 ${mounts.length} 个 Google Drive 桌面版挂载目录`;
  } else if (appInstalled) {
    message =
      '已检测到 Google Drive 客户端，但未找到挂载目录（请先打开 Google Drive 登录并开启「流式传输文件」，或点击下方手动选择目录）';
  } else {
    message =
      '未检测到 Google Drive 桌面版（请安装官方 Google Drive for Desktop 并开启默认的「流式传输文件」模式）';
  }

  return {
    appInstalled,
    cloudStorageDir,
    mounts,
    localDisk,
    message,
  };
}

export async function testGdriveDesktopDestination(
  mountPath: string,
  subfolder?: string,
  options: { diskProbePath?: string } = {},
): Promise<GoogleDriveDesktopTestResult> {
  const resolved = resolveGdriveTargetDir(mountPath, subfolder);
  if (!resolved.valid || !resolved.mountPath || !resolved.targetDir) {
    return { ok: false, message: resolved.error || 'Google Drive 目录配置无效' };
  }

  const localDisk = getDiskSpaceInfoSync(options.diskProbePath ?? os.homedir());

  if (!fs.existsSync(resolved.mountPath)) {
    return {
      ok: false,
      message: `挂载目录不存在：${resolved.mountPath}。请确认 Google Drive 桌面版正在运行并已登录。`,
      targetDir: resolved.targetDir,
      localDisk,
    };
  }

  try {
    const stat = await fsp.stat(resolved.mountPath);
    if (!stat.isDirectory()) {
      return {
        ok: false,
        message: `所选路径不是文件夹：${resolved.mountPath}`,
        targetDir: resolved.targetDir,
        localDisk,
      };
    }

    await fsp.mkdir(resolved.targetDir, { recursive: true });

    const probeFile = path.join(
      resolved.targetDir,
      `.douyin-write-check-${crypto.randomBytes(4).toString('hex')}.tmp`,
    );
    await fsp.writeFile(probeFile, 'ok', 'utf8');
    await fsp.rm(probeFile, { force: true });

    const diskHint = localDisk
      ? ` · 本机剩余 ${formatGb(localDisk.freeBytes)} GB / ${formatGb(localDisk.totalBytes)} GB`
      : '';

    return {
      ok: true,
      message: `目录可读写，已就绪：${resolved.targetDir}${diskHint}`,
      targetDir: resolved.targetDir,
      localDisk,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: `无法写入目标目录（请在 macOS 隐私与安全性中允许访问文件夹）：${detail}`,
      targetDir: resolved.targetDir,
      localDisk,
    };
  }
}

export async function waitForSufficientDiskSpace(options: {
  minFreeDiskGb: number;
  probePath?: string;
  signal?: AbortSignal;
  pollIntervalMs?: number;
  getDiskSpace?: (probePath: string) => DiskSpaceInfo | undefined;
  onWaiting?: (freeBytes: number, requiredBytes: number) => void;
}): Promise<void> {
  const minGb = Number(options.minFreeDiskGb);
  if (!Number.isFinite(minGb) || minGb <= 0) return;

  const requiredBytes = minGb * 1073741824;
  const probePath = options.probePath || os.homedir();
  const pollMs = Math.max(20, options.pollIntervalMs ?? 8_000);
  const readDisk = options.getDiskSpace ?? getDiskSpaceInfoSync;

  while (true) {
    if (options.signal?.aborted) {
      throw new Error('任务已取消');
    }

    const disk = readDisk(probePath);
    if (!disk || disk.freeBytes >= requiredBytes) {
      return;
    }

    options.onWaiting?.(disk.freeBytes, requiredBytes);

    await new Promise<void>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new Error('任务已取消'));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('任务已取消'));
      };
      const timer = setTimeout(() => {
        options.signal?.removeEventListener('abort', onAbort);
        resolve();
      }, pollMs);
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

async function moveFileAcrossFilesystems(
  srcPath: string,
  destPath: string,
): Promise<void> {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  try {
    await fsp.rename(srcPath, destPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EACCES') {
      throw err;
    }
    await fsp.copyFile(srcPath, destPath);
    await fsp.rm(srcPath, { force: true }).catch(() => undefined);
  }
}

export async function transferStagedFilesToGdriveDesktop(
  files: DownloadedFileRecord[],
  options: {
    mountPath: string;
    subfolder?: string;
    stagingRootToClean?: string;
    signal?: AbortSignal;
    onProgress?: (percent: number, message: string) => void;
  },
): Promise<{
  transferredFiles: DownloadedFileRecord[];
  remotePaths: string[];
  targetDir: string;
}> {
  const resolved = resolveGdriveTargetDir(options.mountPath, options.subfolder);
  if (!resolved.valid || !resolved.mountPath || !resolved.targetDir) {
    throw new Error(resolved.error || 'Google Drive 桌面版挂载目录配置无效');
  }

  if (!fs.existsSync(resolved.mountPath)) {
    throw new Error(
      `未找到 Google Drive 挂载目录 ${resolved.mountPath}，请确认 Google Drive 桌面版已启动`,
    );
  }

  const transferredFiles: DownloadedFileRecord[] = [];
  const remotePaths: string[] = [];

  for (let idx = 0; idx < files.length; idx += 1) {
    if (options.signal?.aborted) {
      throw new Error('写入 Google Drive 已取消');
    }

    const file = files[idx];
    const relSegments = (file.relativePath || file.filename)
      .replace(/\\/g, '/')
      .split('/')
      .map((s) => s.trim())
      .filter((s) => s && s !== '.' && s !== '..');
    const safeRelPath = relSegments.join('/') || file.filename;
    const destAbsolutePath = path.join(resolved.targetDir, ...relSegments);

    const pct = 91 + Math.round((idx / Math.max(1, files.length)) * 8);
    options.onProgress?.(
      Math.min(99, pct),
      `正在写入 Google Drive (${idx + 1}/${files.length}): ${file.filename}`,
    );

    await moveFileAcrossFilesystems(file.absolutePath, destAbsolutePath);

    transferredFiles.push({
      ...file,
      absolutePath: destAbsolutePath,
      relativePath: safeRelPath,
    });

    const logicalRemote = resolved.subfolder
      ? `gdrive://${resolved.subfolder}/${safeRelPath}`
      : `gdrive://${safeRelPath}`;
    remotePaths.push(logicalRemote);
  }

  if (options.stagingRootToClean) {
    await fsp
      .rm(options.stagingRootToClean, { recursive: true, force: true })
      .catch(() => undefined);
  }

  options.onProgress?.(
    100,
    `已写入 ${transferredFiles.length} 个文件至 Google Drive（后台自动流式上传）`,
  );

  return {
    transferredFiles,
    remotePaths,
    targetDir: resolved.targetDir,
  };
}
