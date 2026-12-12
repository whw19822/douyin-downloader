import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  generateConfigYaml,
  shouldSkipIncremental,
  summarizeJobItems,
} from '../src/lib/batchRules';
import { renderNamingTemplate } from '../src/lib/naming';
import { parseBatchInput, resolveParsedLinks } from '../src/lib/urlParser';
import { DiscoveryControl } from './discoveryControl';
import {
  DEFAULT_BATCH_SETTINGS,
  DEFAULT_UI_PREFERENCES,
  type ArchiveItem,
  type BatchJob,
  type BatchSettings,
  type DiscoveredWork,
  type DiscoveryAction,
  type DiscoveryStatus,
  type DownloadMode,
  type JobItem,
  type ParsedLink,
  type UiPreferences,
} from '../src/lib/types';
import {
  discoverWorksForLink,
  mergePreview,
  fetchSingleAwemeBySharePage,
  type CreatorProfileSummary,
  type ScrapeProgressUpdate,
} from './douyinScraper';
import {
  downloadAwemeMediaToDisk,
  hasExpiredItemMediaUrls,
  isDouyinMediaUrlExpired,
  MediaHttpStatusError,
  OversizedVideoError,
  probeOriginalVideoUrl,
  type DownloadedFileRecord,
} from './mediaDownloader';
import {
  formatGb,
  resolveGdriveTargetDir,
  transferStagedFilesToGdriveDesktop,
  waitForSufficientDiskSpace,
} from './gdriveDesktop';
import { PersistenceStore, resolveDefaultDataDir } from './persistence';

const MAX_PERSISTED_JOBS = 50;
const MAX_DRAFT_INPUT_LENGTH = 200_000;
const STATE_PERSIST_DEBOUNCE_MS = 2_500;
const SUMMARY_REFRESH_THROTTLE_MS = 400;
const VALID_MODES = new Set<DownloadMode>([
  'post',
  'like',
  'mix',
  'music',
  'collect',
]);

function toFiniteNumber(value: unknown, fallback: number): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function normalizeSettings(
  partial: Partial<BatchSettings>,
  base: BatchSettings,
): BatchSettings {
  const merged: BatchSettings = {
    ...base,
    ...partial,
  };

  const validModes = Array.isArray(merged.modes)
    ? merged.modes.filter((m): m is DownloadMode => VALID_MODES.has(m))
    : [];

  return {
    ...merged,
    downloadPath:
      typeof merged.downloadPath === 'string' && merged.downloadPath.trim()
        ? merged.downloadPath.trim()
        : base.downloadPath,
    modes: validModes.length > 0 ? Array.from(new Set(validModes)) : base.modes,
    concurrency: Math.min(
      12,
      Math.max(1, Math.round(toFiniteNumber(merged.concurrency, base.concurrency))),
    ),
    retryTimes: Math.min(
      10,
      Math.max(0, Math.round(toFiniteNumber(merged.retryTimes, base.retryTimes))),
    ),
    rateLimitPerSec: Math.min(
      20,
      Math.max(0.5, toFiniteNumber(merged.rateLimitPerSec, base.rateLimitPerSec)),
    ),
    maxItemsPerMode: Math.max(
      0,
      Math.round(toFiniteNumber(merged.maxItemsPerMode, base.maxItemsPerMode)),
    ),
    startDate: typeof merged.startDate === 'string' ? merged.startDate : '',
    endDate: typeof merged.endDate === 'string' ? merged.endDate : '',
    cookieString: typeof merged.cookieString === 'string' ? merged.cookieString : '',
    proxyUrl: typeof merged.proxyUrl === 'string' ? merged.proxyUrl : '',
    storageTarget:
      merged.storageTarget === 'gdrive_desktop' ? 'gdrive_desktop' : 'local',
    gdriveMountPath:
      typeof merged.gdriveMountPath === 'string' ? merged.gdriveMountPath.trim() : '',
    gdriveSubfolder:
      typeof merged.gdriveSubfolder === 'string'
        ? merged.gdriveSubfolder.trim()
        : base.gdriveSubfolder,
    minFreeDiskGb: Math.min(
      200,
      Math.max(
        0,
        Math.round(toFiniteNumber(merged.minFreeDiskGb, base.minFreeDiskGb) * 10) / 10,
      ),
    ),
    maxVideoSizeMb: Math.min(
      10240,
      Math.max(
        0,
        Math.round(toFiniteNumber(merged.maxVideoSizeMb, base.maxVideoSizeMb)),
      ),
    ),
    flattenLikesToSingleFolder:
      typeof merged.flattenLikesToSingleFolder === 'boolean'
        ? merged.flattenLikesToSingleFolder
        : base.flattenLikesToSingleFolder,
  };
}

function normalizePreferences(
  partial: Partial<UiPreferences>,
  base: UiPreferences,
): UiPreferences {
  const theme =
    partial.theme === 'dark' || partial.theme === 'light'
      ? partial.theme
      : base.theme;
  const draftInput =
    typeof partial.draftInput === 'string'
      ? partial.draftInput.slice(0, MAX_DRAFT_INPUT_LENGTH)
      : base.draftInput;
  return { theme, draftInput };
}

function isValidDiskFileRecord(entry: unknown): entry is DownloadedFileRecord {
  if (!entry || typeof entry !== 'object') return false;
  const rec = entry as Partial<DownloadedFileRecord>;
  return (
    typeof rec.filename === 'string' &&
    typeof rec.absolutePath === 'string' &&
    typeof rec.relativePath === 'string' &&
    typeof rec.kind === 'string' &&
    typeof rec.sizeBytes === 'number'
  );
}

function filesComplete(files: DownloadedFileRecord[]): boolean {
  return files.length > 0 && files.every((file) => {
    try {
      const stat = fs.statSync(file.absolutePath);
      return stat.isFile() && stat.size > 0 && (!file.sizeBytes || stat.size === file.sizeBytes);
    } catch {
      return false;
    }
  });
}

function buildArtifactLabels(work: DiscoveredWork, settings: BatchSettings): string[] {
  const list: string[] = [];
  if (settings.includeVideo && work.type === 'gallery' && work.imageUrls.length > 0) {
    list.push(`${work.imageUrls.length} 张无水印原图`);
  } else if (settings.includeVideo && work.videoUrl) {
    list.push(`MP4 视频 (${settings.videoQuality})`);
  }
  if (settings.includeCover && work.coverUrl) list.push('高清封面');
  if (settings.includeMusic && work.musicUrl) list.push('背景音乐');
  if (settings.includeAvatar && work.avatarUrl) list.push('作者头像');
  if (settings.includeJson) list.push('元数据 JSON');
  return list;
}

export interface DiscoveryResultPayload {
  discoveryId: string;
  links: ParsedLink[];
  works: DiscoveredWork[];
  profiles: CreatorProfileSummary[];
  warnings: string[];
  requiresCookie: boolean;
}

export interface DiscoverySessionState {
  sessionId: string;
  status: DiscoveryStatus;
  previewId?: string;
  discoveredCount: number;
  videoCount: number;
  galleryCount: number;
  expectedTotal?: number;
  pagesFetched: number;
  currentLinkIndex: number;
  totalLinks: number;
  stageMessage: string;
  error?: string;
  result?: DiscoveryResultPayload;
  updatedAt: string;
}

const MAX_DISCOVERY_CACHE_ENTRIES = 2;
const MAX_DISCOVERY_SESSIONS = 3;

export function serializeJobForClient(job: BatchJob): BatchJob {
  return {
    ...job,
    items: job.items.map((item) => {
      const {
        mediaUrl: _m,
        videoUri: _v,
        coverUrl: _c,
        musicUrl: _mu,
        avatarUrl: _a,
        imageUrls,
        ...lean
      } = item;
      void _m;
      void _v;
      void _c;
      void _mu;
      void _a;
      return {
        ...lean,
        imageCount: item.imageCount ?? imageUrls?.length ?? 0,
      };
    }),
  };
}

