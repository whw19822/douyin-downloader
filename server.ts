import express from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { parseBatchInput } from './src/lib/urlParser';
import { validateNamingTemplate } from './src/lib/naming';
import { generateConfigYaml } from './src/lib/batchRules';
import { fetchDouyinHotBoard, inspectAndResolveLinks } from './server/douyinService';
import {
  setCustomCdpSessionFactory,
  type CdpSessionFactory,
} from './server/douyinScraper';
import { jobStore, serializeJobForClient } from './server/jobStore';
import { fetchMedia, isAllowedMediaHost, streamFilesAsZip } from './server/mediaDownloader';
import {
  detectGoogleDriveDesktopStatus,
  testGdriveDesktopDestination,
} from './server/gdriveDesktop';
import type {
  BatchSettings,
  DiscoveredWork,
  UiPreferences,
} from './src/lib/types';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface ServerStartOptions {
  port?: number;
  host?: string;
  distDir?: string;
  dataDir?: string;
  isProd?: boolean;
  createCdpSession?: CdpSessionFactory;
}

export interface StartedServerHandle {
  app: express.Express;
  server: Server;
  port: number;
  host: string;
  dataDir: string;
  close: () => Promise<void>;
}

export async function createAndStartServer(
  options: ServerStartOptions = {},
): Promise<StartedServerHandle> {
  const port = options.port ?? Number(process.env.PORT || 3000);
  const host = options.host ?? (process.env.HOST || '127.0.0.1');
  const bundled = path.extname(__filename) === '.mjs';
  const isProd = options.isProd ?? (bundled || process.env.NODE_ENV === 'production');
  const distDir = options.distDir ?? path.resolve(__dirname, bundled ? '../dist' : 'dist');
  const dataDir = jobStore.configurePersistence(options.dataDir);

  if (options.createCdpSession) {
    setCustomCdpSessionFactory(options.createCdpSession);
  }

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const origin = req.get('origin');
    const local = ['127.0.0.1', 'localhost', '::1'].includes(host);
    if ((local && !['127.0.0.1', 'localhost', '[::1]'].includes(req.hostname)) ||
        (origin && origin !== `http://${req.get('host')}` && origin !== `https://${req.get('host')}`) ||
        req.get('sec-fetch-site') === 'cross-site') {
      res.status(403).json({ error: '仅允许从工作台所在地址访问' });
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '100mb' }));
  app.use('/api', (req, res, next) => {
    const settings = req.path === '/settings' ? req.body : req.body?.settings;
    if (settings?.startDate && settings?.endDate && settings.startDate > settings.endDate) {
      res.status(400).json({ error: '起始日期不能晚于截止日期' });
      return;
    }
    if (req.path === '/jobs' && req.body?.discoveryId && Array.isArray(req.body.selectedAwemeIds)
        && !req.body.selectedAwemeIds.some((id: unknown) => typeof id === 'string' && id.trim())) {
      res.status(400).json({ error: '请至少选择一个作品' });
      return;
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      edition: 'open-batch-real-downloader',
      timestamp: new Date().toISOString(),
    });
  });

  app.post('/api/inspect', async (req, res) => {
    try {
      const rawText = typeof req.body?.rawText === 'string' ? req.body.rawText : '';
      const resolveShort = Boolean(req.body?.resolveShort ?? true);
      const { links, duplicatesRemoved } = parseBatchInput(rawText);
      const currentSettings = jobStore.getSettings();
      const resolvedLinks = resolveShort
        ? await inspectAndResolveLinks(links, currentSettings.cookieString)
        : links;

      res.json({
        links: resolvedLinks,
        duplicatesRemoved,
        supportedCount: resolvedLinks.filter((l) => l.supported).length,
        unsupportedCount: resolvedLinks.filter((l) => !l.supported).length,
      });
    } catch {
      res.status(500).json({ error: '链接解析失败，请检查输入格式' });
    }
  });

  app.post('/api/discover/start', (req, res) => {
    try {
      const rawText = typeof req.body?.rawText === 'string' ? req.body.rawText : '';
      if (!rawText.trim()) {
        res.status(400).json({ error: '请先输入至少一条抖音链接' });
        return;
      }
      const settings = (req.body?.settings || {}) as Partial<BatchSettings>;
      if (settings.filenameTemplate !== undefined) {
        const check = validateNamingTemplate(settings.filenameTemplate);
        if (!check.valid) delete settings.filenameTemplate;
      }
      if (settings.folderTemplate !== undefined) {
        const check = validateNamingTemplate(settings.folderTemplate);
        if (!check.valid) delete settings.folderTemplate;
      }
      const session = jobStore.startDiscoverySession(rawText, settings);
      res.status(202).json(session);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : '启动作品列表解析失败',
      });
    }
  });

  app.post('/api/discover/:sessionId/:action', (req, res) => {
    const { sessionId, action } = req.params;
    if (action !== 'pause' && action !== 'resume' && action !== 'cancel') {
      res.status(400).json({ error: '不支持的解析操作' });
      return;
    }
    const status = jobStore.controlDiscoverySession(sessionId, action);
    if (!status) {
      res.status(404).json({ error: '未找到对应的解析会话' });
      return;
    }
    // The poller is the only reader that consumes the final result.
    res.json({ status });
  });

  app.get('/api/discover/:sessionId', (req, res) => {
    const session = jobStore.consumeDiscoverySession(req.params.sessionId,
      typeof req.query.previewId === 'string' ? req.query.previewId : undefined);
    if (!session) {
      res.status(404).json({ error: '未找到对应的解析会话' });
      return;
    }
    res.json(session);
  });

  app.post('/api/discover', async (req, res) => {
    req.setTimeout(10 * 60_000);
    res.setTimeout(10 * 60_000);
    try {
      const rawText = typeof req.body?.rawText === 'string' ? req.body.rawText : '';
      if (!rawText.trim()) {
        res.status(400).json({ error: '请先输入至少一条抖音链接' });
        return;
      }
      const settings = (req.body?.settings || {}) as Partial<BatchSettings>;
      if (settings.filenameTemplate !== undefined) {
        const check = validateNamingTemplate(settings.filenameTemplate);
        if (!check.valid) {
          delete settings.filenameTemplate;
        }
      }
      if (settings.folderTemplate !== undefined) {
        const check = validateNamingTemplate(settings.folderTemplate);
        if (!check.valid) {
          delete settings.folderTemplate;
        }
      }
      const result = await jobStore.discoverFromText(rawText, settings);
      res.json(result);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : '深度解析抖音作品列表失败',
      });
    }
  });

  app.get('/api/jobs', (_req, res) => {
    res.json({ jobs: jobStore.listJobsForClient() });
  });

  app.get('/api/jobs/:jobId', (req, res) => {
    const job = jobStore.getJobForClient(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: '未找到指定任务' });
      return;
    }
    res.json({ job });
  });

  app.post('/api/jobs', async (req, res) => {
    req.setTimeout(10 * 60_000);
    res.setTimeout(10 * 60_000);
    try {
      const discoveryId =
        typeof req.body?.discoveryId === 'string'
          ? req.body.discoveryId.trim()
          : '';
      const selectedAwemeIds = Array.isArray(req.body?.selectedAwemeIds)
        ? req.body.selectedAwemeIds.filter(
            (id: unknown): id is string => typeof id === 'string' && id.trim().length > 0,
          )
        : undefined;
      const urls = Array.isArray(req.body?.urls)
        ? req.body.urls.filter(
            (u: unknown): u is string => typeof u === 'string' && u.trim().length > 0,
          )
        : [];
      const works = Array.isArray(req.body?.works)
        ? (req.body.works as DiscoveredWork[])
        : [];

      if (!discoveryId && urls.length === 0 && works.length === 0) {
        res.status(400).json({ error: '请先解析作品列表或输入有效的抖音链接' });
        return;
      }

      const settings = (req.body?.settings || {}) as Partial<BatchSettings>;
      if (settings.filenameTemplate !== undefined) {
        const check = validateNamingTemplate(settings.filenameTemplate);
        if (!check.valid) {
          res.status(400).json({ error: check.error || '文件命名模板不合法' });
          return;
        }
      }
      if (settings.folderTemplate !== undefined) {
        const check = validateNamingTemplate(settings.folderTemplate);
        if (!check.valid) {
          res.status(400).json({ error: check.error || '目录命名模板不合法' });
          return;
        }
      }

      const job = await jobStore.createJob(
        { discoveryId: discoveryId || undefined, selectedAwemeIds, urls, works },
        settings,
      );
      res.status(201).json({ job: serializeJobForClient(job) });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : '创建批量下载任务失败',
      });
    }
  });

  for (const action of ['pause', 'resume'] as const) {
    app.post(`/api/jobs/:jobId/${action}`, (req, res) => {
      const { jobId } = req.params;
      const job = action === 'pause' ? jobStore.pauseJob(jobId) : jobStore.resumeJob(jobId);
      if (!job) {
        res.status(404).json({ error: '未找到指定任务' });
        return;
      }
      res.json({ job: serializeJobForClient(job) });
    });
  }

  app.post('/api/jobs/:jobId/cancel', (req, res) => {
    const job = jobStore.cancelJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: '未找到指定任务' });
      return;
    }
    res.json({ job: serializeJobForClient(job) });
  });

  app.post('/api/jobs/:jobId/items/:itemId/cancel', (req, res) => {
    const job = jobStore.cancelJobItem(req.params.jobId, req.params.itemId);
    if (!job) {
      res.status(404).json({ error: '未找到指定任务或作品' });
      return;
    }
    res.json({ job: serializeJobForClient(job) });
  });

  app.post('/api/jobs/:jobId/items/:itemId/download', (req, res) => {
    const job = jobStore.downloadSingleJobItem(req.params.jobId, req.params.itemId);
    if (!job) {
      res.status(404).json({ error: '未找到指定任务或作品' });
      return;
    }
    res.json({ job: serializeJobForClient(job) });
  });

  app.post('/api/jobs/:jobId/retry', (req, res) => {
    const job = jobStore.retryFailedItems(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: '未找到指定任务' });
      return;
    }
    res.json({ job: serializeJobForClient(job) });
  });

  app.delete('/api/jobs/:jobId', (req, res) => {
    const deleted = jobStore.deleteJob(req.params.jobId);
    if (!deleted) {
      res.status(404).json({ error: '未找到指定任务' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/jobs/:jobId/export', (req, res) => {
    const formatParam = String(req.query.format || 'yaml');
    const format =
      formatParam === 'jsonl' || formatParam === 'manifest' ? formatParam : 'yaml';
    const exported = jobStore.exportJobContent(req.params.jobId, format);
    if (!exported) {
      res.status(404).json({ error: '未找到指定任务' });
      return;
    }
    res.setHeader('Content-Type', exported.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
    res.send(exported.body);
  });

  // Real binary file download: single item (direct MP4 or multi-file ZIP)
  app.get('/api/files/item/:jobId/:itemId', async (req, res) => {
    const files = jobStore
      .getItemFiles(req.params.jobId, req.params.itemId)
      .filter((f) => fs.existsSync(f.absolutePath));

    if (files.length === 0) {
      res.status(404).json({ error: '本地未找到该作品的已下载文件' });
      return;
    }

    const primaryVideo = files.find((f) => f.kind === 'video');
    if (primaryVideo && files.filter((f) => f.kind === 'image').length === 0 && files.length <= 2) {
      const encoded = encodeURIComponent(primaryVideo.filename);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="douyin-video.mp4"; filename*=UTF-8''${encoded}`,
      );
      await pipeline(fs.createReadStream(primaryVideo.absolutePath), res).catch(() => res.destroy());
      return;
    }

    await streamFilesAsZip(
      res,
      `douyin-${req.params.itemId}.zip`,
      files.map((f) => ({
        absolutePath: f.absolutePath,
        archiveName: f.relativePath || f.filename,
      })),
    );
  });

  // Real binary file download: entire batch job as ZIP
  app.get('/api/files/job/:jobId/zip', async (req, res) => {
    const files = jobStore.getJobAllFiles(req.params.jobId);
    await streamFilesAsZip(
      res,
      `douyin-batch-${req.params.jobId}.zip`,
      files.map((f) => ({
        absolutePath: f.absolutePath,
        archiveName: f.relativePath || f.filename,
      })),
    );
  });

  // Real binary file download: archived item from disk
  app.get('/api/files/archive/:awemeId', async (req, res) => {
    const files = jobStore.getArchiveFiles(req.params.awemeId);
    if (files.length === 0) {
      res.status(404).json({ error: '磁盘中未找到该归档作品的实际媒体文件' });
      return;
    }
    const primaryVideo = files.find((f) => f.kind === 'video');
    if (primaryVideo && files.filter((f) => f.kind === 'image').length === 0 && files.length <= 2) {
      const encoded = encodeURIComponent(primaryVideo.filename);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="douyin-video.mp4"; filename*=UTF-8''${encoded}`,
      );
      await pipeline(fs.createReadStream(primaryVideo.absolutePath), res).catch(() => res.destroy());
      return;
    }
    await streamFilesAsZip(
      res,
      `douyin-${req.params.awemeId}.zip`,
      files.map((f) => ({
        absolutePath: f.absolutePath,
        archiveName: f.relativePath || f.filename,
      })),
    );
  });

  // SSRF-safe thumbnail proxy for Douyin cover images
  app.get('/api/media-proxy', async (req, res) => {
    const rawUrl = String(req.query.url || '');
    if (!rawUrl || !isAllowedMediaHost(rawUrl)) {
      res.status(400).end();
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const upstream = await fetchMedia(rawUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
          Referer: 'https://www.douyin.com/',
        },
        signal: controller.signal,
      });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        res.status(upstream.status).end();
        return;
      }
      const ct = upstream.headers.get('content-type') || 'image/jpeg';
      if (!/^image\/(jpeg|png|webp|avif|gif|bmp)(;|$)/i.test(ct) || !upstream.body) {
        await upstream.body?.cancel();
        res.status(400).end();
        return;
      }
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      const stream = Readable.fromWeb(
        upstream.body as unknown as import('node:stream/web').ReadableStream,
      );
      await pipeline(stream, res, { signal: controller.signal });
    } catch {
      if (!res.headersSent) res.status(502).end();
      else res.destroy();
    } finally {
      clearTimeout(timer);
    }
  });

  app.get('/api/archive', (_req, res) => {
    res.json({ items: jobStore.listArchive() });
  });

  app.delete('/api/archive/:awemeId', (req, res) => {
    const ok = jobStore.deleteArchiveItem(req.params.awemeId);
    if (!ok) {
      res.status(404).json({ error: '未找到归档记录' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/archive/:awemeId/toggle-file', (req, res) => {
    const item = jobStore.toggleArchiveFilePresent(req.params.awemeId);
    if (!item) {
      res.status(404).json({ error: '未找到归档记录' });
      return;
    }
    res.json({ item });
  });

  app.get('/api/settings', (_req, res) => {
    const settings = jobStore.getSettings();
    res.json({
      settings,
      yaml: generateConfigYaml([], settings),
    });
  });

  const handleUpdateSettings: express.RequestHandler = (req, res) => {
    const body = (req.body || {}) as Partial<BatchSettings>;
    if (body.filenameTemplate !== undefined) {
      const check = validateNamingTemplate(body.filenameTemplate);
      if (!check.valid) {
        res.status(400).json({ error: check.error });
        return;
      }
    }
    if (body.folderTemplate !== undefined) {
      const check = validateNamingTemplate(body.folderTemplate);
      if (!check.valid) {
        res.status(400).json({ error: check.error });
        return;
      }
    }
    const updated = jobStore.updateSettings(body);
    res.json({
      settings: updated,
      yaml: generateConfigYaml([], updated),
    });
  };

  app.put('/api/settings', handleUpdateSettings);
  app.post('/api/settings', handleUpdateSettings);

  app.get('/api/preferences', (_req, res) => {
    res.json({ preferences: jobStore.getPreferences() });
  });

  app.put('/api/preferences', (req, res) => {
    const body = (req.body || {}) as Partial<UiPreferences>;
    const updated = jobStore.updatePreferences(body);
    res.json({ preferences: updated });
  });

  app.post('/api/preferences', (req, res) => {
    const body = (req.body || {}) as Partial<UiPreferences>;
    const updated = jobStore.updatePreferences(body);
    res.json({ preferences: updated });
  });

  app.get('/api/gdrive-desktop/status', (_req, res) => {
    const status = detectGoogleDriveDesktopStatus();
    res.json(status);
  });

  app.post('/api/gdrive-desktop/test', async (req, res) => {
    const settings = jobStore.getSettings();
    const mountPath =
      typeof req.body?.gdriveMountPath === 'string'
        ? req.body.gdriveMountPath
        : settings.gdriveMountPath;
    const subfolder =
      typeof req.body?.gdriveSubfolder === 'string'
        ? req.body.gdriveSubfolder
        : settings.gdriveSubfolder;
    const result = await testGdriveDesktopDestination(mountPath, subfolder);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/hot-board', async (req, res) => {
    const settings = jobStore.getSettings();
    const forceRefresh = req.query.refresh === '1';
    const result = await fetchDouyinHotBoard(settings.cookieString, forceRefresh);
    res.json(result);
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: '接口不存在' });
  });
  const handleError: express.ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status === 413 ? 413 : err.status === 400 ? 400 : 500;
    res.status(status).json({ error: status === 413 ? '请求内容过大' :
      status === 400 ? '请求格式错误' : '服务暂时无法处理请求' });
  };
  app.use(handleError);

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = await new Promise<Server>((resolve, reject) => {
    const srv = app.listen(port, host, () => resolve(srv));
    srv.on('error', reject);
  });

  const addr = server.address() as AddressInfo | null;
  const boundPort = addr?.port ?? port;
  console.log(`Douyin Batch Studio running at http://${host}:${boundPort}`);

  return {
    app,
    server,
    port: boundPort,
    host,
    dataDir,
    close: () =>
      new Promise<void>((resolve) => {
        jobStore.flush();
        server.close(() => resolve());
      }),
  };
}

if (process.env.DOUYIN_EMBEDDED_SERVER !== '1') {
  createAndStartServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
