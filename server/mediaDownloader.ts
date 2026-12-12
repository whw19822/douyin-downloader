import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZipArchive } from 'archiver';
import type { Response } from 'express';
import { sanitizeFilename } from '../src/lib/naming';
import type { ParsedAwemeMedia } from '../src/lib/douyinParser';
import type { BatchSettings, DownloadMode } from '../src/lib/types';
import { DEFAULT_XBOGUS_UA, generateXBogus } from './xbogus';

const DOWNLOAD_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MOBILE_PLAY_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const ALLOWED_MEDIA_HOST_SUFFIXES = [
  'douyin.com',
  'iesdouyin.com',
  'douyinvod.com',
  'douyinpic.com',
  'douyincdn.com',
  'douyinstatic.com',
  'byteimg.com',
  'bytedance.com',
  'bytetos.com',
  'bytevcloud.com',
  'bytecdn.cn',
  'bytefcdnrd.com',
  'bytednsdoc.com',
  'bytegecko.com',
  'bytegoofy.com',
  'bdxiguavod.com',
  'bdxiguaimg.com',
  'vlabvod.com',
  'snssdk.com',
  'amemv.com',
  'zjcdn.com',
  'pstatp.com',
  'toutiaovod.com',
  'ixigua.com',
  'volccdn.com',
];

export function isAllowedMediaHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_MEDIA_HOST_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    );
  } catch {
    return false;
  }
}

// Validate each hop before connecting and never forward login cookies to a CDN.
export async function fetchMedia(
  url: string,
  init: RequestInit,
  fetchImpl = globalThis.fetch,
): Promise<globalThis.Response> {
  const headers = new Headers(init.headers);
  for (let hop = 0; hop <= 5; hop++) {
    if (!isAllowedMediaHost(url)) throw new Error('媒体链接域名不受信任');
    const target = new URL(url);
    if (target.protocol !== 'https:' || !/(^|\.)douyin\.com$/i.test(target.hostname)) {
      headers.delete('cookie');
    }
    const response = await fetchImpl(url, { ...init, headers, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get('location');
    if (!location) throw new Error('媒体重定向缺少目标地址');
    url = new URL(location, url).href;
  }
  throw new Error('媒体重定向次数过多');
}

export interface DownloadedFileRecord {
  kind: 'video' | 'image' | 'cover' | 'music' | 'avatar' | 'json';
  filename: string;
  absolutePath: string;
  relativePath: string;
  sizeBytes: number;
}

export interface MediaDownloadResult {
  files: DownloadedFileRecord[];
  totalBytes: number;
  outputDir: string;
}

export class OversizedVideoError extends Error {
  readonly actualSizeBytes: number;
  readonly limitBytes: number;

  constructor(actualSizeBytes: number, limitBytes: number) {
    const actualMb = (actualSizeBytes / 1048576).toFixed(1);
    const limitMb = (limitBytes / 1048576).toFixed(0);
    super(`视频体积 ${actualMb} MB 超过阈值 ${limitMb} MB，已自动跳过`);
    this.name = 'OversizedVideoError';
    this.actualSizeBytes = actualSizeBytes;
    this.limitBytes = limitBytes;
  }
}

export class MediaHttpStatusError extends Error {
  readonly status: number;

  constructor(status: number, message?: string) {
    super(message || `CDN 下载失败 (HTTP ${status})`);
    this.name = 'MediaHttpStatusError';
    this.status = status;
  }
}

export function isDouyinMediaUrlExpired(
  rawUrl?: string,
  nowMs = Date.now(),
  bufferSec = 90,
): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    const rawExp =
      parsed.searchParams.get('x-expires') ||
      parsed.searchParams.get('expires') ||
      parsed.searchParams.get('expire');
    if (!rawExp) return false;
    const numeric = Number(rawExp);
    if (!Number.isFinite(numeric) || numeric <= 0) return false;
    const expMs = numeric < 1e12 ? numeric * 1000 : numeric;
    return expMs <= nowMs + bufferSec * 1000;
  } catch {
    return false;
  }
}

export function hasExpiredItemMediaUrls(
  item: {
    type: string;
    mediaUrl?: string;
    imageUrls?: string[];
  },
  nowMs = Date.now(),
  bufferSec = 90,
): boolean {
  if (item.type === 'gallery') {
    if (!Array.isArray(item.imageUrls) || item.imageUrls.length === 0) {
      return true;
    }
    return item.imageUrls.some((u) => isDouyinMediaUrlExpired(u, nowMs, bufferSec));
  }
  if (!item.mediaUrl) return true;
  return isDouyinMediaUrlExpired(item.mediaUrl, nowMs, bufferSec);
}