export class BatchJobStore {
  private settings: BatchSettings = {
    ...DEFAULT_BATCH_SETTINGS,
    cookieString: process.env.DOUYIN_COOKIE || '',
    proxyUrl: process.env.DOUYIN_PROXY || '',
  };
  private preferences: UiPreferences = { ...DEFAULT_UI_PREFERENCES };
  private jobs = new Map<string, BatchJob>();
  private archive = new Map<string, ArchiveItem>();
  private itemDiskFiles = new Map<string, DownloadedFileRecord[]>();
  private archiveDiskFiles = new Map<string, DownloadedFileRecord[]>();
  private jobAbortControllers = new Map<string, AbortController>();
  private itemAbortControllers = new Map<string, AbortController>();
  private cancelledJobs = new Set<string>();
  private cancelledItems = new Set<string>();
  private discoveryCache = new Map<string, { works: DiscoveredWork[]; warnings: string[] }>();
  private discoverySessions = new Map<string, { state: DiscoverySessionState; control: DiscoveryControl }>();
  private lastSummaryRefreshAt = new Map<string, number>();
  private persistStateTimer: ReturnType<typeof setTimeout> | null = null;
  private chromiumRefreshTail: Promise<void> = Promise.resolve();
  private persistence: PersistenceStore | null = null;
  private initialized = false;

  constructor(options?: { dataDir?: string }) {
    if (options?.dataDir) {
      this.configurePersistence(options.dataDir);
    }
  }

  configurePersistence(dataDir?: string): string {
    const resolvedDir = dataDir ? path.resolve(dataDir) : resolveDefaultDataDir();
    if (this.initialized && this.persistence?.getDataDir() === resolvedDir) {
      return resolvedDir;
    }
    this.persistence = new PersistenceStore(resolvedDir);
    this.initialized = true;
    this.loadFromDisk();
    return resolvedDir;
  }

  getDataDir(): string {
    this.ensureInitialized();
    return this.persistence!.getDataDir();
  }

  flush(): void {
    if (this.persistStateTimer) {
      clearTimeout(this.persistStateTimer);
      this.persistStateTimer = null;
    }
    if (!this.initialized || !this.persistence) return;
    this.persistSettingsNow();
    this.persistStateNow();
  }

  private ensureInitialized(): void {
    if (!this.initialized) {
      this.configurePersistence();
    }
  }

  private loadFromDisk(): void {
    const store = this.persistence;
    if (!store) return;

    this.jobs.clear();
    this.archive.clear();
    this.itemDiskFiles.clear();
    this.archiveDiskFiles.clear();
    this.jobAbortControllers.clear();
    this.itemAbortControllers.clear();
    this.cancelledJobs.clear();
    this.cancelledItems.clear();

    const envDefaults: BatchSettings = {
      ...DEFAULT_BATCH_SETTINGS,
      cookieString: process.env.DOUYIN_COOKIE || '',
      proxyUrl: process.env.DOUYIN_PROXY || '',
    };

    const { settings: savedSettings, preferences: savedPrefs } = store.loadSettings();
    if (savedSettings) {
      this.settings = normalizeSettings(savedSettings, DEFAULT_BATCH_SETTINGS);
    } else {
      this.settings = envDefaults;
    }

    if (savedPrefs) {
      this.preferences = normalizePreferences(savedPrefs, DEFAULT_UI_PREFERENCES);
    } else {
      this.preferences = { ...DEFAULT_UI_PREFERENCES };
    }

    const savedState = store.loadState();
    if (!savedState) return;

    for (const [awemeId, files] of Object.entries(savedState.archiveDiskFiles)) {
      if (Array.isArray(files)) {
        const valid = files.filter(isValidDiskFileRecord);
        if (valid.length > 0) {
          this.archiveDiskFiles.set(awemeId, valid);
        }
      }
    }

    for (const [key, files] of Object.entries(savedState.itemDiskFiles)) {
      if (Array.isArray(files)) {
        const valid = files.filter(isValidDiskFileRecord);
        if (valid.length > 0) {
          this.itemDiskFiles.set(key, valid);
        }
      }
    }

    for (const item of savedState.archive) {
      if (!item || typeof item.awemeId !== 'string' || !item.awemeId) continue;
      const diskFiles = this.archiveDiskFiles.get(item.awemeId) || [];
      this.archive.set(item.awemeId, {
        ...item,
        savedFiles: Array.isArray(item.savedFiles) ? item.savedFiles : [],
        artifacts: Array.isArray(item.artifacts) ? item.artifacts : [],
        filePresent:
          diskFiles.length > 0
            ? filesComplete(diskFiles)
            : Boolean(item.filePresent),
      });
    }

    const now = new Date().toISOString();
    let needsResave = false;

    const sortedJobs = savedState.jobs
      .filter((job): job is BatchJob => Boolean(job && typeof job.jobId === 'string'))
      .sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )
      .filter((job, index) => index < MAX_PERSISTED_JOBS ||
        job.status === 'paused' || job.status === 'pending' || job.status === 'running');

    for (const rawJob of sortedJobs) {
      const items: JobItem[] = Array.isArray(rawJob.items)
        ? rawJob.items.map((rawItem) => {
            const item: JobItem = {
              ...rawItem,
              savedFiles: Array.isArray(rawItem.savedFiles) ? rawItem.savedFiles : [],
              artifacts: Array.isArray(rawItem.artifacts) ? rawItem.artifacts : [],
            };

            if (rawJob.status === 'paused' && item.status === 'running') {
              item.status = 'pending';
              item.progress = 0;
              item.message = '等待继续下载';
              needsResave = true;
            } else if (rawJob.status !== 'paused' && (item.status === 'running' || item.status === 'pending')) {
              item.status = 'cancelled';
              item.progress = 0;
              item.downloadReady = false;
              item.message = '上次应用退出导致下载中断，可点击「重试失败项」继续';
              item.updatedAt = now;
              needsResave = true;
            } else if (item.status === 'success' || item.status === 'skipped') {
              const directFiles =
                this.itemDiskFiles.get(`${rawJob.jobId}:${item.itemId}`) ||
                this.archiveDiskFiles.get(item.awemeId) ||
                [];
              item.downloadReady = filesComplete(directFiles);
            }
            return item;
          })
        : [];

      const job: BatchJob = {
        ...rawJob,
        settingsSnapshot: { ...rawJob.settingsSnapshot, proxyUrl: '' },
        sourceUrls: Array.isArray(rawJob.sourceUrls) ? rawJob.sourceUrls : [],
        warnings: Array.isArray(rawJob.warnings) ? rawJob.warnings : [],
        items,
      };

      if (job.status === 'running' || job.status === 'pending') {
        this.refreshJobSummary(job);
        if (
          job.items.length > 0 &&
          job.failed === 0 &&
          job.items.every((i) => i.status === 'success' || i.status === 'skipped')
        ) {
          job.status = 'success';
        } else if (job.success > 0 || job.skipped > 0) {
          job.status = 'partial';
        } else {
          job.status = 'cancelled';
        }
        job.finishedAt = job.finishedAt || now;
        needsResave = true;
      } else {
        this.refreshJobSummary(job);
      }

      this.jobs.set(job.jobId, job);
    }

