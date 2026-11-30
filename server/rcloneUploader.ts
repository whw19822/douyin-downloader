import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DownloadedFileRecord } from './mediaDownloader';

export interface RcloneRemoteInfo {
  name: string;
  type: string;
}

export interface RcloneStatus {
  installed: boolean;
  binaryPath?: string;
  version?: string;
  remotes: RcloneRemoteInfo[];
  error?: string;
}

export interface RcloneTestResult {
  ok: boolean;
  message: string;
  binaryPath?: string;
  normalizedRemote?: string;
  totalBytes?: number;
  usedBytes?: number;
  freeBytes?: number;
}

export interface RcloneCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RcloneRunner = (
  binary: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
  },
) => Promise<RcloneCommandResult>;

const REMOTE_SPEC_RE = /^[A-Za-z0-9._-]+:(?:[^\0\r\n]*)$/;

export function normalizeRcloneDestination(rawRemote: string): {
  valid: boolean;
  remoteName?: string;
  subPath?: string;
  normalized?: string;
  error?: string;
} {
  const trimmed = (rawRemote || '').trim();
  if (!trimmed) {
    return { valid: false, error: '请填写 rclone 云盘目标路径，例如 gdrive:DouyinBackup' };
  }
  if (trimmed.startsWith('-')) {
    return { valid: false, error: '云盘路径不能以 - 开头' };
  }
  if (!REMOTE_SPEC_RE.test(trimmed)) {
    return {
      valid: false,
      error: '格式不正确，需形如 remote:目录名（例如 gdrive:DouyinBackup）',
    };
  }
  const colonIdx = trimmed.indexOf(':');
  const remoteName = trimmed.slice(0, colonIdx);
  const rawSubPath = trimmed.slice(colonIdx + 1).replace(/\\/g, '/');
  const segments = rawSubPath
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.some((s) => s === '.' || s === '..')) {
    return { valid: false, error: '云盘路径不允许包含 . 或 .. 相对跳转' };
  }

  const subPath = segments.join('/');
  const normalized = subPath ? `${remoteName}:${subPath}` : `${remoteName}:`;
  return { valid: true, remoteName, subPath, normalized };
}

export function buildRcloneRemoteFilePath(
  remoteBase: string,
  relativePath: string,
): string {
  const parsed = normalizeRcloneDestination(remoteBase);
  if (!parsed.valid || !parsed.remoteName) {
    throw new Error(parsed.error || '无效的 rclone 目标路径');
  }
  const relSegments = (relativePath || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..');
  const joinedSub = [parsed.subPath, ...relSegments].filter(Boolean).join('/');
  return `${parsed.remoteName}:${joinedSub}`;
}

export function findRcloneBinary(customPath?: string): string | null {
  const home = os.homedir();
  const candidates = [
    customPath?.trim(),
    process.env.RCLONE_PATH?.trim(),
    '/opt/homebrew/bin/rclone',
    '/usr/local/bin/rclone',
    path.join(home, '.local', 'bin', 'rclone'),
    path.join(home, 'bin', 'rclone'),
    '/usr/bin/rclone',
    'C:\\Program Files\\rclone\\rclone.exe',
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible candidates
    }
  }

  // Also scan PATH entries explicitly so we return an absolute path when available
  const pathEnv = process.env.PATH || '';
  const exeName = process.platform === 'win32' ? 'rclone.exe' : 'rclone';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, exeName);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        return full;
      }
    } catch {
      // ignore
    }
  }

  return null;
}

export function buildRcloneEnv(proxyUrl?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const proxy = (proxyUrl || '').trim();
  if (proxy) {
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.http_proxy = proxy;
    env.https_proxy = proxy;
  }
  return env;
}

export const defaultRcloneRunner: RcloneRunner = (binary, args, options) =>
  new Promise<RcloneCommandResult>((resolve, reject) => {
    const proc = spawn(binary, args, {
      env: options.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (err: Error | null, res?: RcloneCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(res!);
    };

    const onAbort = () => {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish(new Error('rclone 上传已取消'));
    };

    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(new Error(`rclone 执行超时 (${Math.round(options.timeoutMs / 1000)}s)`));
    }, options.timeoutMs);

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 128_000) stdout += chunk.toString('utf8');
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 128_000) stderr += chunk.toString('utf8');
    });

    proc.on('error', (err) => {
      finish(new Error(`无法启动 rclone: ${err.message}`));
    });

    proc.on('close', (code) => {
      finish(null, { code: code ?? 1, stdout, stderr });
    });
  });