export function guessImageExt(url: string, contentType?: string | null): string {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('png')) return '.png';
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('gif')) return '.gif';
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';

  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    // use raw url
  }
  const matches = pathname.match(/\.(jpe?g|png|webp|gif)(?=[^a-z0-9]|$)/gi);
  if (matches && matches.length > 0) {
    const ext = matches[matches.length - 1].toLowerCase();
    return ext === '.jpeg' ? '.jpg' : ext;
  }
  return '.jpg';
}

export async function probeOriginalVideoUrl(
  videoUri: string,
  selectedSizeBytes: number,
  options: {
    cookieString?: string;
    isNeedSetCookie?: boolean;
    preferHigherResSource?: boolean;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<{ url: string; sizeBytes: number; userAgent?: string } | null> {
  if (!videoUri || !videoUri.trim()) return null;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') return null;

  const query = new URLSearchParams({
    video_id: videoUri.trim(),
    ratio: 'default',
    line: '0',
    is_play_url: '1',
    watermark: '0',
    source: 'PackSourceEnum_PUBLISH',
  });
  if (options.isNeedSetCookie) {
    query.set('ss_is_p_v_ss', '1');
  }
  const qs = query.toString();

  // 1. Signed desktop /aweme/v1/play/ (X-Bogus signed, matching douyin-downloader CLI)
  const signedDesktop = generateXBogus(
    `https://www.douyin.com/aweme/v1/play/?${qs}`,
    DEFAULT_XBOGUS_UA,
  );
  // 2. Mobile snssdk /aweme/v1/play/ (works even when web WAF blocks desktop play endpoint)
  // 3. iesdouyin /aweme/v1/play/ fallback
  const probeCandidates: Array<{ url: string; userAgent: string; referer: string }> = [
    {
      url: signedDesktop.signedUrl,
      userAgent: signedDesktop.userAgent,
      referer: 'https://www.douyin.com/',
    },
    {
      url: `https://aweme.snssdk.com/aweme/v1/play/?${qs}`,
      userAgent: MOBILE_PLAY_UA,
      referer: 'https://www.iesdouyin.com/',
    },
    {
      url: `https://www.iesdouyin.com/aweme/v1/play/?${qs}`,
      userAgent: MOBILE_PLAY_UA,
      referer: 'https://www.iesdouyin.com/',
    },
  ];

  for (const candidate of probeCandidates) {
    if (options.signal?.aborted) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7_500);
    const onParentAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        'User-Agent': candidate.userAgent,
        Referer: candidate.referer,
        Accept: '*/*',
        Range: 'bytes=0-0',
      };
      if (options.cookieString?.trim()) {
        headers.Cookie = options.cookieString.trim();
      }
      const res = await fetchMedia(candidate.url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      }, fetchFn);
      try {
        if (res.status !== 200 && res.status !== 206) continue;
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (!ct.startsWith('video/')) continue;

        const finalUrl = res.url || candidate.url;
        if (!isAllowedMediaHost(finalUrl)) continue;

        const contentRange = res.headers.get('content-range') || '';
        const rawTotal = contentRange.includes('/')
          ? contentRange.split('/').pop()
          : res.headers.get('content-length');
        const totalSize = Number(rawTotal || 0);
        if (!Number.isFinite(totalSize) || totalSize <= 0) continue;

        // When source metadata proves a higher resolution exists (e.g. 2160x3840 source while
        // web bit_rate capped at 1080x1920), allow promoting H.265 4K masters even if their
        // byte size is close to an H.264 1080p track; otherwise strictly require larger size.
        if (selectedSizeBytes > 0) {
          const threshold = options.preferHigherResSource
            ? Math.round(selectedSizeBytes * 0.65)
            : selectedSizeBytes;
          if (totalSize <= threshold) {
            continue;
          }
        }
        return { url: finalUrl, sizeBytes: totalSize, userAgent: candidate.userAgent };
      } finally {
        // Always cancel unread probe response streams so undici never buffers or leaks sockets
        await res.body?.cancel().catch(() => undefined);
      }
    } catch {
      // try next probe endpoint
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  return null;
}