    if (needsResave) {
      this.persistStateNow();
    }
  }

  private persistSettingsNow(): void {
    if (!this.persistence) return;
    this.persistence.saveSettings(this.settings, this.preferences);
  }

  private schedulePersistState(): void {
    if (!this.persistence || this.persistStateTimer) return;
    this.persistStateTimer = setTimeout(() => {
      this.persistStateTimer = null;
      this.persistStateNow();
    }, STATE_PERSIST_DEBOUNCE_MS);
    this.persistStateTimer.unref?.();
  }

  private persistStateNow(): void {
    if (this.persistStateTimer) {
      clearTimeout(this.persistStateTimer);
      this.persistStateTimer = null;
    }
    if (!this.persistence) return;

    const sortedJobs = Array.from(this.jobs.values())
      .sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )
      .filter((job, index) => index < MAX_PERSISTED_JOBS ||
        job.status === 'paused' || job.status === 'pending' || job.status === 'running');

    const activeJobIds = new Set(sortedJobs.map((j) => j.jobId));
    const itemDiskFilesObj: Record<string, DownloadedFileRecord[]> = {};
    for (const [key, files] of this.itemDiskFiles.entries()) {
      const jobId = key.split(':')[0];
      if (activeJobIds.has(jobId) && files.length > 0) {
        itemDiskFilesObj[key] = files;
      }
    }

    const archiveDiskFilesObj: Record<string, DownloadedFileRecord[]> = {};
    for (const [awemeId, files] of this.archiveDiskFiles.entries()) {
      if (this.archive.has(awemeId) && files.length > 0) {
        archiveDiskFilesObj[awemeId] = files;
      }
    }

    this.persistence.saveState({
      jobs: sortedJobs,
      archive: Array.from(this.archive.values()),
      itemDiskFiles: itemDiskFilesObj,
      archiveDiskFiles: archiveDiskFilesObj,
    });
  }

  getSettings(): BatchSettings {
    this.ensureInitialized();
    return { ...this.settings };
  }

  updateSettings(partial: Partial<BatchSettings>): BatchSettings {
    this.ensureInitialized();
    this.settings = normalizeSettings(partial, this.settings);
    this.persistSettingsNow();
    return this.getSettings();
  }

  getPreferences(): UiPreferences {
    this.ensureInitialized();
    return { ...this.preferences };
  }

  updatePreferences(partial: Partial<UiPreferences>): UiPreferences {
    this.ensureInitialized();
    this.preferences = normalizePreferences(partial, this.preferences);
    this.persistSettingsNow();
    return this.getPreferences();
  }

  listJobs(): BatchJob[] {
    this.ensureInitialized();
    return Array.from(this.jobs.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }

  listJobsForClient(): BatchJob[] {
    return this.listJobs().map(serializeJobForClient);
  }

  getJob(jobId: string): BatchJob | undefined {
    this.ensureInitialized();
    return this.jobs.get(jobId);
  }

  getJobForClient(jobId: string): BatchJob | undefined {
    const job = this.getJob(jobId);
    return job ? serializeJobForClient(job) : undefined;
  }

  deleteJob(jobId: string): boolean {
    this.ensureInitialized();
    this.cancelJob(jobId);
    const job = this.jobs.get(jobId);
    if (job) {
      for (const item of job.items) {
        const itemKey = `${jobId}:${item.itemId}`;
        this.itemDiskFiles.delete(itemKey);
        this.itemAbortControllers.get(itemKey)?.abort();
        this.itemAbortControllers.delete(itemKey);
        this.cancelledItems.delete(itemKey);
      }
    }
    this.lastSummaryRefreshAt.delete(jobId);
    this.cancelledJobs.delete(jobId);
    const deleted = this.jobs.delete(jobId);
    if (deleted) {
      this.persistStateNow();
    }
    return deleted;
  }

  listArchive(): ArchiveItem[] {
    this.ensureInitialized();
    for (const [awemeId, arch] of this.archive.entries()) {
      const files = this.archiveDiskFiles.get(awemeId) || [];
      if (files.length > 0) {
        arch.filePresent = filesComplete(files);
      }
    }
    return Array.from(this.archive.values()).sort(
      (a, b) =>
        new Date(b.downloadedAt).getTime() - new Date(a.downloadedAt).getTime(),
    );
  }

  deleteArchiveItem(awemeId: string): boolean {
    this.ensureInitialized();
    this.archiveDiskFiles.delete(awemeId);
    const deleted = this.archive.delete(awemeId);
    if (deleted) {
      this.persistStateNow();
    }
    return deleted;
  }

  toggleArchiveFilePresent(awemeId: string): ArchiveItem | undefined {
    this.ensureInitialized();
    const existing = this.archive.get(awemeId);
    if (!existing) return undefined;
    const updated: ArchiveItem = {
      ...existing,
      filePresent: !existing.filePresent,
    };
    this.archive.set(awemeId, updated);
    this.persistStateNow();
    return updated;
  }

  getItemFiles(jobId: string, itemId: string): DownloadedFileRecord[] {
    this.ensureInitialized();
    const direct = this.itemDiskFiles.get(`${jobId}:${itemId}`);
    if (direct && direct.length > 0) return direct;
    const job = this.jobs.get(jobId);
    const item = job?.items.find((i) => i.itemId === itemId);
    if (item) {
      return this.archiveDiskFiles.get(item.awemeId) || [];
    }
    return [];
  }

  getJobAllFiles(jobId: string): DownloadedFileRecord[] {
    this.ensureInitialized();
    const job = this.jobs.get(jobId);
    if (!job) return [];
    const seenPaths = new Set<string>();
    const all: DownloadedFileRecord[] = [];
    for (const item of job.items) {
      const files = this.getItemFiles(jobId, item.itemId);
      for (const f of files) {
        if (!seenPaths.has(f.absolutePath) && fs.existsSync(f.absolutePath)) {
          seenPaths.add(f.absolutePath);
          all.push(f);
        }
      }
    }
    return all;
  }

  getArchiveFiles(awemeId: string): DownloadedFileRecord[] {
    this.ensureInitialized();
    return (this.archiveDiskFiles.get(awemeId) || []).filter((f) =>
      fs.existsSync(f.absolutePath),
    );
  }

  private cacheDiscoveredWorks(works: DiscoveredWork[], warnings: string[] = []): string {
    const discoveryId = `disc-${crypto.randomBytes(6).toString('hex')}`;
    this.discoveryCache.set(discoveryId, { works, warnings });
    while (this.discoveryCache.size > MAX_DISCOVERY_CACHE_ENTRIES) {
      const oldestKey = this.discoveryCache.keys().next().value;
      if (!oldestKey) break;
      this.discoveryCache.delete(oldestKey);
    }
    return discoveryId;
  }

  getDiscoverySession(sessionId: string): DiscoverySessionState | undefined {
    const entry = this.discoverySessions.get(sessionId);
    entry?.control.heartbeat();
    return entry?.state;
  }

  controlDiscoverySession(sessionId: string, action: DiscoveryAction): DiscoveryStatus | undefined {
    const entry = this.discoverySessions.get(sessionId);
    if (!entry) return;
    const { state, control } = entry;
    if (state.status !== 'running' && state.status !== 'paused') return state.status;
    if (action === 'cancel') {
      state.status = 'cancelled';
      state.stageMessage = '解析已取消';
      control.cancel();
    } else if (action === 'pause') {
      control.pause();
      state.status = 'paused';
    } else {
      control.resume();
      state.status = 'running';
    }
    if (state.status !== 'paused') {
      state.previewId = undefined;
      state.result = undefined;
    }
    state.updatedAt = new Date().toISOString();
    return state.status;
  }

  consumeDiscoverySession(sessionId: string, previewId?: string): DiscoverySessionState | undefined {
    const session = this.getDiscoverySession(sessionId);
    if (!session) return undefined;
    // A poll only needs to carry the full intermediate preview once.
    if (session.status === 'paused' && previewId && previewId === session.previewId) {
      return { ...session, result: undefined };
    }
    if (session.status === 'done' && session.result) {
      const snapshot: DiscoverySessionState = { ...session };
      // Release large works array reference from session map once delivered to client;
      // discoveryCache retains the works for job creation.
      session.result = undefined;
      return snapshot;
    }
    return session;
  }

  startDiscoverySession(
    rawText: string,
    overrideSettings?: Partial<BatchSettings>,
  ): DiscoverySessionState {
    this.ensureInitialized();
    const sessionId = `dsess-${crypto.randomBytes(6).toString('hex')}`;
    const state: DiscoverySessionState = {
      sessionId,
      status: 'running',
      discoveredCount: 0,
      videoCount: 0,
      galleryCount: 0,
      pagesFetched: 0,
      currentLinkIndex: 0,
      totalLinks: 0,
      stageMessage: '正在解析链接并准备拉取作品...',
      updatedAt: new Date().toISOString(),
    };

    if (this.discoverySessions.size >= MAX_DISCOVERY_SESSIONS) {
      const finished = [...this.discoverySessions].find(([, entry]) =>
        entry.state.status !== 'running' && entry.state.status !== 'paused');
      if (!finished) throw new Error('已有多个解析任务，请先完成或取消其中一个');
      this.discoverySessions.delete(finished[0]);
    }
    const control = new DiscoveryControl();
    this.discoverySessions.set(sessionId, { state, control });

    void this.discoverFromText(rawText, overrideSettings, (update) => {
      if (state.status === 'cancelled') return;
      state.discoveredCount = update.discoveredCount;
      state.videoCount = update.videoCount;
      state.galleryCount = update.galleryCount;
      if (update.expectedTotal !== undefined) {
        state.expectedTotal = update.expectedTotal;
      }
      state.pagesFetched = update.pagesFetched;
      state.currentLinkIndex = update.currentLinkIndex;
      state.totalLinks = update.totalLinks;
      state.stageMessage = update.stageMessage;
      state.updatedAt = new Date().toISOString();
    }, control, async (preview) => {
      await control.wait();
      control.pause();
      state.status = 'paused';
      state.previewId = preview.discoveryId;
      state.result = preview;
      state.discoveredCount = preview.works.length;
      state.galleryCount = preview.works.filter((w) => w.type === 'gallery').length;
      state.videoCount = state.discoveredCount - state.galleryCount;
      state.stageMessage = '连续两页没有符合日期条件的作品，已暂停解析。';
      state.updatedAt = new Date().toISOString();
      await control.wait();
    })
      .then((result) => {
        if (state.status === 'cancelled') return;
        state.status = 'done';
        state.discoveredCount = result.works.length;
        state.videoCount = result.works.filter((w) => w.type !== 'gallery').length;
        state.galleryCount = result.works.filter((w) => w.type === 'gallery').length;
        state.stageMessage = `解析完成，共获取 ${result.works.length} 条作品`;
        state.result = result;
        state.updatedAt = new Date().toISOString();
      })
      .catch((err) => {
        if (state.status === 'cancelled') return;
        state.status = 'error';
        state.previewId = undefined;
        state.result = undefined;
        state.error =
          err instanceof Error ? err.message : '深度解析抖音作品列表失败';
        state.stageMessage = state.error;
        state.updatedAt = new Date().toISOString();
      })
      .finally(() => control.resume());

    return { ...state };
  }

  async discoverFromText(
    rawText: string,
    overrideSettings?: Partial<BatchSettings>,
    onProgress?: (update: {
      discoveredCount: number;
      videoCount: number;
      galleryCount: number;
      expectedTotal?: number;
      pagesFetched: number;
      currentLinkIndex: number;
      totalLinks: number;
      stageMessage: string;
    }) => void,
    control?: DiscoveryControl,
    onDatePause?: (preview: DiscoveryResultPayload) => Promise<void>,
  ): Promise<DiscoveryResultPayload> {
    this.ensureInitialized();
    const merged: BatchSettings =
      overrideSettings && Object.keys(overrideSettings).length > 0
        ? this.updateSettings(overrideSettings)
        : this.getSettings();
    const { links } = parseBatchInput(rawText);

    onProgress?.({
      discoveredCount: 0,
      videoCount: 0,
      galleryCount: 0,
      pagesFetched: 0,
      currentLinkIndex: 0,
      totalLinks: links.length,
      stageMessage: `正在识别 ${links.length} 条链接...`,
    });

    const resolvedLinks: ParsedLink[] = await resolveParsedLinks(links, {
      beforeRequest: control ? () => control.wait() : undefined,
      cookieString: merged.cookieString,
      maxRedirects: 5,
      timeoutMs: 4500,
    });

    const worksMap = new Map<string, DiscoveredWork>();
    const profiles: CreatorProfileSummary[] = [];
    const warnings: string[] = [];
    let requiresCookie = false;
    let accumulatedPages = 0;

    for (let idx = 0; idx < resolvedLinks.length; idx += 1) {
      await control?.wait();
      const link = resolvedLinks[idx];
      const priorTotal = worksMap.size;
      let priorVideos = 0;
      let priorGalleries = 0;
      for (const w of worksMap.values()) {
        if (w.type === 'gallery') priorGalleries += 1;
        else priorVideos += 1;
      }
      let linkPages = 0;

      onProgress?.({
        discoveredCount: priorTotal,
        videoCount: priorVideos,
        galleryCount: priorGalleries,
        pagesFetched: accumulatedPages,
        currentLinkIndex: idx + 1,
        totalLinks: resolvedLinks.length,
        stageMessage: `正在拉取第 ${idx + 1}/${resolvedLinks.length} 条链接（${link.label}）...`,
      });

      const handleLinkProgress = (u: ScrapeProgressUpdate) => {
        linkPages = Math.max(linkPages, u.pagesFetched);
        const totalNow = priorTotal + u.fetchedCount;
        const pageNow = accumulatedPages + linkPages;
        const expectedTotal =
          resolvedLinks.length === 1 ? u.expectedTotal : undefined;
        const countLabel =
          expectedTotal && expectedTotal > 0
            ? `${totalNow} / ${expectedTotal} 条`
            : `${totalNow} 条`;
        const stageMessage =
          u.stageMessage ||
          (pageNow > 0
            ? `正在分页拉取作品：已获取 ${countLabel}（第 ${pageNow} 页）`
            : `正在拉取作品：已获取 ${countLabel}`);
        onProgress?.({
          discoveredCount: totalNow,
          videoCount: priorVideos + u.videoCount,
          galleryCount: priorGalleries + u.galleryCount,
          expectedTotal,
          pagesFetched: pageNow,
          currentLinkIndex: idx + 1,
          totalLinks: resolvedLinks.length,
          stageMessage,
        });
      };

      const result = await discoverWorksForLink(link, merged, {
        control,
        onProgress: onProgress ? handleLinkProgress : undefined,
        onDatePause: onDatePause ? async (partial, notes) => {
          const works = mergePreview(worksMap, partial);
          const previewWarnings = [...warnings, ...notes];
          await onDatePause({
            discoveryId: this.cacheDiscoveredWorks(works, previewWarnings),
            links: resolvedLinks,
            works,
            profiles: [...profiles],
            warnings: previewWarnings,
            requiresCookie,
          });
        } : undefined,
      });
      await control?.wait();
      accumulatedPages += linkPages;
      if (result.profile) profiles.push(result.profile);
      if (result.requiresCookie) requiresCookie = true;
      warnings.push(...result.warnings);
      for (const w of result.works) {
        const previous = worksMap.get(w.awemeId);
        if (!previous || (previous.actionDateUncertain && !w.actionDateUncertain)) {
          worksMap.set(w.awemeId, w);
        }
      }
    }

    const works = Array.from(worksMap.values());
    const discoveryId = this.cacheDiscoveredWorks(works, warnings);

    return {
      discoveryId,
      links: resolvedLinks,
      works,
      profiles,
      warnings,
      requiresCookie,
    };
  }

  async createJob(
    input: {
      discoveryId?: string;
      selectedAwemeIds?: string[];
      urls?: string[];
      works?: DiscoveredWork[];
    },
    overrideSettings?: Partial<BatchSettings>,
  ): Promise<BatchJob> {
    this.ensureInitialized();
    const merged: BatchSettings =
      overrideSettings && Object.keys(overrideSettings).length > 0
        ? this.updateSettings(overrideSettings)
        : this.getSettings();

    if (merged.storageTarget === 'gdrive_desktop') {
      const check = resolveGdriveTargetDir(
        merged.gdriveMountPath,
        merged.gdriveSubfolder,
      );
      if (!check.valid || !check.mountPath) {
        throw new Error(
          check.error || '请先选择有效的 Google Drive 桌面版挂载目录',
        );
      }
      if (!fs.existsSync(check.mountPath)) {
        throw new Error(
          `未找到 Google Drive 挂载目录：${check.mountPath}。请确认 Google Drive 桌面版已启动并登录。`,
        );
      }
    }

    if (input.discoveryId && input.selectedAwemeIds?.length === 0) {
      throw new Error('请至少选择一个作品');
    }
    const jobId = `job-${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    let discoveredWorks: DiscoveredWork[] = [];
    const warnings: string[] = [];
    const sourceUrls: string[] = Array.isArray(input.urls) ? input.urls : [];

    if (typeof input.discoveryId === 'string' && input.discoveryId.trim()) {
      const entry = this.discoveryCache.get(input.discoveryId.trim());
      const cached = entry?.works;
      if (cached && cached.length > 0) {
        if (sourceUrls.length && entry) warnings.push(...entry.warnings);
        if (
          Array.isArray(input.selectedAwemeIds) &&
          input.selectedAwemeIds.length > 0
        ) {
          const idSet = new Set(input.selectedAwemeIds);
          discoveredWorks = cached.filter((w) => idSet.has(w.awemeId));
        } else {
          discoveredWorks = cached.filter((w) => !w.actionDateUncertain);
        }
      } else if (Array.isArray(input.works) && input.works.length > 0) {
        discoveredWorks = input.works;
      } else {
        throw new Error('解析缓存已过期，请重新点击「解析预览」后再开始下载');
      }
    } else if (Array.isArray(input.works) && input.works.length > 0) {
      discoveredWorks = input.works;
    } else if (sourceUrls.length > 0) {
      const discovery = await this.discoverFromText(sourceUrls.join('\n'), merged);
      discoveredWorks = discovery.works.filter((w) => !w.actionDateUncertain);
      warnings.push(...discovery.warnings);
    }

    const archivedIds = new Set(this.archive.keys());
    const items: JobItem[] = discoveredWorks.map((work, idx) => {
      const archived = this.archive.get(work.awemeId);
      const existingDiskFiles = this.archiveDiskFiles.get(work.awemeId) || [];
      const hasFileOnDisk =
        Boolean(archived?.filePresent) &&
        (!merged.includeVideo || existingDiskFiles.some((f) =>
          f.kind === (work.type === 'gallery' ? 'image' : 'video'))) &&
        filesComplete(existingDiskFiles);
      const hasCloudBackup =
        Array.isArray(archived?.remotePaths) && archived!.remotePaths!.length > 0;

      const skipIncremental = shouldSkipIncremental(work.awemeId, archivedIds, {
        incremental: merged.incremental,
        redownloadMissingFiles: merged.redownloadMissingFiles,
        fileExistsOnDisk:
          hasFileOnDisk ||
          (merged.storageTarget === 'gdrive_desktop' && hasCloudBackup),
      });

      const maxVideoSizeBytes =
        merged.maxVideoSizeMb > 0 ? merged.maxVideoSizeMb * 1048576 : 0;
      const skipOversized =
        !skipIncremental && merged.includeVideo &&
        maxVideoSizeBytes > 0 &&
        work.type === 'video' &&
        work.sizeBytes > maxVideoSizeBytes;
      const skip = skipIncremental || skipOversized;

      const filename = renderNamingTemplate(merged.filenameTemplate, {
        id: work.awemeId,
        title: work.title,
        author: work.author,
        author_id: work.authorId,
        date: work.publishDate,
        timestamp: work.publishTs,
        type: work.type,
        mode: work.mode,
      });
      const folderName = renderNamingTemplate(merged.folderTemplate, {
        id: work.awemeId,
        title: work.title,
        author: work.author,
        author_id: work.authorId,
        date: work.publishDate,
        timestamp: work.publishTs,
        type: work.type,
        mode: work.mode,
      });

      if (skipIncremental && hasFileOnDisk && existingDiskFiles.length > 0) {
        this.itemDiskFiles.set(`${jobId}:${jobId}-${idx + 1}`, existingDiskFiles);
      }

      return {
        itemId: `${jobId}-${idx + 1}`,
        awemeId: work.awemeId,
        sourceUrl: work.sourceUrl,
        resolvedUrl: work.sourceUrl,
        type: work.type,
        mode: work.mode,
        title: work.title,
        author: work.author,
        authorId: work.authorId,
        publishDate: work.publishDate,
        quality: merged.videoQuality,
        sizeBytes: work.sizeBytes || archived?.sizeBytes || 0,
        filename,
        folderName,
        status: skip ? 'skipped' : 'pending',
        skippedReason: skipIncremental
          ? 'incremental'
          : skipOversized
            ? 'oversized'
            : undefined,
        progress: skip ? 100 : 0,
        retries: 0,
        message: skipOversized
          ? `视频体积 ${(work.sizeBytes / 1048576).toFixed(1)} MB 超过阈值 ${merged.maxVideoSizeMb} MB，已自动跳过（可点右侧单独下载）`
          : skipIncremental
            ? hasFileOnDisk
              ? '增量去重命中，文件已完整存在'
              : hasCloudBackup
                ? '增量去重命中，已存入 Google Drive 档案（自动跳过）'
                : '增量去重命中，已存档案自动跳过（本地文件缺失）'
            : merged.storageTarget === 'gdrive_desktop'
              ? '等待并发队列下载并写入 Google Drive（流式上传）'
              : '等待并发队列下载媒体文件',
        upstreamStatus: 'live',
        mediaUrl: work.videoUrl,
        videoUri: work.videoUri,
        isNeedSetCookie: work.isNeedSetCookie,
        width: work.width,
        height: work.height,
        sourceWidth: work.sourceWidth,
        sourceHeight: work.sourceHeight,
        imageUrls: work.imageUrls,
        imageCount: work.imageUrls?.length || 0,
        coverUrl: work.coverUrl,
        musicUrl: work.musicUrl,
        avatarUrl: work.avatarUrl,
        artifacts: buildArtifactLabels(work, merged),
        savedFiles:
          skipIncremental && hasFileOnDisk
            ? existingDiskFiles.map((f) => ({
                kind: f.kind,
                filename: f.filename,
                relativePath: f.relativePath,
                sizeBytes: f.sizeBytes,
              }))
            : [],
        remotePaths: skipIncremental && hasCloudBackup ? archived?.remotePaths : undefined,
        downloadReady: skipIncremental && hasFileOnDisk,
        updatedAt: now,
      };
    });

    const summary = summarizeJobItems(items);
    const { cookieString: _ignored, ...safeSnapshot } = merged;
    safeSnapshot.proxyUrl = '';
    void _ignored;

    const job: BatchJob = {
      jobId,
      label:
        items.length > 0
          ? `批量下载（${items.length} 个作品：${items.filter((i) => i.type === 'video').length} 视频 / ${items.filter((i) => i.type === 'gallery').length} 图文）`
          : `解析任务（未获取到可下载作品）`,
      createdAt: now,
      status:
        items.length === 0
          ? 'failed'
          : items.some((i) => i.status === 'pending')
            ? 'pending'
            : 'success',
      sourceUrls:
        sourceUrls.length > 0
          ? sourceUrls
          : discoveredWorks.map((w) => w.sourceUrl),
      warnings,
      settingsSnapshot: {
        ...safeSnapshot,
        hasCookie: Boolean(merged.cookieString.trim()),
      },
      items,
      ...summary,
      downloadableCount: items.filter((i) => i.downloadReady).length,
    };

    this.jobs.set(jobId, job);

    if (items.some((i) => i.status === 'pending')) {
      this.persistStateNow();
      void this.runJobWorkerPool(jobId, merged);
    } else {
      job.finishedAt = new Date().toISOString();
      this.persistStateNow();
    }

    return job;
  }

  private refreshJobSummary(job: BatchJob) {
    const summary = summarizeJobItems(job.items);
    let downloadableCount = 0;
    for (const item of job.items) {
      if (item.downloadReady) downloadableCount += 1;
    }
    job.total = summary.total;
    job.success = summary.success;
    job.skipped = summary.skipped;
    job.failed = summary.failed;
    job.pending = summary.pending;
    job.running = summary.running;
    job.progressPercent = summary.progressPercent;
    job.downloadableCount = downloadableCount;
    this.lastSummaryRefreshAt.set(job.jobId, Date.now());
  }

  private refreshJobSummaryThrottled(job: BatchJob) {
    const now = Date.now();
    const last = this.lastSummaryRefreshAt.get(job.jobId) || 0;
    if (now - last >= SUMMARY_REFRESH_THROTTLE_MS) {
      this.refreshJobSummary(job);
    }
  }

  pauseJob(jobId: string): BatchJob | undefined {
    const job = this.getJob(jobId);
    if (job && (job.status === 'pending' || job.status === 'running') && job.pending > 0) {
      job.status = 'paused';
      this.persistStateNow();
    }
    return job;
  }

  resumeJob(jobId: string): BatchJob | undefined {
    const job = this.getJob(jobId);
    if (job?.status === 'paused') {
      job.status = 'pending';
      this.queuePendingItems(job);
    }
    return job;
  }

  private queuePendingItems(job: BatchJob) {
    this.cancelledJobs.delete(job.jobId);
    job.finishedAt = undefined;
    this.refreshJobSummary(job);
    if (job.status !== 'paused') {
      job.status = 'running';
      void this.runJobWorkerPool(job.jobId, {
        ...job.settingsSnapshot,
        cookieString: this.settings.cookieString,
      });
    }
    this.persistStateNow();
  }

  private async runJobWorkerPool(jobId: string, settings: BatchSettings) {
    const job = this.jobs.get(jobId);
    // A cancelled pool may still be closing streams. Its final pass picks up any
    // retries requested in the meantime, without starting a second writer.
    if (!job || this.jobAbortControllers.has(jobId)) return;
    const controller = new AbortController();
    this.jobAbortControllers.set(jobId, controller);
    job.status = 'running';
    job.startedAt ??= new Date().toISOString();

    const pendingItems = job.items.filter((i) => i.status === 'pending');
    let cursor = 0;
    const worker = async () => {
      while (cursor < pendingItems.length && job.status === 'running' && !controller.signal.aborted) {
        const item = pendingItems[cursor++];
        if (item.status !== 'pending') continue;
        try {
          await this.downloadSingleItem(job, item, settings, controller.signal, {
            ignoreSizeLimit: item.ignoreSizeLimit,
          });
        } catch (err) {
          if (!controller.signal.aborted && !this.cancelledItems.has(`${jobId}:${item.itemId}`)) {
            item.status = 'failed';
            item.progress = 0;
            item.message = err instanceof Error ? err.message : '下载异常';
            item.updatedAt = new Date().toISOString();
          }
        }
      }
    };

    const poolSize = Math.min(Math.max(1, settings.concurrency), pendingItems.length);
    await Promise.all(Array.from({ length: poolSize }, worker));
    this.jobAbortControllers.delete(jobId);
    if (this.jobs.get(jobId) !== job) return;
    this.refreshJobSummary(job);
    if (job.pending > 0) {
      if (this.jobs.get(jobId)?.status !== 'paused') this.queuePendingItems(job);
      else this.persistStateNow();
      return;
    }
    this.finishJob(job);
    this.persistStateNow();
  }

  private finishJob(job: BatchJob) {
    job.finishedAt = new Date().toISOString();
    if (this.cancelledJobs.has(job.jobId) || job.items.every((i) => i.status === 'cancelled')) {
      job.status = 'cancelled';
    } else if (job.failed === 0) {
      job.status = 'success';
    } else {
      job.status = job.success > 0 || job.skipped > 0 ? 'partial' : 'failed';
    }
  }

  private async runSerializedChromiumRefresh<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.chromiumRefreshTail;
    let release!: () => void;
    this.chromiumRefreshTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async refreshJobItemMediaUrls(
    item: JobItem,
    settings: BatchSettings,
    signal: AbortSignal,
    options: { skipVideoUriProbe?: boolean } = {},
  ): Promise<{ refreshed: boolean; refreshedByProbe: boolean }> {
    if (signal.aborted || !item.awemeId) {
      return { refreshed: false, refreshedByProbe: false };
    }

    let refreshed = false;
    let refreshedByProbe = false;

    // Tier 1 (Videos with videoUri): ~200ms zero-browser probe via X-Bogus/snssdk play endpoint
    if (
      item.type !== 'gallery' &&
      !options.skipVideoUriProbe &&
      item.videoUri?.trim()
    ) {
      const probed = await probeOriginalVideoUrl(item.videoUri, 0, {
        cookieString: settings.cookieString,
        isNeedSetCookie: item.isNeedSetCookie,
        signal,
      }).catch(() => null);
      if (probed?.url) {
        item.mediaUrl = probed.url;
        if (probed.sizeBytes > 0) {
          item.sizeBytes = probed.sizeBytes;
        }
        refreshed = true;
        refreshedByProbe = true;
      }
    }

    if (signal.aborted) {
      return { refreshed, refreshedByProbe };
    }

    // Tier 2 (Galleries, expired accessory URLs, or video fallback): ~300ms lightweight share-page HTTP fetch
    const needsCoverRefresh =
      settings.includeCover &&
      Boolean(item.coverUrl) &&
      isDouyinMediaUrlExpired(item.coverUrl);
    const needsShareFetch =
      !refreshed || item.type === 'gallery' || needsCoverRefresh;

    if (needsShareFetch) {
      const shareMedia = await fetchSingleAwemeBySharePage(
        item.awemeId,
        settings.videoQuality,
        settings.cookieString,
        item.type === 'gallery',
      ).catch(() => null);

      if (shareMedia && shareMedia.awemeId === item.awemeId) {
        if (item.type === 'gallery' && shareMedia.imageUrls.length > 0) {
          item.imageUrls = shareMedia.imageUrls;
          item.imageCount = shareMedia.imageUrls.length;
          refreshed = true;
        } else if (!refreshed && shareMedia.videoUrl) {
          item.mediaUrl = shareMedia.videoUrl;
          if (shareMedia.videoUri) item.videoUri = shareMedia.videoUri;
          if (shareMedia.sizeBytes > 0) item.sizeBytes = shareMedia.sizeBytes;
          refreshed = true;
        }
        if (shareMedia.coverUrl) item.coverUrl = shareMedia.coverUrl;
        if (shareMedia.musicUrl) item.musicUrl = shareMedia.musicUrl;
        if (shareMedia.avatarUrl) item.avatarUrl = shareMedia.avatarUrl;
      }
    }

    if (refreshed || signal.aborted) {
      return { refreshed, refreshedByProbe };
    }

    // Tier 3 (Cookie-gated works fallback): single-work Chromium lookup behind a mutex
    // so concurrent download workers never launch parallel browser windows.
    const canonicalUrl =
      item.type === 'gallery'
        ? `https://www.douyin.com/note/${encodeURIComponent(item.awemeId)}`
        : `https://www.douyin.com/video/${encodeURIComponent(item.awemeId)}`;

    const discovered = await this.runSerializedChromiumRefresh(async () => {
      if (signal.aborted) return null;
      return discoverWorksForLink(
        {
          id: `refresh-${item.awemeId}`,
          originalUrl: canonicalUrl,
          resolvedUrl: canonicalUrl,
          type: item.type === 'gallery' ? 'gallery' : 'video',
          targetId: item.awemeId,
          supported: true,
          label: item.type === 'gallery' ? '图文作品' : '单条视频',
        },
        settings,
      ).catch(() => null);
    });

    const fresh = discovered?.works.find((w) => w.awemeId === item.awemeId);
    if (fresh) {
      if (item.type === 'gallery' && fresh.imageUrls.length > 0) {
        item.imageUrls = fresh.imageUrls;
        item.imageCount = fresh.imageUrls.length;
        refreshed = true;
      } else if (fresh.videoUrl) {
        item.mediaUrl = fresh.videoUrl;
        if (fresh.videoUri) item.videoUri = fresh.videoUri;
        if (fresh.sizeBytes > 0) item.sizeBytes = fresh.sizeBytes;
        refreshed = true;
      }
      if (fresh.coverUrl) item.coverUrl = fresh.coverUrl;
      if (fresh.musicUrl) item.musicUrl = fresh.musicUrl;
      if (fresh.avatarUrl) item.avatarUrl = fresh.avatarUrl;
    }

    return { refreshed, refreshedByProbe };
  }

  private async downloadSingleItem(
    job: BatchJob,
    item: JobItem,
    settings: BatchSettings,
    jobSignal: AbortSignal,
    options?: { ignoreSizeLimit?: boolean },
  ) {
    const itemKey = `${job.jobId}:${item.itemId}`;
    if (
      jobSignal.aborted ||
      this.cancelledJobs.has(job.jobId) ||
      this.cancelledItems.has(itemKey) ||
      item.status !== 'pending'
    ) {
      return;
    }

    const itemController = new AbortController();
    const onJobAbort = () => itemController.abort();
    jobSignal.addEventListener('abort', onJobAbort, { once: true });
    this.itemAbortControllers.set(itemKey, itemController);

    const isCancelled = () =>
      this.cancelledJobs.has(job.jobId) ||
      this.cancelledItems.has(itemKey) ||
      itemController.signal.aborted;

    const markItemCancelled = () => {
      if (item.status === 'pending' || !this.jobs.has(job.jobId)) return;
      item.status = 'cancelled';
      item.progress = 0;
      item.downloadReady = false;
      item.message = this.cancelledJobs.has(job.jobId)
        ? '任务已手动取消'
        : '已手动取消该作品';
      item.updatedAt = new Date().toISOString();
      this.refreshJobSummary(job);
      this.schedulePersistState();
    };

    const sleepAbortable = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          itemController.signal.removeEventListener('abort', onAbortSleep);
          resolve();
        }, ms);
        const onAbortSleep = () => {
          clearTimeout(timer);
          resolve();
        };
        itemController.signal.addEventListener('abort', onAbortSleep, { once: true });
      });

    try {
      const maxVideoSizeBytes =
        settings.includeVideo && !options?.ignoreSizeLimit && settings.maxVideoSizeMb > 0
          ? settings.maxVideoSizeMb * 1048576
          : 0;

      if (
        maxVideoSizeBytes > 0 &&
        item.type === 'video' &&
        item.sizeBytes > maxVideoSizeBytes
      ) {
        item.status = 'skipped';
        item.skippedReason = 'oversized';
        item.progress = 100;
        item.downloadReady = false;
        item.message = `视频体积 ${(item.sizeBytes / 1048576).toFixed(1)} MB 超过阈值 ${settings.maxVideoSizeMb} MB，已自动跳过（可点右侧单独下载）`;
        item.updatedAt = new Date().toISOString();
        this.refreshJobSummary(job);
        this.schedulePersistState();
        return;
      }

      item.status = 'running';
      item.skippedReason = undefined;
      item.progress = 5;
      item.message = '正在建立抖音 CDN 连接...';
      item.updatedAt = new Date().toISOString();
      this.refreshJobSummary(job);

      let skipOriginalProbe = false;
      let proactiveUsedProbe = false;
      let reactiveRefreshCount = 0;

      // Proactive check: if the queued CDN URL already expired (e.g. overnight 3,000-item queue),
      // refresh it BEFORE hitting CDN with a guaranteed HTTP 403.
      if (settings.includeVideo && hasExpiredItemMediaUrls(item)) {
        item.message = '检测到直链签名已过期，正在自动续签最新直链...';
        item.updatedAt = new Date().toISOString();
        this.refreshJobSummaryThrottled(job);
        const refreshRes = await this.refreshJobItemMediaUrls(
          item,
          settings,
          itemController.signal,
        );
        if (isCancelled()) {
          markItemCancelled();
          return;
        }
        if (refreshRes.refreshed) {
          skipOriginalProbe = refreshRes.refreshedByProbe;
          proactiveUsedProbe = refreshRes.refreshedByProbe;
          if (
            maxVideoSizeBytes > 0 &&
            item.type === 'video' &&
            item.sizeBytes > maxVideoSizeBytes
          ) {
            item.status = 'skipped';
            item.skippedReason = 'oversized';
            item.progress = 100;
            item.downloadReady = false;
            item.message = `视频体积 ${(item.sizeBytes / 1048576).toFixed(1)} MB 超过阈值 ${settings.maxVideoSizeMb} MB，已自动跳过（可点右侧单独下载）`;
            item.updatedAt = new Date().toISOString();
            this.refreshJobSummary(job);
            this.schedulePersistState();
            return;
          }
          item.message = '已自动续签最新直链，开始下载...';
          item.updatedAt = new Date().toISOString();
        }
      }

      let maxAttempts = Math.max(1, settings.retryTimes + 1);
      let lastError = '下载失败';

      const useGdriveDesktop = settings.storageTarget === 'gdrive_desktop';

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (isCancelled()) {
          markItemCancelled();
          return;
        }

        const tempStagingDir = useGdriveDesktop
          ? path.join(
              os.tmpdir(),
              'douyin-gdrive-stage',
              job.jobId,
              `${item.itemId}-a${attempt}`,
            )
          : undefined;
        try {
          if (settings.minFreeDiskGb > 0) {
            const diskProbePath = useGdriveDesktop
              ? os.homedir()
              : path.isAbsolute(settings.downloadPath)
                ? settings.downloadPath
                : process.cwd();
            await waitForSufficientDiskSpace({
              minFreeDiskGb: settings.minFreeDiskGb,
              probePath: diskProbePath,
              signal: itemController.signal,
              onWaiting: (freeBytes, requiredBytes) => {
                if (isCancelled()) return;
                item.message = useGdriveDesktop
                  ? `本地剩余空间仅 ${formatGb(freeBytes)} GB（低于保护阈值 ${formatGb(requiredBytes)} GB），暂停下载等待 Google Drive 同步释放空间...`
                  : `磁盘剩余空间仅 ${formatGb(freeBytes)} GB（低于保护阈值 ${formatGb(requiredBytes)} GB），暂停下载等待空间释放...`;
                item.updatedAt = new Date().toISOString();
                this.refreshJobSummaryThrottled(job);
              },
            });
          }

          if (isCancelled()) {
            markItemCancelled();
            return;
          }

          const result = await downloadAwemeMediaToDisk(
            {
              awemeId: item.awemeId,
              title: item.title,
              author: item.author,
              authorId: item.authorId,
              publishDate: item.publishDate,
              publishTs: 0,
              mediaType: item.type,
              videoUrl: item.mediaUrl,
              videoUri: item.videoUri,
              isNeedSetCookie: item.isNeedSetCookie,
              width: item.width,
              height: item.height,
              sourceWidth: item.sourceWidth,
              sourceHeight: item.sourceHeight,
              imageUrls: item.imageUrls || [],
              coverUrl: item.coverUrl,
              musicUrl: item.musicUrl,
              avatarUrl: item.avatarUrl,
              sizeBytes: item.sizeBytes,
            },
            item.filename,
            item.folderName,
            settings,
            {
              signal: itemController.signal,
              rootDirOverride: tempStagingDir,
              mode: item.mode,
              maxVideoSizeBytes: maxVideoSizeBytes || undefined,
              skipOriginalProbe,
              onProgress: (percent, message) => {
                if (isCancelled()) return;
                item.progress = useGdriveDesktop
                  ? Math.min(90, Math.round(percent * 0.9))
                  : percent;
                item.message = message;
                item.updatedAt = new Date().toISOString();
                this.refreshJobSummaryThrottled(job);
              },
            },
          );

          if (isCancelled()) {
            if (tempStagingDir) {
              fs.rmSync(tempStagingDir, { recursive: true, force: true });
            }
            markItemCancelled();
            return;
          }

          let finalFiles = result.files;
          let remotePaths: string[] | undefined;

          if (useGdriveDesktop) {
            const transferRes = await transferStagedFilesToGdriveDesktop(result.files, {
              mountPath: settings.gdriveMountPath,
              subfolder: settings.gdriveSubfolder,
              stagingRootToClean: tempStagingDir,
              signal: itemController.signal,
              onProgress: (percent, message) => {
                if (isCancelled()) return;
                item.progress = percent;
                item.message = message;
                item.updatedAt = new Date().toISOString();
                this.refreshJobSummaryThrottled(job);
              },
            });
            finalFiles = transferRes.transferredFiles;
            remotePaths = transferRes.remotePaths;
          }

          if (isCancelled()) {
            if (tempStagingDir) {
              fs.rmSync(tempStagingDir, { recursive: true, force: true });
            }
            markItemCancelled();
            return;
          }

          this.itemDiskFiles.set(itemKey, finalFiles);
          this.archiveDiskFiles.set(item.awemeId, finalFiles);

          const savedMeta = finalFiles.map((f) => ({
            kind: f.kind,
            filename: f.filename,
            relativePath: f.relativePath,
            sizeBytes: f.sizeBytes,
          }));

          const relOutputDir = path.relative(process.cwd(), result.outputDir);
          const displayOutputDir =
            relOutputDir && !relOutputDir.startsWith('..')
              ? relOutputDir
              : result.outputDir;

          const gdriveDisplaySub = settings.gdriveSubfolder.trim() || '我的云端硬盘';

          item.sizeBytes = result.totalBytes;
          item.savedFiles = savedMeta;
          item.remotePaths = remotePaths;
          item.downloadReady = finalFiles.length > 0;
          item.status = 'success';
          item.skippedReason = undefined;
          item.progress = 100;
          item.imageCount = item.imageCount ?? item.imageUrls?.length ?? 0;
          // Release ephemeral CDN URL strings once media is persisted to reduce heap footprint
          item.mediaUrl = undefined;
          item.imageUrls = undefined;
          item.coverUrl = undefined;
          item.musicUrl = undefined;
          item.avatarUrl = undefined;
          item.message = useGdriveDesktop
            ? `已写入 ${finalFiles.length} 个文件至 Google Drive（${gdriveDisplaySub}，后台自动流式上传）`
            : `已下载 ${finalFiles.length} 个文件至 ${displayOutputDir}`;
          item.updatedAt = new Date().toISOString();

          this.archive.set(item.awemeId, {
            awemeId: item.awemeId,
            title: item.title,
            author: item.author,
            authorId: item.authorId,
            type: item.type,
            mode: item.mode,
            publishDate: item.publishDate,
            downloadedAt: item.updatedAt,
            quality: item.quality,
            sizeBytes: result.totalBytes,
            filename: item.filename,
            folderName: item.folderName,
            sourceUrl: item.sourceUrl,
            artifacts: item.artifacts,
            savedFiles: savedMeta,
            remotePaths,
            filePresent: true,
          });

          this.refreshJobSummary(job);
          this.schedulePersistState();
          return;
        } catch (err) {
          if (tempStagingDir) {
            fs.rmSync(tempStagingDir, { recursive: true, force: true });
          }
          if (isCancelled()) {
            markItemCancelled();
            return;
          }
          if (err instanceof OversizedVideoError) {
            item.sizeBytes = err.actualSizeBytes;
            item.status = 'skipped';
            item.skippedReason = 'oversized';
            item.progress = 100;
            item.downloadReady = false;
            item.message = `视频实际体积 ${(err.actualSizeBytes / 1048576).toFixed(1)} MB 超过阈值 ${(err.limitBytes / 1048576).toFixed(0)} MB，已自动跳过（可点右侧单独下载）`;
            item.updatedAt = new Date().toISOString();
            this.refreshJobSummary(job);
            this.schedulePersistState();
            return;
          }

          // Reactive auto-refresh when CDN rejects an expired/forbidden URL (HTTP 403/410/401)
          const isAuthOrExpiredStatus =
            err instanceof MediaHttpStatusError &&
            (err.status === 403 || err.status === 410 || err.status === 401);

          if (isAuthOrExpiredStatus && reactiveRefreshCount < 1) {
            reactiveRefreshCount += 1;
            item.message = `CDN 返回 HTTP ${err.status}（直链过期或失效），正在自动刷新该作品最新直链...`;
            item.updatedAt = new Date().toISOString();
            this.refreshJobSummaryThrottled(job);
            const refreshRes = await this.refreshJobItemMediaUrls(
              item,
              settings,
              itemController.signal,
              { skipVideoUriProbe: proactiveUsedProbe },
            );
            if (isCancelled()) {
              markItemCancelled();
              return;
            }
            if (refreshRes.refreshed) {
              skipOriginalProbe = refreshRes.refreshedByProbe;
              // Grant a bonus retry slot so even retryTimes=0 recovers from 403 expiration
              if (attempt >= maxAttempts) {
                maxAttempts = attempt + 1;
              }
              item.retries = attempt;
              item.message = '已刷新最新直链，正在重新下载...';
              item.updatedAt = new Date().toISOString();
              await sleepAbortable(1_200);
              continue;
            }
          }

          lastError = err instanceof Error ? err.message : 'CDN 下载异常';
          if (attempt < maxAttempts && !isCancelled()) {
            const backoffMs =
              err instanceof MediaHttpStatusError &&
              (err.status === 429 || err.status === 403)
                ? 2_500 * attempt
                : 800 * attempt;
            item.retries = attempt;
            item.message = `下载失败（${lastError}），准备第 ${attempt} 次重试...`;
            item.updatedAt = new Date().toISOString();
            await sleepAbortable(backoffMs);
          }
        }
      }

      if (isCancelled()) {
        markItemCancelled();
        return;
      }

      item.status = 'failed';
      item.progress = 0;
      item.downloadReady = false;
      item.message = lastError;
      item.updatedAt = new Date().toISOString();
      this.refreshJobSummary(job);
      this.schedulePersistState();
    } finally {
      jobSignal.removeEventListener('abort', onJobAbort);
      this.itemAbortControllers.delete(itemKey);
    }
  }

  downloadSingleJobItem(jobId: string, itemId: string): BatchJob | undefined {
    this.ensureInitialized();
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    const item = job.items.find((i) => i.itemId === itemId);
    if (!item) return undefined;

    if (item.status === 'running' || item.status === 'pending') {
      return job;
    }

    const itemKey = `${jobId}:${itemId}`;
    this.cancelledJobs.delete(jobId);
    this.cancelledItems.delete(itemKey);

    item.status = 'pending';
    item.skippedReason = undefined;
    item.progress = 0;
    item.downloadReady = false;
    item.ignoreSizeLimit = true;
    item.message = '已排队单独下载（忽略体积阈值）';
    item.updatedAt = new Date().toISOString();
    this.queuePendingItems(job);

    return job;
  }

  cancelJobItem(jobId: string, itemId: string): BatchJob | undefined {
    this.ensureInitialized();
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    const item = job.items.find((i) => i.itemId === itemId);
    if (!item) return undefined;

    if (item.status === 'pending' || item.status === 'running') {
      const itemKey = `${jobId}:${itemId}`;
      this.cancelledItems.add(itemKey);
      this.itemAbortControllers.get(itemKey)?.abort();

      item.status = 'cancelled';
      item.progress = 0;
      item.downloadReady = false;
      item.message = '已手动取消该作品';
      item.updatedAt = new Date().toISOString();

      this.refreshJobSummary(job);
      if (
        job.pending === 0 &&
        job.running === 0
      ) {
        this.finishJob(job);
      }
      this.persistStateNow();
    }

    return job;
  }

  cancelJob(jobId: string): BatchJob | undefined {
    this.ensureInitialized();
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    this.cancelledJobs.add(jobId);
    this.jobAbortControllers.get(jobId)?.abort();
    if (job.status === 'pending' || job.status === 'running' || job.status === 'paused') {
      for (const item of job.items) {
        if (item.status === 'pending' || item.status === 'running') {
          item.status = 'cancelled';
          item.progress = 0;
          item.downloadReady = false;
          item.message = '任务已手动取消';
          item.updatedAt = new Date().toISOString();
        }
      }
      this.refreshJobSummary(job);
      job.status = 'cancelled';
      job.finishedAt = new Date().toISOString();
      this.persistStateNow();
    }
    return job;
  }

  retryFailedItems(jobId: string): BatchJob | undefined {
    this.ensureInitialized();
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    let retried = 0;
    for (const item of job.items) {
      if (item.status === 'failed' || item.status === 'cancelled') {
        this.cancelledItems.delete(`${jobId}:${item.itemId}`);
        item.status = 'pending';
        item.progress = 0;
        item.retries += 1;
        item.message = `第 ${item.retries} 次手动重试排队中`;
        item.updatedAt = new Date().toISOString();
        retried += 1;
      }
    }
    if (retried > 0) this.queuePendingItems(job);
    return job;
  }

  exportJobContent(
    jobId: string,
    format: 'yaml' | 'jsonl' | 'manifest',
  ): { filename: string; contentType: string; body: string } | null {
    this.ensureInitialized();
    const job = this.jobs.get(jobId);
    if (!job) return null;

    if (format === 'yaml') {
      const yaml = generateConfigYaml(job.sourceUrls, {
        ...job.settingsSnapshot,
        cookieString: this.settings.cookieString,
      });
      return {
        filename: `config-${job.jobId}.yml`,
        contentType: 'text/yaml; charset=utf-8',
        body: yaml,
      };
    }

    if (format === 'jsonl') {
      const lines = job.items.map((item) => JSON.stringify(item)).join('\n');
      return {
        filename: `manifest-${job.jobId}.jsonl`,
        contentType: 'application/x-ndjson; charset=utf-8',
        body: `${lines}\n`,
      };
    }

    return {
      filename: `batch-${job.jobId}.json`,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(job, null, 2),
    };
  }
}

export const jobStore = new BatchJobStore();