export function parseRcloneListRemotes(stdout: string): RcloneRemoteInfo[] {
  const remotes: RcloneRemoteInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([A-Za-z0-9._-]+):\s*(.*)$/);
    if (match) {
      remotes.push({
        name: match[1],
        type: match[2]?.trim() || 'unknown',
      });
    }
  }
  return remotes;
}

export function parseRcloneAboutJson(stdout: string): {
  totalBytes?: number;
  usedBytes?: number;
  freeBytes?: number;
} {
  try {
    const obj = JSON.parse(stdout) as {
      total?: number;
      used?: number;
      free?: number;
    };
    return {
      totalBytes: typeof obj.total === 'number' && obj.total > 0 ? obj.total : undefined,
      usedBytes: typeof obj.used === 'number' && obj.used >= 0 ? obj.used : undefined,
      freeBytes: typeof obj.free === 'number' && obj.free >= 0 ? obj.free : undefined,
    };
  } catch {
    return {};
  }
}

export async function inspectRcloneStatus(
  customBinaryPath?: string,
  runner: RcloneRunner = defaultRcloneRunner,
): Promise<RcloneStatus> {
  const binaryPath = findRcloneBinary(customBinaryPath);
  if (!binaryPath) {
    return {
      installed: false,
      remotes: [],
      error: '未检测到 rclone（可在终端执行 brew install rclone 安装）',
    };
  }

  const env = buildRcloneEnv();
  try {
    const [verRes, listRes] = await Promise.all([
      runner(binaryPath, ['version'], { env, timeoutMs: 5_000 }),
      runner(binaryPath, ['listremotes', '--long'], { env, timeoutMs: 5_000 }),
    ]);
    const firstVerLine =
      verRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) || '';
    const remotes = listRes.code === 0 ? parseRcloneListRemotes(listRes.stdout) : [];
    return {
      installed: true,
      binaryPath,
      version: firstVerLine,
      remotes,
    };
  } catch (err) {
    return {
      installed: false,
      binaryPath,
      remotes: [],
      error: err instanceof Error ? err.message : '检测 rclone 状态失败',
    };
  }
}

export async function testRcloneDestination(
  rawRemote: string,
  options: {
    customBinaryPath?: string;
    proxyUrl?: string;
    runner?: RcloneRunner;
  } = {},
): Promise<RcloneTestResult> {
  const parsed = normalizeRcloneDestination(rawRemote);
  if (!parsed.valid || !parsed.remoteName || !parsed.normalized) {
    return { ok: false, message: parsed.error || '无效的 rclone 目标路径' };
  }

  const binaryPath = findRcloneBinary(options.customBinaryPath);
  if (!binaryPath) {
    return {
      ok: false,
      message: '未检测到 rclone，请先在终端执行 brew install rclone 并运行 rclone config 授权 Google Drive',
    };
  }

  const runner = options.runner ?? defaultRcloneRunner;
  const env = buildRcloneEnv(options.proxyUrl);

  try {
    // Ensure remote exists in rclone config and check connectivity/quota via `rclone about`
    const aboutRes = await runner(
      binaryPath,
      ['about', `${parsed.remoteName}:`, '--json', '--contimeout', '10s', '--timeout', '20s'],
      { env, timeoutMs: 25_000 },
    );

    if (aboutRes.code === 0) {
      const quota = parseRcloneAboutJson(aboutRes.stdout);
      // Also ensure target subfolder can be created / accessed (best effort)
      if (parsed.subPath) {
        await runner(
          binaryPath,
          ['mkdir', parsed.normalized, '--contimeout', '10s', '--timeout', '20s'],
          { env, timeoutMs: 25_000 },
        ).catch(() => undefined);
      }
      const freeLabel =
        quota.freeBytes !== undefined
          ? `，云盘剩余空间 ${(quota.freeBytes / 1073741824).toFixed(1)} GB`
          : '';
      return {
        ok: true,
        message: `已成功连通 ${parsed.normalized}${freeLabel}`,
        binaryPath,
        normalizedRemote: parsed.normalized,
        ...quota,
      };
    }

    // Fallback check for remotes that don't support `rclone about`
    const lsRes = await runner(
      binaryPath,
      ['lsd', `${parsed.remoteName}:`, '--max-depth', '1', '--contimeout', '10s', '--timeout', '20s'],
      { env, timeoutMs: 25_000 },
    );
    if (lsRes.code === 0) {
      return {
        ok: true,
        message: `已成功连通 ${parsed.normalized}`,
        binaryPath,
        normalizedRemote: parsed.normalized,
      };
    }

    const detail = (aboutRes.stderr || lsRes.stderr || '').trim().split(/\r?\n/).slice(-2).join(' | ');
    return {
      ok: false,
      message: detail
        ? `无法连接 ${parsed.normalized}：${detail}`
        : `无法连接 ${parsed.normalized}，请检查 rclone 授权与代理配置`,
      binaryPath,
      normalizedRemote: parsed.normalized,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '测试 rclone 连通性失败',
      binaryPath,
      normalizedRemote: parsed.normalized,
    };
  }
}