export async function downloadBinaryFile(
  url: string,
  destPath: string,
  options: {
    cookieString?: string;
    userAgent?: string;
    accept?: string;
    adjustExtByContentType?: boolean;
    maxSizeBytes?: number;
    idleTimeoutMs?: number;
    onProgress?: (received: number, total: number) => void;
    signal?: AbortSignal;
  } = {},
): Promise<{ sizeBytes: number; contentType: string | null; finalPath: string }> {
  if (!isAllowedMediaHost(url)) {
    throw new Error(`媒体链接域名不在白名单内: ${url.slice(0, 80)}`);
  }

  const headers: Record<string, string> = {
    'User-Agent': options.userAgent || DOWNLOAD_USER_AGENT,
    Referer: 'https://www.douyin.com/',
    Accept: options.accept || '*/*',
  };
  if (options.cookieString?.trim()) {
    headers.Cookie = options.cookieString.trim();
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  options.signal?.throwIfAborted();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), options.idleTimeoutMs ?? 45_000);
  let response: globalThis.Response | undefined;
  try {
    response = await fetchMedia(url, { headers, signal: controller.signal });
    timer.refresh();
    return await saveResponse(response, destPath, url, {
      ...options,
      signal: controller.signal,
      onChunk: () => timer.refresh(),
    });
  } catch (err) {
    await response?.body?.cancel().catch(() => undefined);
    if (controller.signal.aborted && !options.signal?.aborted) {
      throw new Error('下载超时，长时间未收到媒体数据');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

async function saveResponse(
  response: globalThis.Response,
  destPath: string,
  url: string,
  options: NonNullable<Parameters<typeof downloadBinaryFile>[2]> & { onChunk: () => void },
) {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new MediaHttpStatusError(response.status);
  }

  if (!isAllowedMediaHost(response.url || url)) {
    await response.body.cancel().catch(() => undefined);
    throw new Error('媒体重定向目标域名不受信任');
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  const maxSizeBytes =
    options.maxSizeBytes && options.maxSizeBytes > 0 ? options.maxSizeBytes : 0;

  if (maxSizeBytes > 0 && contentLength > maxSizeBytes) {
    await response.body.cancel().catch(() => undefined);
    throw new OversizedVideoError(contentLength, maxSizeBytes);
  }

  const contentType = response.headers.get('content-type');
  if (contentType && /^(text\/|application\/(json|xml)|image\/svg)/i.test(contentType)) {
    throw new Error('收到非媒体响应，请检查链接或登录状态');
  }
  if (response.status === 206 && response.headers.get('content-range') !==
      `bytes 0-${contentLength - 1}/${contentLength}`) {
    throw new Error('CDN 仅返回部分媒体数据');
  }
  let finalPath = destPath;
  if (options.adjustExtByContentType && contentType) {
    const detectedExt = guessImageExt(url, contentType);
    const currentExt = path.extname(destPath).toLowerCase();
    if (detectedExt && detectedExt !== currentExt) {
      finalPath = `${destPath.slice(0, destPath.length - currentExt.length)}${detectedExt}`;
    }
  }
  await fsp.mkdir(path.dirname(finalPath), { recursive: true });

  const tmpPath = path.join(path.dirname(finalPath), `.${randomUUID()}.part`);
  let received = 0;
  let lastProgressAt = 0;

  try {
    const nodeReadable = Readable.fromWeb(
      response.body as unknown as import('node:stream/web').ReadableStream,
      { highWaterMark: 128 * 1024 },
    );

    // Use a Transform stream inside pipeline() rather than a raw 'data' listener
    // so Node preserves strict end-to-end backpressure and keeps RAM bounded per download.
    const progressTransform = new Transform({
      highWaterMark: 128 * 1024,
      transform(chunk: Buffer, _encoding, callback) {
        options.onChunk();
        received += chunk.length;
        if (maxSizeBytes > 0 && received > maxSizeBytes) {
          callback(new OversizedVideoError(Math.max(received, contentLength), maxSizeBytes));
          return;
        }
        const now = Date.now();
        if (options.onProgress && now - lastProgressAt >= 250) {
          lastProgressAt = now;
          options.onProgress(received, contentLength);
        }
        callback(null, chunk);
      },
    });

    const fileStream = fs.createWriteStream(tmpPath, {
      highWaterMark: 128 * 1024,
    });
    await pipeline(nodeReadable, progressTransform, fileStream, {
      signal: options.signal,
    });

    const stat = await fsp.stat(tmpPath);
    if (stat.size === 0) {
      throw new Error('下载文件为空 (0 字节)');
    }
    if (contentLength > 0 && !response.headers.get('content-encoding') && stat.size !== contentLength) {
      throw new Error(`媒体文件不完整，收到 ${stat.size} / ${contentLength} 字节`);
    }
    options.signal?.throwIfAborted();
    await fsp.rename(tmpPath, finalPath);
    return { sizeBytes: stat.size, contentType, finalPath };
  } catch (err) {
    await response.body.cancel().catch(() => undefined);
    await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export function resolveSafeDownloadRoot(downloadPath: string): string {
  const desktopMode = process.env.DOUYIN_DESKTOP === '1';
  const baseRoot = process.env.DOUYIN_DOWNLOAD_BASE_DIR
    ? path.resolve(process.env.DOUYIN_DOWNLOAD_BASE_DIR)
    : path.resolve(process.cwd(), 'Downloaded');
  const raw = (downloadPath || './Downloaded/').trim();

  if (
    !raw ||
    raw === './Downloaded/' ||
    raw === './Downloaded' ||
    raw === 'Downloaded' ||
    raw === 'Downloaded/'
  ) {
    return baseRoot;
  }

  // In macOS desktop app mode, allow saving directly to user-selected absolute folders
  if (desktopMode && path.isAbsolute(raw) && !raw.includes('..')) {
    return path.resolve(raw);
  }

  const cleaned = raw.replace(/^\.?\//, '').replace(/\.\./g, '').trim();
  if (!cleaned) {
    return baseRoot;
  }

  const anchor = process.env.DOUYIN_DOWNLOAD_BASE_DIR ? baseRoot : process.cwd();
  const candidate = path.resolve(anchor, cleaned);
  if (!candidate.startsWith(anchor)) {
    return baseRoot;
  }
  return candidate;
}

export function buildAuthorFolderName(
  author: string,
  authorId: string,
  mode: BatchSettings['authorDir'],
): string {
  const safeName = sanitizeFilename(author || '未知作者', 48);
  const safeUid = sanitizeFilename(authorId || 'unknown', 40);
  if (mode === 'sec_uid') return safeUid;
  if (mode === 'nickname_uid' && authorId) return `${safeName}_${safeUid.slice(-12)}`;
  return safeName;
}

export function resolveMediaOutputLocation(
  media: Pick<ParsedAwemeMedia, 'awemeId' | 'author' | 'authorId'>,
  baseFilename: string,
  folderName: string,
  settings: Pick<
    BatchSettings,
    'downloadPath' | 'authorDir' | 'folderStyle' | 'flattenLikesToSingleFolder'
  >,
  options?: string | { rootDirOverride?: string; mode?: DownloadMode },
): { rootDir: string; authorFolder: string; itemDir: string; safeStem: string } {
  const rootDirOverride =
    typeof options === 'string' ? options : options?.rootDirOverride;
  const mode = typeof options === 'object' ? options?.mode : undefined;

  const rootDir = rootDirOverride
    ? path.resolve(rootDirOverride)
    : resolveSafeDownloadRoot(settings.downloadPath);
  const authorFolder =
    mode === 'like' && settings.flattenLikesToSingleFolder
      ? '我的喜欢'
      : buildAuthorFolderName(media.author, media.authorId, settings.authorDir);
  const itemDir = settings.folderStyle
    ? path.join(rootDir, authorFolder, sanitizeFilename(folderName, 80))
    : path.join(rootDir, authorFolder);

  let safeStem = sanitizeFilename(baseFilename, 80);
  // When flattening all works directly into a shared folder, ensure awemeId stays
  // in the filename stem so works with identical long titles never overwrite each other.
  if (!settings.folderStyle && media.awemeId && !safeStem.includes(media.awemeId)) {
    const suffix = `_${sanitizeFilename(media.awemeId, 32)}`;
    const maxPrefixLen = Math.max(1, 80 - suffix.length);
    safeStem = `${safeStem.slice(0, maxPrefixLen).replace(/[. ]+$/g, '')}${suffix}`;
  }

  return { rootDir, authorFolder, itemDir, safeStem };
}

export async function downloadAwemeMediaToDisk(
  media: ParsedAwemeMedia,
  baseFilename: string,
  folderName: string,
  settings: BatchSettings,
  options: {
    onProgress?: (percent: number, message: string) => void;
    signal?: AbortSignal;
    rootDirOverride?: string;
    mode?: DownloadMode;
    maxVideoSizeBytes?: number;
    skipOriginalProbe?: boolean;
  } = {},
): Promise<MediaDownloadResult> {
  const { rootDir, itemDir, safeStem } = resolveMediaOutputLocation(
    media,
    baseFilename,
    folderName,
    settings,
    {
      rootDirOverride: options.rootDirOverride,
      mode: options.mode,
    },
  );

  await fsp.mkdir(itemDir, { recursive: true });
  const files: DownloadedFileRecord[] = [];
  let totalBytes = 0;

  const pushFile = (kind: DownloadedFileRecord['kind'], absPath: string, sizeBytes: number) => {
    files.push({
      kind,
      filename: path.basename(absPath),
      absolutePath: absPath,
      relativePath: path.relative(rootDir, absPath),
      sizeBytes,
    });
    totalBytes += sizeBytes;
  };

  if (media.mediaType === 'gallery' && settings.includeVideo) {
    if (!media.imageUrls.length) throw new Error('未获取到图集原图地址');
    const count = media.imageUrls.length;
    for (let i = 0; i < count; i += 1) {
      const imgUrl = media.imageUrls[i];
      const ext = guessImageExt(imgUrl);
      const imgName = `${safeStem}_img_${String(i + 1).padStart(2, '0')}${ext}`;
      const dest = path.join(itemDir, imgName);
      options.onProgress?.(
        Math.round((i / count) * 80),
        `正在下载图集第 ${i + 1}/${count} 张无水印原图...`,
      );
      const { sizeBytes, finalPath } = await downloadBinaryFile(imgUrl, dest, {
        cookieString: settings.cookieString,
        accept: 'image/jpeg,image/png,*/*;q=0.8',
        adjustExtByContentType: true,
        signal: options.signal,
      });
      pushFile('image', finalPath, sizeBytes);
    }
  } else if (settings.includeVideo && media.videoUrl) {
    const dest = path.join(itemDir, `${safeStem}.mp4`);
    let targetVideoUrl = media.videoUrl;
    let targetUserAgent: string | undefined;
    const trackPixels = (media.width || 0) * (media.height || 0);
    const sourcePixels = (media.sourceWidth || 0) * (media.sourceHeight || 0);
    const hasHigherResSource = sourcePixels > 0 && trackPixels > 0 && sourcePixels > trackPixels;
    const shouldProbeOriginal =
      !options.skipOriginalProbe &&
      Boolean(media.videoUri) &&
      (settings.videoQuality === 'original' || settings.videoQuality === 'highest');

    const maxVideoSizeBytes =
      options.maxVideoSizeBytes && options.maxVideoSizeBytes > 0
        ? options.maxVideoSizeBytes
        : 0;

    if (shouldProbeOriginal && media.videoUri) {
      options.onProgress?.(6, '正在探测更高清/原始画质视频流...');
      const probed = await probeOriginalVideoUrl(media.videoUri, media.sizeBytes, {
        cookieString: settings.cookieString,
        isNeedSetCookie: media.isNeedSetCookie,
        preferHigherResSource: hasHigherResSource,
        signal: options.signal,
      });
      if (probed?.url) {
        targetVideoUrl = probed.url;
        targetUserAgent = probed.userAgent;
        if (maxVideoSizeBytes > 0 && probed.sizeBytes > maxVideoSizeBytes) {
          throw new OversizedVideoError(probed.sizeBytes, maxVideoSizeBytes);
        }
      }
    }

    if (maxVideoSizeBytes > 0 && media.sizeBytes > maxVideoSizeBytes) {
      throw new OversizedVideoError(media.sizeBytes, maxVideoSizeBytes);
    }

    options.onProgress?.(10, '正在连接抖音 CDN 流式下载无水印视频...');
    let downloaded: { sizeBytes: number; finalPath: string };
    try {
      downloaded = await downloadBinaryFile(targetVideoUrl, dest, {
        cookieString: settings.cookieString,
        userAgent: targetUserAgent,
        maxSizeBytes: maxVideoSizeBytes || undefined,
        signal: options.signal,
        onProgress: (received, total) => {
          if (total > 0) {
            const pct = Math.min(88, Math.max(12, Math.round((received / total) * 85)));
            options.onProgress?.(
              pct,
              `正在下载视频 ${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`,
            );
          } else {
            options.onProgress?.(
              50,
              `正在下载视频 ${(received / 1048576).toFixed(1)} MB...`,
            );
          }
        },
      });
    } catch (err) {
      if (err instanceof OversizedVideoError) {
        throw err;
      }
      if (targetVideoUrl !== media.videoUrl && !options.signal?.aborted) {
        // Fallback to selected highest transcoded track if probed original stream fails
        downloaded = await downloadBinaryFile(media.videoUrl, dest, {
          cookieString: settings.cookieString,
          maxSizeBytes: maxVideoSizeBytes || undefined,
          signal: options.signal,
        });
      } else {
        throw err;
      }
    }
    pushFile('video', downloaded.finalPath, downloaded.sizeBytes);
  } else if (settings.includeVideo && media.mediaType === 'video' && !media.videoUrl) {
    throw new Error('未获取到该视频的直链地址（可能触发风控或作品不可见）');
  }

  if (settings.includeCover && media.coverUrl) {
    try {
      const ext = guessImageExt(media.coverUrl);
      const dest = path.join(itemDir, `${safeStem}_cover${ext}`);
      const { sizeBytes, finalPath } = await downloadBinaryFile(media.coverUrl, dest, {
        cookieString: settings.cookieString,
        accept: 'image/jpeg,image/png,*/*;q=0.8',
        adjustExtByContentType: true,
        signal: options.signal,
      });
      pushFile('cover', finalPath, sizeBytes);
    } catch {
      options.signal?.throwIfAborted();
    }
  }

  if (settings.includeMusic && media.musicUrl) {
    try {
      const dest = path.join(itemDir, `${safeStem}_music.mp3`);
      const { sizeBytes, finalPath } = await downloadBinaryFile(media.musicUrl, dest, {
        cookieString: settings.cookieString,
        signal: options.signal,
      });
      pushFile('music', finalPath, sizeBytes);
    } catch {
      options.signal?.throwIfAborted();
    }
  }

  if (settings.includeAvatar && media.avatarUrl) {
    try {
      const ext = guessImageExt(media.avatarUrl);
      const dest = path.join(itemDir, `${safeStem}_avatar${ext}`);
      const { sizeBytes, finalPath } = await downloadBinaryFile(media.avatarUrl, dest, {
        cookieString: settings.cookieString,
        accept: 'image/jpeg,image/png,*/*;q=0.8',
        adjustExtByContentType: true,
        signal: options.signal,
      });
      pushFile('avatar', finalPath, sizeBytes);
    } catch {
      options.signal?.throwIfAborted();
    }
  }

  options.signal?.throwIfAborted();
  if (settings.includeJson) {
    const dest = path.join(itemDir, `${safeStem}_meta.json`);
    const payload = JSON.stringify(
      {
        aweme_id: media.awemeId,
        title: media.title,
        author: media.author,
        author_id: media.authorId,
        publish_date: media.publishDate,
        media_type: media.mediaType,
        video_url: media.videoUrl,
        image_urls: media.imageUrls,
        cover_url: media.coverUrl,
        music_url: media.musicUrl,
        digg_count: media.diggCount,
        comment_count: media.commentCount,
      },
      null,
      2,
    );
    await fsp.writeFile(dest, payload, 'utf8');
    pushFile('json', dest, Buffer.byteLength(payload, 'utf8'));
  }

  if (!files.length) throw new Error('未保存任何文件，请检查下载内容选项');
  options.onProgress?.(100, `已落盘 ${files.length} 个文件`);
  return {
    files,
    totalBytes,
    outputDir: itemDir,
  };
}

export async function streamFilesAsZip(
  res: Response,
  zipFilename: string,
  files: Array<{ absolutePath: string; archiveName: string }>,
): Promise<void> {
  const existing: Array<{ absolutePath: string; archiveName: string }> = [];
  for (const f of files) {
    try {
      const stat = await fsp.stat(f.absolutePath);
      if (stat.isFile() && stat.size > 0) {
        existing.push(f);
      }
    } catch {
      // skip missing files
    }
  }

  if (existing.length === 0) {
    res.status(404).json({ error: '暂无可打包下载的本地文件，请先完成下载任务' });
    return;
  }

  const encodedName = encodeURIComponent(zipFilename);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="douyin-batch.zip"; filename*=UTF-8''${encodedName}`,
  );

  const archive = new ZipArchive({ zlib: { level: 1 } });
  archive.on('error', () => {
    if (!res.headersSent) {
      res.status(500).json({ error: 'ZIP 打包失败' });
    } else {
      res.end();
    }
  });
  archive.pipe(res);

  for (const f of existing) {
    archive.file(f.absolutePath, { name: f.archiveName });
  }
  await archive.finalize();
}