export async function uploadFilesToRclone(
  files: DownloadedFileRecord[],
  options: {
    remoteBase: string;
    deleteLocalAfterUpload: boolean;
    customBinaryPath?: string;
    proxyUrl?: string;
    stagingRootToClean?: string;
    signal?: AbortSignal;
    onProgress?: (percent: number, message: string) => void;
    runner?: RcloneRunner;
  },
): Promise<{ remotePaths: string[] }> {
  const parsed = normalizeRcloneDestination(options.remoteBase);
  if (!parsed.valid || !parsed.normalized) {
    throw new Error(parsed.error || '请先配置有效的 rclone 云盘路径');
  }

  const binaryPath = findRcloneBinary(options.customBinaryPath);
  if (!binaryPath) {
    throw new Error('未找到 rclone 可执行文件，请先安装 rclone 并在设置中确认路径');
  }

  const runner = options.runner ?? defaultRcloneRunner;
  const env = buildRcloneEnv(options.proxyUrl);
  const remotePaths: string[] = [];

  for (let idx = 0; idx < files.length; idx += 1) {
    if (options.signal?.aborted) {
      throw new Error('云盘上传已取消');
    }
    const file = files[idx];
    const remoteFilePath = buildRcloneRemoteFilePath(parsed.normalized, file.relativePath);
    const basePct = 90 + Math.round((idx / Math.max(1, files.length)) * 9);
    options.onProgress?.(
      Math.min(99, basePct),
      `正在上传至云盘 (${idx + 1}/${files.length}): ${file.filename}`,
    );

    const args = [
      'copyto',
      file.absolutePath,
      remoteFilePath,
      '--retries',
      '3',
      '--low-level-retries',
      '5',
      '--contimeout',
      '15s',
      '--timeout',
      '180s',
    ];

    const res = await runner(binaryPath, args, {
      env,
      timeoutMs: 10 * 60_000,
      signal: options.signal,
    });

    if (res.code !== 0) {
      const errTail = (res.stderr || res.stdout || '')
        .trim()
        .split(/\r?\n/)
        .slice(-2)
        .join(' | ');
      throw new Error(
        errTail ? `rclone 上传失败: ${errTail}` : `rclone 上传失败 (exit=${res.code})`,
      );
    }

    remotePaths.push(remoteFilePath);

    if (options.deleteLocalAfterUpload) {
      await fsp.rm(file.absolutePath, { force: true }).catch(() => undefined);
    }
  }

  if (options.deleteLocalAfterUpload && options.stagingRootToClean) {
    await fsp.rm(options.stagingRootToClean, { recursive: true, force: true }).catch(() => undefined);
  }

  options.onProgress?.(
    100,
    options.deleteLocalAfterUpload
      ? `已上传 ${remotePaths.length} 个文件至 ${parsed.normalized}（已清理本地缓存）`
      : `已上传 ${remotePaths.length} 个文件至 ${parsed.normalized}（并保留本地副本）`,
  );

  return { remotePaths };
}
