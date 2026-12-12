import { CookieField } from './CookieField';
import { EmptyPreview } from './EmptyPreview';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  Film,
  FolderOpen,
  HardDrive,
  Heart,
  Image as ImageIcon,
  SlidersHorizontal,
  ClipboardPaste,
  ChevronDown,
  Link2,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Search,
  Square,
  Trash2,
} from 'lucide-react';
import {
  formatBytes,
  generateCliCommand,
  generateConfigYaml,
} from '../lib/batchRules';
import {
  controlDiscoveryApi,
  getDiscoverySessionApi,
  getGdriveDesktopStatusApi,
  inspectLinksApi,
  startDiscoveryApi,
  testGdriveDesktopDestinationApi,
  type CreatorProfileSummary,
  type DiscoverySessionResponse,
  type GoogleDriveDesktopStatusResponse,
} from '../lib/api';
import { getDesktopBridge } from '../lib/desktop';
import { parseBatchInput } from '../lib/urlParser';
import type {
  BatchSettings,
  DiscoveredWork,
  DownloadMode,
  ParsedLink,
  VideoQuality,
} from '../lib/types';

interface BatchDownloaderViewProps {
  rawInput: string;
  onChangeRawInput: (value: string) => void;
  settings: BatchSettings;
  onChangeSettings: (next: BatchSettings) => void;
  onSubmitBatch: (payload: {
    discoveryId?: string;
    selectedAwemeIds?: string[];
    urls?: string[];
    works?: DiscoveredWork[];
  }) => Promise<void>;
  submitting: boolean;
  onNotify: (message: string) => void;
}

const MODE_OPTIONS: Array<{ id: DownloadMode; label: string }> = [
  { id: 'post', label: '发布作品' },
  { id: 'mix', label: '作品合集' },
  { id: 'like', label: '点赞列表' },
  { id: 'music', label: '音乐原声' },
  { id: 'collect', label: '我的收藏' },
];

const QUALITY_OPTIONS: Array<{ value: VideoQuality; label: string }> = [
  { value: 'highest', label: '最高转码档 (highest)' },
  { value: 'original', label: '探测原始画质 (original)' },
  { value: '1440p', label: '2K 优先 (1440p)' },
  { value: '1080p', label: '全高清 (1080p)' },
  { value: '720p', label: '高清 (720p)' },
  { value: '540p', label: '标清 (540p)' },
  { value: 'lowest', label: '最低省流 (lowest)' },
];

export function BatchDownloaderView({
  rawInput,
  onChangeRawInput,
  settings,
  onChangeSettings,
  onSubmitBatch,
  submitting,
  onNotify,
}: BatchDownloaderViewProps) {
  const [previewQuery, setPreviewQuery] = useState('');
  const [resolvedLinks, setResolvedLinks] = useState<ParsedLink[] | null>(null);
  const [resolving, setResolving] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [changingPause, setChangingPause] = useState(false);
  const [autoDownload, setAutoDownload] = useState(false);
  const activeSession = useRef<string | null>(null);
  const controlVersion = useRef(0);
  const [discoveryId, setDiscoveryId] = useState<string | null>(null);
  const [discoveryProgress, setDiscoveryProgress] =
    useState<DiscoverySessionResponse | null>(null);
  const paused = discovering && discoveryProgress?.status === 'paused';
  const datePaused = paused && Boolean(discoveryProgress?.previewId);
  const [discoveredWorks, setDiscoveredWorks] = useState<DiscoveredWork[]>([]);
  const [previewLimit, setPreviewLimit] = useState(100);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [profiles, setProfiles] = useState<CreatorProfileSummary[]>([]);
  const [discoveryWarnings, setDiscoveryWarnings] = useState<string[]>([]);
  const [needsCookieHint, setNeedsCookieHint] = useState(false);
  const [copiedCli, setCopiedCli] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [gdriveStatus, setGdriveStatus] =
    useState<GoogleDriveDesktopStatusResponse | null>(null);
  const [loadingGdrive, setLoadingGdrive] = useState(false);
  const [testingGdrive, setTestingGdrive] = useState(false);
  const [gdriveTestMsg, setGdriveTestMsg] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  const desktop = useMemo(() => getDesktopBridge(), []);
  const cookieInputRef = useRef<HTMLInputElement | null>(null);

  const refreshGdriveStatus = async () => {
    setLoadingGdrive(true);
    try {
      const res = await getGdriveDesktopStatusApi();
      setGdriveStatus(res);
      if (!settings.gdriveMountPath.trim() && res.mounts.length > 0) {
        onChangeSettings({
          ...settings,
          gdriveMountPath: res.mounts[0].mountPath,
        });
      }
    } catch {
      setGdriveStatus({
        appInstalled: false,
        cloudStorageDir: '',
        mounts: [],
        message: '检测 Google Drive 桌面版状态失败',
      });
    } finally {
      setLoadingGdrive(false);
    }
  };

  useEffect(() => {
    if (
      settings.storageTarget === 'gdrive_desktop' &&
      !gdriveStatus &&
      !loadingGdrive
    ) {
      void refreshGdriveStatus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.storageTarget]);

  const handleTestGdrive = async () => {
    if (!settings.gdriveMountPath.trim()) {
      onNotify('请先选择或填写 Google Drive 挂载目录');
      return;
    }
    setTestingGdrive(true);
    setGdriveTestMsg(null);
    try {
      const res = await testGdriveDesktopDestinationApi({
        gdriveMountPath: settings.gdriveMountPath,
        gdriveSubfolder: settings.gdriveSubfolder,
      });
      if (res.localDisk) {
        setGdriveStatus((prev) =>
          prev ? { ...prev, localDisk: res.localDisk } : prev,
        );
      }
      setGdriveTestMsg({ ok: res.ok, text: res.message });
      onNotify(res.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '检测目录与磁盘空间失败';
      setGdriveTestMsg({ ok: false, text: msg });
      onNotify(msg);
    } finally {
      setTestingGdrive(false);
    }
  };

  const clientParsed = useMemo(() => parseBatchInput(rawInput), [rawInput]);
  const displayedLinks = resolvedLinks ?? clientParsed.links;
  const supportedLinks = useMemo(
    () => displayedLinks.filter((l) => l.supported),
    [displayedLinks],
  );
  const unsupportedLinks = useMemo(
    () => displayedLinks.filter((l) => !l.supported),
    [displayedLinks],
  );
  const hasUserOrCollectionLink = useMemo(
    () =>
      supportedLinks.some(
        (l) => l.type === 'user' || l.type === 'collection' || l.type === 'music',
      ),
    [supportedLinks],
  );

  const selectedWorks = useMemo(
    () => discoveredWorks.filter((w) => selectedIds.has(w.awemeId)),
    [discoveredWorks, selectedIds],
  );

  const previewWorks = useMemo(() => {
    const q = previewQuery.trim().toLowerCase();
    return q ? discoveredWorks.filter((w) =>
      [w.title, w.author, w.awemeId].some((field) => field.toLowerCase().includes(q))) : discoveredWorks;
  }, [discoveredWorks, previewQuery]);

  // Invalidate stale results on edits, archive refills and changes to discovery filters.
  const revision = useRef(0);
  const discoveryKey = JSON.stringify([rawInput, settings.modes, settings.startDate,
    settings.endDate, settings.maxItemsPerMode, settings.videoQuality, settings.downloadPinned, settings.cookieString]);
  useEffect(() => {
    revision.current++;
    setDiscovering(false);
    setChangingPause(false);
    setResolving(false);
    setResolvedLinks(null);
    setDiscoveryId(null);
    setDiscoveryProgress(null);
    setDiscoveredWorks([]);
    setSelectedIds(new Set());
    setProfiles([]);
    setDiscoveryWarnings([]);
    setNeedsCookieHint(false);
    setPreviewQuery('');
    return () => {
      const id = activeSession.current;
      activeSession.current = null;
      if (id) void controlDiscoveryApi(id, 'cancel').catch(() => undefined);
    };
  }, [discoveryKey]);

  const handleInputChange = (val: string) => {
    setResolvedLinks(null);
    onChangeRawInput(val);
  };

  const handleResolveShortLinks = async () => {
    if (!rawInput.trim()) {
      onNotify('请先粘贴至少一条抖音链接或分享口令');
      return;
    }
    const request = revision.current;
    setResolving(true);
    try {
      const res = await inspectLinksApi(rawInput, true);
      if (request !== revision.current) return;
      setResolvedLinks(res.links);
      onNotify(
        `短链识别完成：共 ${res.links.length} 条链接（可用 ${res.supportedCount} 条）`,
      );
    } catch (err) {
      if (request === revision.current) onNotify(err instanceof Error ? err.message : '短链解析失败');
    } finally {
      if (request === revision.current) setResolving(false);
    }
  };

  const toggleDiscoveryPause = async () => {
    const id = activeSession.current;
    if (!id || changingPause) return;
    setChangingPause(true);
    try {
      const { status } = await controlDiscoveryApi(id, paused ? 'resume' : 'pause');
      if (activeSession.current !== id) return;
      controlVersion.current++;
      if (status === 'running' || status === 'paused') {
        setDiscoveryProgress((prev) => prev?.sessionId === id
          ? { ...prev, status, previewId: status === 'paused' ? prev.previewId : undefined,
              stageMessage: status === 'running' ? '正在继续解析…' : prev.stageMessage }
          : prev);
      }
    } catch (err) {
      if (activeSession.current === id) onNotify(err instanceof Error ? err.message : '操作失败，请重试');
    } finally {
      if (activeSession.current === id) setChangingPause(false);
    }
  };

  const cancelDiscovery = async () => {
    const id = activeSession.current;
    if (!id) return;
    // Invalidate the poll first so a late result cannot start a direct download.
    revision.current++;
    activeSession.current = null;
    setDiscovering(false);
    setChangingPause(false);
    setDiscoveryProgress(null);
    try {
      await controlDiscoveryApi(id, 'cancel');
    } catch {
      onNotify('已退出本次解析，未能确认后台是否停止');
    }
  };

  const handleDeepDiscover = async (direct = false) => {
    if (supportedLinks.length === 0) {
      onNotify('请先粘贴有效的抖音主页、视频、图文或合集链接');
      return;
    }
    const request = revision.current;
    const current = () => mountedRef.current && request === revision.current;
    setPreviewQuery('');
    setDiscovering(true);
    setAutoDownload(direct);
    setChangingPause(false);
    setDiscoveryProgress(null);
    setDiscoveryWarnings([]);
    setNeedsCookieHint(false);
    try {
      const urls = direct ? supportedLinks.map((l) => l.resolvedUrl || l.originalUrl) : undefined;
      const initial = await startDiscoveryApi(urls?.join('\n') ?? rawInput, settings);
      if (!current()) {
        void controlDiscoveryApi(initial.sessionId, 'cancel').catch(() => undefined);
        return;
      }
      activeSession.current = initial.sessionId;
      setDiscoveryProgress(initial);

      let latest = initial;
      let previewId: string | undefined;
      let previousWorks = new Set<string>();
      const applyPreview = (res: NonNullable<DiscoverySessionResponse['result']>) => {
        const previous = previousWorks;
        previousWorks = new Set(res.works.map((w) => w.awemeId));
        setDiscoveryId(res.discoveryId);
        setResolvedLinks(res.links);
        setDiscoveredWorks(res.works);
        if (!previewId) setPreviewLimit(100);
        setProfiles(res.profiles);
        setDiscoveryWarnings(res.warnings);
        setNeedsCookieHint(res.requiresCookie);
        setSelectedIds((currentSelection) => new Set(res.works
          .filter((w) => previous.has(w.awemeId) ? currentSelection.has(w.awemeId) : !w.actionDateUncertain)
          .map((w) => w.awemeId)));
      };
      let failedPolls = 0;
      while ((latest.status === 'running' || latest.status === 'paused') && current()) {
        await new Promise((r) => setTimeout(r, latest.status === 'paused' ? 1500 : 400));
        if (!current()) return;
        const version = controlVersion.current;
        try {
          latest = await getDiscoverySessionApi(initial.sessionId, previewId);
          failedPolls = 0;
        } catch (err) {
          if (!current()) return;
          if (++failedPolls >= 3) throw err;
          continue;
        }
        if (!current()) return;
        // A poll started before a pause/resume acknowledgement may be stale.
        if (version !== controlVersion.current && (latest.status === 'running' || latest.status === 'paused')) continue;
        if (latest.status === 'paused' && latest.previewId && latest.result && latest.previewId !== previewId) {
          applyPreview(latest.result);
          previewId = latest.previewId;
          // A partial result needs an explicit download choice, even for direct mode.
          setAutoDownload(false);
          onNotify(latest.stageMessage);
        }
        setDiscoveryProgress(latest);
      }

      if (!current()) return;
      activeSession.current = null;
      setDiscovering(false);
      if (latest.status === 'cancelled') return;

      if (latest.status === 'error') {
        throw new Error(latest.error || '作品列表解析失败');
      }

      const res = latest.result;
      if (!res) {
        throw new Error('解析会话已结束但未返回结果，请重试');
      }

      applyPreview(res);
      if (direct && !previewId && res.works.some((w) => !w.actionDateUncertain)) {
        await onSubmitBatch({ discoveryId: res.discoveryId, urls });
        return;
      }
      if (direct && !previewId && res.works.length > 0) {
        onNotify('无法确定作品的操作日期，请在预览中手动勾选');
        return;
      }

      const videos = res.works.filter((w) => w.type === 'video').length;
      const galleries = res.works.filter((w) => w.type === 'gallery').length;
      if (res.works.length > 0) {
        onNotify(
          `解析完成：共获取到 ${res.works.length} 个作品（${videos} 个视频 · ${galleries} 个图文）`,
        );
      } else if (res.warnings.length > 0) {
        onNotify(res.warnings[0]);
      } else {
        onNotify('未解析到可下载作品，请检查链接或 Cookie 状态');
      }
    } catch (err) {
      if (current()) {
        const id = activeSession.current;
        activeSession.current = null;
        if (id) void controlDiscoveryApi(id, 'cancel').catch(() => undefined);
        onNotify(err instanceof Error ? err.message : '作品列表解析失败');
      }
    } finally {
      if (current()) {
        setDiscovering(false);
      }
    }
  };

  const handleRemoveLink = (targetOriginalUrl: string) => {
    const remaining = displayedLinks
      .filter((l) => l.originalUrl !== targetOriginalUrl)
      .map((l) => l.originalUrl);
    setResolvedLinks(null);
    onChangeRawInput(remaining.join('\n'));
  };

  const toggleMode = (mode: DownloadMode) => {
    const exists = settings.modes.includes(mode);
    const nextModes = exists
      ? settings.modes.filter((m) => m !== mode)
      : [...settings.modes, mode];
    if (nextModes.length === 0) return;
    onChangeSettings({ ...settings, modes: nextModes });
  };

  const toggleWorkSelect = (awemeId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(awemeId)) next.delete(awemeId);
      else next.add(awemeId);
      return next;
    });
  };

  const selectByType = (kind: 'all' | 'video' | 'gallery' | 'none') => {
    if (kind === 'none') {
      setSelectedIds(new Set());
      return;
    }
    if (kind === 'all') {
      setSelectedIds(new Set(discoveredWorks.map((w) => w.awemeId)));
      return;
    }
    setSelectedIds(
      new Set(discoveredWorks.filter((w) => w.type === kind).map((w) => w.awemeId)),
    );
  };

  const handleExportYaml = () => {
    const yaml = generateConfigYaml(
      supportedLinks.map((l) => l.resolvedUrl || l.originalUrl),
      settings,
    );
    const blob = new Blob([yaml], { type: 'text/yaml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'config.yml';
    a.click();
    URL.revokeObjectURL(url);
    onNotify('已导出 config.yml，不含 Cookie 和代理地址');
  };

  const handleCopyCli = async () => {
    const cmd = generateCliCommand(
      supportedLinks.map((l) => l.resolvedUrl || l.originalUrl),
      settings,
    );
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCli(true);
      onNotify('已复制 CLI 批量下载命令');
      setTimeout(() => setCopiedCli(false), 1800);
    } catch {
      onNotify('浏览器未授予剪贴板权限，请手动导出 config.yml');
    }
  };

  const handleStartDownload = async () => {
    if (
      settings.storageTarget === 'gdrive_desktop' &&
      !settings.gdriveMountPath.trim()
    ) {
      onNotify('请先选择 Google Drive 桌面版挂载目录（或切换到本地磁盘）');
      return;
    }
    if (discoveredWorks.length > 0) {
      if (selectedWorks.length === 0) {
        onNotify('请至少勾选一个已解析的作品后再开始下载');
        return;
      }
      if (datePaused) {
        // Keep the cached snapshot but release the live browser and stop polling.
        void cancelDiscovery();
      }
      if (discoveryId) {
        await onSubmitBatch({
          discoveryId,
          selectedAwemeIds: Array.from(selectedIds),
        });
      } else {
        await onSubmitBatch({ works: selectedWorks });
      }
      return;
    }

    if (supportedLinks.length === 0) {
      onNotify('请先粘贴有效的抖音链接');
      return;
    }
    await handleDeepDiscover(true);
  };

  const hasActivityList = settings.modes.some((mode) => mode === 'like' || mode === 'collect') ||
    supportedLinks.some((link) => /[?&]showTab=(like|favorite_collection)(&|$)/i.test(link.resolvedUrl || link.originalUrl));
  const showActivityDate = Boolean((settings.startDate || settings.endDate) &&
    discoveredWorks.some((work) => work.mode === 'like' || work.mode === 'collect'));
  const dateError = Boolean(settings.startDate && settings.endDate && settings.startDate > settings.endDate);
  const noArtifacts = ![settings.includeVideo, settings.includeCover, settings.includeMusic,
    settings.includeAvatar, settings.includeJson].some(Boolean);
  const busy = submitting || discovering || resolving;
  const videoCount = discoveredWorks.filter((w) => w.type === 'video').length;
  const galleryCount = discoveredWorks.filter((w) => w.type === 'gallery').length;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">新建下载任务</h1>
        <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
          支持视频、图文、主页、合集和音乐链接，可混合粘贴分享文案。
        </p>
      </div>
      <div className="studio-grid grid gap-5 items-start">
        <div className="min-w-0 space-y-5">
          <section className="bg-white dark:bg-[#111622] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <label
                htmlFor="batch-links-textarea"
                className="flex items-center gap-2 font-semibold"
              >
                <Link2 className="text-rose-600 dark:text-rose-400" size={18} aria-hidden="true" /> 作品链接
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="inline-flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                  onClick={async () => {
                    try {
                      const value = await navigator.clipboard.readText();
                      if (value.trim()) handleInputChange([rawInput, value].filter(Boolean).join('\n'));
                      else onNotify('剪贴板为空');
                    } catch { onNotify('无法读取剪贴板，请直接粘贴到输入框'); }
                  }}>
                  <ClipboardPaste size={14} aria-hidden="true" /> 粘贴
                </button>
                <button
                  type="button"
                  onClick={() => {
                    handleInputChange('https://www.douyin.com/user/self?showTab=like');
                    onChangeSettings({ ...settings, modes: ['like'] });
                    if (!settings.cookieString.trim()) {
                      cookieInputRef.current?.focus();
                      onNotify('已填入「我的喜欢」并切至点赞列表，请先在下载设置中粘贴登录态 Cookie');
                    } else {
                      onNotify('已填入「我的喜欢」并切至点赞列表模式，点击下方按钮即可解析');
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800/80 bg-rose-50/60 dark:bg-rose-950/30 hover:bg-rose-100/70 dark:hover:bg-rose-950/60 transition-colors whitespace-nowrap shrink-0"
                >
                  <Heart className="w-3.5 h-3.5" aria-hidden="true" />
                  我的喜欢
                </button>
                <button
                  type="button"
                  onClick={handleResolveShortLinks}
                  disabled={busy || !rawInput.trim()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  {resolving ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  解析短链
                </button>
                {rawInput && (
                  <button
                    type="button"
                    onClick={() => handleInputChange('')}
                    className="px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-500 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400 transition-colors whitespace-nowrap shrink-0"
                  >
                    清空
                  </button>
                )}
              </div>
            </div>

            <textarea
              id="batch-links-textarea"
              rows={5}
              value={rawInput}
              onChange={(e) => handleInputChange(e.target.value)}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !busy && !dateError && supportedLinks.length) {
                  event.preventDefault();
                  void handleDeepDiscover();
                }
              }}
              placeholder={'粘贴抖音链接或分享文案，多个链接可换行输入\n\n例如 https://v.douyin.com/…'}
              className="block w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B0F17] p-4 text-sm leading-6 placeholder:text-slate-500 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/20 resize-y"
            />

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                <span>已识别 {displayedLinks.length} 条</span>
                <span aria-hidden="true">·</span>
                <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                  可解析 {supportedLinks.length} 条
                </span>
                {unsupportedLinks.length > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-amber-700 dark:text-amber-400 font-medium">
                      已拦截 {unsupportedLinks.length} 条
                    </span>
                  </>
                )}
              </div>

              <span className="text-xs text-slate-500 dark:text-slate-400">
                {clientParsed.duplicatesRemoved ? `已去重 ${clientParsed.duplicatesRemoved} 条` : '⌘ / Ctrl + Enter 解析'}
              </span>
            </div>
            {hasActivityList && (settings.startDate || settings.endDate) && !dateError && (
              <p className="text-xs text-slate-600 dark:text-slate-400">
                优先按点赞或收藏时间筛选，缺失时按发布日期（北京时间） · {settings.startDate || '不限'} 至 {settings.endDate || '不限'}
              </p>
            )}
            {(dateError || noArtifacts) && (
              <p role="alert" className="text-rose-700 dark:text-rose-300 text-sm">
                {dateError ? '起始日期不能晚于截止日期' : '请至少选择一项下载内容'}
              </p>
            )}
            {discovering ? (
              <div className="grid grid-cols-2 gap-3">
                <button type="button" onClick={toggleDiscoveryPause}
                  disabled={!discoveryProgress || changingPause}
                  className="inline-flex items-center justify-center gap-2 h-11 rounded-xl bg-rose-600 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-60">
                  {!discoveryProgress || changingPause ? <Loader2 size={17} className="animate-spin" />
                    : paused ? <Play size={17} /> : <Pause size={17} />}
                  {!discoveryProgress ? '正在启动…' : changingPause ? (paused ? '正在继续…' : '正在暂停…')
                    : paused ? '继续解析' : '暂停解析'}
                </button>
                {datePaused ? (
                  <button type="button" onClick={handleStartDownload}
                    disabled={changingPause || submitting || noArtifacts || !selectedWorks.length}
                    className="inline-flex items-center justify-center gap-2 h-11 rounded-xl bg-slate-900 dark:bg-slate-700 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60">
                    <Download size={17} /> 下载已选 ({selectedWorks.length})
                  </button>
                ) : (
                  <button type="button" onClick={cancelDiscovery} disabled={!discoveryProgress}
                    className="inline-flex items-center justify-center gap-2 h-11 rounded-xl border border-slate-300 dark:border-slate-700 text-sm font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60">
                    <Square size={15} /> 取消解析
                  </button>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                <button type="button" disabled={busy || dateError || !supportedLinks.length}
                  onClick={() => void handleDeepDiscover()}
                  className="inline-flex justify-center items-center gap-2 h-11 text-sm font-semibold border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 rounded-xl disabled:opacity-60">
                  <Search size={17} /> 解析预览
                </button>
                <button type="button" disabled={busy || dateError || noArtifacts ||
                  (discoveredWorks.length ? !selectedWorks.length : !supportedLinks.length)}
                  onClick={handleStartDownload}
                  className="inline-flex justify-center items-center gap-2 h-11 text-sm font-semibold bg-rose-600 text-white hover:bg-rose-700 rounded-xl disabled:bg-rose-700/75 dark:disabled:bg-rose-800">
                  {submitting ? <Loader2 size={17} className="animate-spin" /> : <Download size={17} />}
                  {submitting ? '提交中…' : discoveredWorks.length ? `下载已选 (${selectedWorks.length})` : '直接下载'}
                </button>
              </div>
            )}

            {discovering && discoveryProgress && (
              <div className="rounded-lg border border-slate-200 dark:border-slate-700/80 bg-slate-50/80 dark:bg-[#0B0F17] px-3.5 py-2.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span role="status" className="font-medium text-slate-800 dark:text-slate-200 tabular-nums">
                    {datePaused ? discoveryProgress.stageMessage :
                      paused ? `解析已暂停，已获取 ${discoveryProgress.discoveredCount} 个作品` : discoveryProgress.stageMessage}
                  </span>
                  <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                    视频 {discoveryProgress.videoCount} · 图文{' '}
                    {discoveryProgress.galleryCount}
                    {discoveryProgress.pagesFetched > 0
                      ? ` · 第 ${discoveryProgress.pagesFetched} 页`
                      : ''}
                    {discoveryProgress.expectedTotal &&
                    discoveryProgress.expectedTotal > 0
                      ? ` · ${Math.min(
                          100,
                          Math.round(
                            (discoveryProgress.discoveredCount /
                              discoveryProgress.expectedTotal) *
                              100,
                          ),
                        )}%`
                      : ''}
                  </span>
                </div>
                <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                  {discoveryProgress.expectedTotal &&
                  discoveryProgress.expectedTotal > 0 ? (
                    <div
                      className={`h-full transition-all duration-300 ${paused ? 'bg-amber-500' : 'bg-rose-600'}`}
                      style={{
                        width: `${Math.min(
                          100,
                          Math.max(
                            4,
                            Math.round(
                              (discoveryProgress.discoveredCount /
                                discoveryProgress.expectedTotal) *
                                100,
                            ),
                          ),
                        )}%`,
                      }}
                    />
                  ) : (
                    <div className={`h-full w-1/3 rounded-full ${paused ? 'bg-amber-500' : 'bg-rose-600/80 animate-pulse'}`} />
                  )}
                </div>
                {datePaused ? (
                  <div className="flex items-center justify-between gap-3 text-xs">
                    <p className="text-slate-600 dark:text-slate-400">
                      {discoveredWorks.length ? '后面可能还有符合条件的作品。下载已选将结束本次解析。' : '暂未找到符合条件的作品，可以从下一页继续查找。'}
                    </p>
                    <button type="button" onClick={cancelDiscovery} disabled={changingPause}
                      className="shrink-0 font-semibold underline underline-offset-4">结束解析</button>
                  </div>
                ) : (paused || autoDownload) && (
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    {paused && '进度已保留。刷新页面或修改解析条件会丢失本次进度。'}
                    {autoDownload && '解析完成后将自动开始下载。'}
                  </p>
                )}
              </div>
            )}

            {displayedLinks.length > 0 && (
              <div className="border-t border-slate-200 dark:border-slate-800 pt-3 overflow-auto max-h-52">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                      <th className="py-2 pr-3 font-medium">链接类型</th>
                      <th className="py-2 px-3 font-medium">目标 ID / 链接</th>
                      <th className="py-2 px-3 font-medium">状态</th>
                      <th className="py-2 pl-2 text-right font-medium">移除</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 text-xs">
                    {displayedLinks.map((item) => (
                      <tr key={item.originalUrl}>
                        <td className="py-2 pr-3 whitespace-nowrap font-medium text-slate-800 dark:text-slate-200">
                          {item.label}
                        </td>
                        <td className="py-2 px-3 max-w-[280px]">
                          <div className="font-mono text-slate-700 dark:text-slate-300 truncate">
                            {item.targetId || item.originalUrl}
                          </div>
                          {item.reason && (
                            <div className="text-[11px] text-amber-700 dark:text-amber-400 mt-0.5">
                              {item.reason}
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          {item.supported ? (
                            <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                              就绪
                            </span>
                          ) : (
                            <span className="text-rose-600 dark:text-rose-400 font-medium">
                              不支持
                            </span>
                          )}
                        </td>
                        <td className="py-2 pl-2 text-right">
                          <button
                            type="button"
                            onClick={() => handleRemoveLink(item.originalUrl)}
                            aria-label={`移除链接 ${item.targetId || item.originalUrl}`}
                            className="p-1 rounded text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {!profiles.length && !discoveryWarnings.length && !discoveredWorks.length && (
            <EmptyPreview discovering={discovering} paused={paused} />
          )}
          {(profiles.length > 0 || discoveryWarnings.length > 0 || discoveredWorks.length > 0) && (
            <section className="bg-white dark:bg-[#111622] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    作品预览 · 已选 {selectedWorks.length} / {discoveredWorks.length}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
                    {profiles.length > 0
                      ? profiles
                          .map(
                            (p) =>
                              `博主「${p.nickname}」（主页共 ${p.awemeCount} 作品 / ${p.favoritingCount} 喜欢）`,
                          )
                          .join(' · ')
                      : '选择需要下载的作品'}
                  </p>
                </div>

                {discoveredWorks.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <button
                      type="button"
                      onClick={() => selectByType('all')}
                      className="px-2.5 py-1 rounded-md bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 whitespace-nowrap"
                    >
                      全选 ({discoveredWorks.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => selectByType('video')}
                      className="px-2.5 py-1 rounded-md bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 whitespace-nowrap"
                    >
                      仅视频 ({videoCount})
                    </button>
                    <button
                      type="button"
                      onClick={() => selectByType('gallery')}
                      className="px-2.5 py-1 rounded-md bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 whitespace-nowrap"
                    >
                      仅图文 ({galleryCount})
                    </button>
                    <button
                      type="button"
                      onClick={() => selectByType('none')}
                      className="px-2.5 py-1 rounded-md text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 whitespace-nowrap"
                    >
                      清空勾选
                    </button>
                  </div>
                )}
              </div>

              {discoveredWorks.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <input type="search" placeholder="搜索标题、作者或作品 ID" aria-label="搜索解析结果"
                    className="flex-1 min-w-0 border rounded-lg border-slate-200 dark:border-slate-700 px-3 py-2"
                    value={previewQuery} onChange={(e) => { setPreviewQuery(e.target.value); setPreviewLimit(100); }} />
                  {previewQuery && (
                    <button type="button" className="text-rose-700 dark:text-rose-300" disabled={!previewWorks.length}
                      onClick={() => setSelectedIds(new Set(previewWorks.map((w) => w.awemeId)))}>
                      仅选匹配项 ({previewWorks.length})
                    </button>
                  )}
                </div>
              )}
              {discoveryWarnings.length > 0 && (
                <div className="rounded-lg border border-amber-200 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/30 p-3.5 space-y-2">
                  {discoveryWarnings.map((warn, i) => (
                    <div key={i} className="flex items-start gap-2 text-xs text-amber-900 dark:text-amber-200 leading-relaxed">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                      <span>{warn}</span>
                    </div>
                  ))}
                  {needsCookieHint && (
                    <button
                      type="button"
                      onClick={() => cookieInputRef.current?.focus()}
                      className="ml-6 text-xs font-semibold text-rose-700 dark:text-rose-400 underline underline-offset-4"
                    >
                      立即填写抖音 Cookie →
                    </button>
                  )}
                </div>
              )}

              {discoveredWorks.length > 0 && (
                <div className="overflow-x-auto max-h-[420px] overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-lg">
                  <table className="w-full text-left border-collapse">
                    <thead className="sticky top-0 bg-slate-50 dark:bg-[#0D121D] border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 z-10">
                      <tr>
                        <th className="py-2.5 px-3 w-8 font-medium">选</th>
                        <th className="py-2.5 px-3 font-medium">封面与作品标题</th>
                        <th className="py-2.5 px-3 font-medium whitespace-nowrap">类型</th>
                        <th className="py-2.5 px-3 font-medium text-right whitespace-nowrap">
                          {showActivityDate ? '操作日期 / 发布日期' : '发布日期'}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 text-xs">
                      {previewWorks.slice(0, previewLimit).map((work) => {
                        const checked = selectedIds.has(work.awemeId);
                        return (
                          <tr
                            key={work.awemeId}
                            className="hover:bg-slate-50/70 dark:hover:bg-slate-800/30"
                          >
                            <td className="py-2.5 px-3 align-middle">
                              <input
                                type="checkbox"
                                checked={checked}
                                aria-label={`选择作品 ${work.title}`}
                                onChange={() => toggleWorkSelect(work.awemeId)}
                                className="w-4 h-4 rounded accent-rose-600 cursor-pointer"
                              />
                            </td>
                            <td className="py-2.5 px-3 max-w-[340px]">
                              <div className="flex items-center gap-3">
                                {work.coverUrl ? (
                                  <img
                                    src={`/api/media-proxy?url=${encodeURIComponent(work.coverUrl)}`}
                                    alt={work.title}
                                    loading="lazy"
                                    referrerPolicy="no-referrer"
                                    className="w-10 h-10 rounded object-cover bg-slate-100 dark:bg-slate-800 shrink-0"
                                  />
                                ) : (
                                  <div className="w-10 h-10 rounded bg-slate-100 dark:bg-slate-800 flex items-center justify-center shrink-0 text-slate-400">
                                    {work.type === 'gallery' ? (
                                      <ImageIcon className="w-4 h-4" aria-hidden="true" />
                                    ) : (
                                      <Film className="w-4 h-4" aria-hidden="true" />
                                    )}
                                  </div>
                                )}
                                <div className="min-w-0">
                                  <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
                                    {work.title}
                                  </div>
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5 tabular-nums">
                                    {work.author} · ID {work.awemeId}
                                    {work.width && work.height ? ` · ${work.width}×${work.height}` : ''}
                                    {work.sourceWidth &&
                                    work.sourceHeight &&
                                    work.width &&
                                    work.height &&
                                    work.sourceWidth * work.sourceHeight > work.width * work.height
                                      ? ` (源 ${work.sourceWidth}×${work.sourceHeight})`
                                      : ''}
                                    {work.sizeBytes > 0 && ` · ${formatBytes(work.sizeBytes)}`}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap text-slate-700 dark:text-slate-300">
                              {work.type === 'gallery'
                                ? `图文 (${work.imageUrls.length} 张)`
                                : '无水印视频'}
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap text-right font-mono tabular-nums text-slate-500 dark:text-slate-400">
                              {showActivityDate && (work.mode === 'like' || work.mode === 'collect') && (
                                <div className={work.actionDateUncertain ? 'text-amber-700 dark:text-amber-400' : 'text-slate-800 dark:text-slate-200'}>
                                  {work.filteredByPublishDate ? '按发布日期筛选' :
                                    `${work.mode === 'like' ? '点赞' : '收藏'} ${work.actionDateUncertain ? '时间待确认' : work.actionDate || '在范围内'}`}
                                </div>
                              )}
                              {work.publishDate}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  {previewWorks.length > previewLimit && (
                    <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-slate-50/90 dark:bg-[#0D121D] border-t border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400">
                      <span className="tabular-nums">
                        当前预览前 {previewLimit} / {previewWorks.length} 条（全选与下载作用于全部已勾选的 {selectedWorks.length} 条）
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setPreviewLimit((n) => n + 200)}
                          className="px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111622] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          加载更多 (+200)
                        </button>
                        <button
                          type="button"
                          onClick={() => setPreviewLimit(discoveredWorks.length)}
                          className="px-2.5 py-1 rounded-md text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
                        >
                          显示全部
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}
        </div>

        <section className="min-w-0 bg-white dark:bg-[#111622] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <h2 className="flex items-center gap-2 font-semibold">
            <SlidersHorizontal size={18} className="text-rose-600 dark:text-rose-400" aria-hidden="true" />
            下载设置
          </h2>
          <CookieField id="inline-cookie-textarea" inputRef={cookieInputRef} value={settings.cookieString}
            onChange={(cookieString) => onChangeSettings({ ...settings, cookieString })}
            recommended={hasUserOrCollectionLink} />

          <div className="space-y-2 border-t border-slate-200 dark:border-slate-800 pt-4">
            <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              主页内容 · 可多选
            </span>
            <div className="flex flex-wrap gap-1.5">
              {MODE_OPTIONS.map((mode) => {
                const active = settings.modes.includes(mode.id);
                return (
                  <button
                    key={mode.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleMode(mode.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-slate-900 text-white dark:bg-rose-600 dark:text-white'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                    }`}
                  >
                    {mode.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor="video-quality-select"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                视频画质偏好
              </label>
              <select
                id="video-quality-select"
                value={settings.videoQuality}
                onChange={(e) =>
                  onChangeSettings({
                    ...settings,
                    videoQuality: e.target.value as VideoQuality,
                  })
                }
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:border-rose-500 focus:outline-none"
              >
                {QUALITY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="max-items-input"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                数量上限（0 为全部）
              </label>
              <input
                id="max-items-input"
                type="number"
                min={0}
                max={1000}
                value={settings.maxItemsPerMode}
                onChange={(e) =>
                  onChangeSettings({
                    ...settings,
                    maxItemsPerMode: Math.max(0, Number(e.target.value) || 0),
                  })
                }
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-3 py-2 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:border-rose-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-2">
            <span className="block text-xs font-medium text-slate-700 dark:text-slate-300">
              下载内容
            </span>
            <div className="grid grid-cols-2 gap-2 text-xs text-slate-700 dark:text-slate-300">
              {(
                [
                  ['includeVideo', '视频 / 图集原图'],
                  ['includeCover', '高清封面'],
                  ['includeMusic', '背景音乐'],
                  ['includeAvatar', '作者头像'],
                  ['includeJson', '元数据 JSON'],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex items-center gap-2 cursor-pointer py-1">
                  <input
                    type="checkbox"
                    checked={settings[key]}
                    onChange={(e) =>
                      onChangeSettings({ ...settings, [key]: e.target.checked })
                    }
                    className="w-3.5 h-3.5 rounded accent-rose-600"
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                保存位置
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                aria-pressed={settings.storageTarget !== 'gdrive_desktop'}
                onClick={() =>
                  onChangeSettings({ ...settings, storageTarget: 'local' })
                }
                className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border transition-colors ${
                  settings.storageTarget !== 'gdrive_desktop'
                    ? 'bg-slate-900 text-white border-slate-900 dark:bg-rose-600 dark:border-rose-600 dark:text-white'
                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 dark:bg-[#0B0F17] dark:text-slate-300 dark:border-slate-700'
                }`}
              >
                <HardDrive className="w-3.5 h-3.5" aria-hidden="true" />
                本地磁盘
              </button>
              <button
                type="button"
                aria-pressed={settings.storageTarget === 'gdrive_desktop'}
                onClick={() =>
                  onChangeSettings({ ...settings, storageTarget: 'gdrive_desktop' })
                }
                className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border transition-colors ${
                  settings.storageTarget === 'gdrive_desktop'
                    ? 'bg-slate-900 text-white border-slate-900 dark:bg-rose-600 dark:border-rose-600 dark:text-white'
                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 dark:bg-[#0B0F17] dark:text-slate-300 dark:border-slate-700'
                }`}
              >
                <Cloud className="w-3.5 h-3.5" aria-hidden="true" />
                Google Drive
              </button>
            </div>

            {settings.storageTarget === 'local' && (
              <div className="flex items-center gap-2">
                <input className="flex-1 min-w-0 h-9 rounded-lg px-3 border border-slate-200 dark:border-slate-700 text-xs"
                  value={settings.downloadPath} aria-label="下载目录" placeholder="./Downloaded/"
                  onChange={(e) => onChangeSettings({ ...settings, downloadPath: e.target.value })} />
                {desktop && <button type="button" className="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800" aria-label="选择目录"
                  onClick={async () => {
                    const downloadPath = await desktop.selectDownloadDirectory(settings.downloadPath);
                    if (downloadPath) onChangeSettings({ ...settings, downloadPath });
                  }}><FolderOpen size={16} /></button>}
              </div>
            )}
            {settings.storageTarget === 'gdrive_desktop' && (
              <div className="rounded-lg border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-[#0B0F17] p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span
                    className={
                      gdriveStatus && gdriveStatus.mounts.length > 0
                        ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                        : 'text-amber-700 dark:text-amber-400 font-medium'
                    }
                  >
                    {loadingGdrive
                      ? '正在扫描本机 Google Drive 挂载目录...'
                      : gdriveStatus?.message || '点击重新扫描检测 Google Drive 桌面版'}
                  </span>
                  <div className="flex items-center gap-2.5 shrink-0">
                    {gdriveStatus?.localDisk && (
                      <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        本机剩余 {(gdriveStatus.localDisk.freeBytes / 1073741824).toFixed(1)} GB
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => void refreshGdriveStatus()}
                      disabled={loadingGdrive}
                      className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${loadingGdrive ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      重新扫描
                    </button>
                  </div>
                </div>

                {!loadingGdrive && gdriveStatus && gdriveStatus.mounts.length === 0 && (
                  <div className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed space-y-1">
                    <div>
                      使用 Google 官方桌面客户端登录即可，完全免 OAuth 开发者认证：
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <a
                        href="https://www.google.com/drive/download/"
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-rose-600 hover:text-rose-700 dark:text-rose-400 font-medium underline underline-offset-2"
                      >
                        下载 Google Drive for Desktop
                        <ExternalLink className="w-3 h-3" aria-hidden="true" />
                      </a>
                      <span>· 保持默认「流式传输文件」模式</span>
                    </div>
                  </div>
                )}

                {gdriveStatus && gdriveStatus.mounts.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      已检测到云盘：
                    </span>
                    {gdriveStatus.mounts.map((m) => {
                      const active = settings.gdriveMountPath === m.mountPath;
                      return (
                        <button
                          key={m.mountPath}
                          type="button"
                          onClick={() => {
                            setGdriveTestMsg(null);
                            onChangeSettings({
                              ...settings,
                              gdriveMountPath: m.mountPath,
                            });
                          }}
                          className={`px-2 py-0.5 rounded border text-[11px] font-mono transition-colors ${
                            active
                              ? 'bg-rose-600 text-white border-rose-600'
                              : 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-rose-500'
                          }`}
                        >
                          {m.account} · {m.driveFolderName}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <label
                      htmlFor="gdrive-mount-input"
                      className="text-slate-600 dark:text-slate-400"
                    >
                      Google Drive 挂载目录
                    </label>
                    {desktop && (
                      <div className="flex items-center gap-2.5">
                        <button
                          type="button"
                          onClick={async () => {
                            const chosen = await desktop.selectDownloadDirectory(
                              settings.gdriveMountPath.trim() ||
                                gdriveStatus?.cloudStorageDir ||
                                undefined,
                            );
                            if (chosen) {
                              setGdriveTestMsg(null);
                              onChangeSettings({
                                ...settings,
                                gdriveMountPath: chosen,
                              });
                              onNotify(`已选择 Google Drive 目录：${chosen}`);
                            }
                          }}
                          className="text-rose-600 hover:text-rose-700 dark:text-rose-400 font-medium"
                        >
                          选择目录
                        </button>
                        {settings.gdriveMountPath.trim() && (
                          <button
                            type="button"
                            onClick={async () => {
                              const sub = settings.gdriveSubfolder
                                .trim()
                                .replace(/^\/+|\/+$/g, '');
                              const target = sub
                                ? `${settings.gdriveMountPath.replace(/\/+$/, '')}/${sub}`
                                : settings.gdriveMountPath;
                              const res = await desktop.openDownloadsFolder(target);
                              if (!res.ok) onNotify('打开 Google Drive 目录失败');
                            }}
                            className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"
                          >
                            <FolderOpen className="w-3 h-3" aria-hidden="true" />
                            访达打开
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  <input
                    id="gdrive-mount-input"
                    type="text"
                    value={settings.gdriveMountPath}
                    onChange={(e) => {
                      setGdriveTestMsg(null);
                      onChangeSettings({
                        ...settings,
                        gdriveMountPath: e.target.value,
                      });
                    }}
                    placeholder="/Users/你的用户名/Library/CloudStorage/GoogleDrive-xxx/我的云端硬盘"
                    aria-label="Google Drive 挂载目录"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111622] px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-rose-500 focus:outline-none"
                  />
                </div>

                <div className="flex items-center gap-2">
                  <input
                    id="gdrive-subfolder-input"
                    type="text"
                    value={settings.gdriveSubfolder}
                    onChange={(e) => {
                      setGdriveTestMsg(null);
                      onChangeSettings({
                        ...settings,
                        gdriveSubfolder: e.target.value,
                      });
                    }}
                    placeholder="DouyinBackup（云盘内子文件夹，可留空）"
                    aria-label="Google Drive 云盘子文件夹"
                    className="flex-1 min-w-0 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111622] px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-rose-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handleTestGdrive()}
                    disabled={testingGdrive || !settings.gdriveMountPath.trim()}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111622] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {testingGdrive && (
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                    )}
                    检测目录与空间
                  </button>
                </div>

                {gdriveTestMsg && (
                  <p
                    className={`text-[11px] leading-relaxed ${
                      gdriveTestMsg.ok
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-rose-600 dark:text-rose-400'
                    }`}
                  >
                    {gdriveTestMsg.text}
                  </p>
                )}

                <div className="flex items-center justify-between gap-3 pt-0.5">
                  <label
                    htmlFor="min-free-disk-input"
                    className="text-xs text-slate-700 dark:text-slate-300"
                  >
                    本地剩余空间保护阈值（低于此值自动暂停等 Google Drive 同步释放，0 = 关闭）
                  </label>
                  <div className="inline-flex items-center gap-1 shrink-0">
                    <input
                      id="min-free-disk-input"
                      type="number"
                      min={0}
                      max={200}
                      step={1}
                      value={settings.minFreeDiskGb}
                      onChange={(e) =>
                        onChangeSettings({
                          ...settings,
                          minFreeDiskGb: Math.max(0, Number(e.target.value) || 0),
                        })
                      }
                      className="w-16 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111622] px-2 py-1 text-xs font-mono tabular-nums text-right text-slate-900 dark:text-slate-100 focus:border-rose-500 focus:outline-none"
                    />
                    <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                      GB
                    </span>
                  </div>
                </div>

                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  写入机制：单个作品先完整下到临时区再移入 Google Drive（避免半成品上传），客户端后台流式传完后会自动回收本地缓存空间。
                </p>
              </div>
            )}
          </div>

          <details className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-4">
            <summary className="flex items-center gap-2 text-sm font-medium">日期、体积与并发
              <span className="ml-auto text-xs text-slate-500 dark:text-slate-400">
                {settings.startDate || settings.endDate ? '已设日期 · ' : ''}{settings.concurrency} 路并发
              </span>
              <ChevronDown size={16} />
            </summary>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              喜欢和收藏优先使用操作时间，缺失时按发布日期筛选。连续两页不符合日期条件时，可继续解析或下载已选作品。
            </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor="start-date-input"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                起始日期（含当天）
              </label>
              <input
                id="start-date-input"
                type="date"
                value={settings.startDate}
                onChange={(e) =>
                  onChangeSettings({ ...settings, startDate: e.target.value })
                }
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 focus:border-rose-500 focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="end-date-input"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                截止日期（含当天）
              </label>
              <input
                id="end-date-input"
                type="date"
                value={settings.endDate}
                onChange={(e) =>
                  onChangeSettings({ ...settings, endDate: e.target.value })
                }
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 focus:border-rose-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor="max-video-size-input"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                视频上限（MB，0 不限）
              </label>
              <input
                id="max-video-size-input"
                type="number"
                min={0}
                max={10240}
                step={10}
                value={settings.maxVideoSizeMb}
                onChange={(e) =>
                  onChangeSettings({
                    ...settings,
                    maxVideoSizeMb: Math.max(0, Number(e.target.value) || 0),
                  })
                }
                placeholder="0 = 不限制，例如 100"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0F17] px-3 py-2 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 focus:border-rose-500 focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <label
                  htmlFor="concurrency-range"
                  className="font-medium text-slate-700 dark:text-slate-300"
                >
                  并发下载线程数
                </label>
                <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                  {settings.concurrency} 线程
                </span>
              </div>
              <input
                id="concurrency-range"
                type="range"
                min={1}
                max={12}
                value={settings.concurrency}
                onChange={(e) =>
                  onChangeSettings({
                    ...settings,
                    concurrency: Number(e.target.value),
                  })
                }
                className="w-full accent-rose-600 cursor-pointer mt-2"
              />
            </div>
          </div>
          {settings.maxVideoSizeMb > 0 && (
            <p className="text-[11px] text-slate-500 dark:text-slate-400 -mt-2">
              超过 {settings.maxVideoSizeMb} MB 的视频将自动跳过，稍后可在「任务队列 → 超大跳过」中按需单独点击下载。
            </p>
          )}

          </details>
          <details className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-4">
            <summary className="flex items-center gap-2 text-sm font-medium">去重与目录
              <span className="ml-auto text-xs text-slate-500 dark:text-slate-400">
                {!settings.incremental ? '全部重下' : settings.redownloadMissingFiles ? '缺失补下' : '按档案跳过'}
              </span>
              <ChevronDown size={16} />
            </summary>
            <div className="space-y-3">
              <select aria-label="增量下载策略" className="w-full border border-slate-200 dark:border-slate-700 rounded-lg p-2 text-xs"
                value={!settings.incremental ? 'all' : settings.redownloadMissingFiles ? 'missing' : 'archive'}
                onChange={(e) => onChangeSettings({ ...settings, incremental: e.target.value !== 'all',
                  redownloadMissingFiles: e.target.value === 'missing' })}>
                <option value="missing">文件完整时跳过，缺失时补下</option>
                <option value="archive">跳过档案中已有的作品</option>
                <option value="all">重新下载全部作品</option>
              </select>
            <div className="pt-1 border-t border-slate-100 dark:border-slate-800/70 space-y-2">
              <label className="flex items-center justify-between gap-3 cursor-pointer">
                <span className="text-xs text-slate-700 dark:text-slate-300">
                  每个作品单独建文件夹
                </span>
                <input
                  type="checkbox"
                  checked={settings.folderStyle}
                  onChange={(e) =>
                    onChangeSettings({
                      ...settings,
                      folderStyle: e.target.checked,
                    })
                  }
                  className="w-4 h-4 rounded accent-rose-600 shrink-0"
                />
              </label>
              <label className="flex items-center justify-between gap-3 cursor-pointer">
                <span className="text-xs text-slate-700 dark:text-slate-300">
                  喜欢列表统一存入「我的喜欢」文件夹（不按作者分目录）
                </span>
                <input
                  type="checkbox"
                  checked={settings.flattenLikesToSingleFolder}
                  onChange={(e) =>
                    onChangeSettings({
                      ...settings,
                      flattenLikesToSingleFolder: e.target.checked,
                    })
                  }
                  className="w-4 h-4 rounded accent-rose-600 shrink-0"
                />
              </label>
              <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                {settings.modes.includes('like') && settings.flattenLikesToSingleFolder
                  ? settings.folderStyle
                    ? '喜欢列表落盘：我的喜欢 / 作品独立子文件夹 / 视频与附件'
                    : '喜欢列表落盘：我的喜欢 / 全部喜欢作品直接平铺（不分作者目录）'
                  : settings.folderStyle
                    ? '当前落盘结构：作者文件夹 / 作品独立子文件夹 / 视频与附件'
                    : '当前落盘结构：作者文件夹 / 该博主全部作品文件直接平铺'}
              </p>
            </div>
          </div>

          </details>
          <div className="pt-1">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={handleExportYaml}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
              >
                <FileCode2 className="w-3.5 h-3.5" aria-hidden="true" />
                导出 config.yml
              </button>
              <button
                type="button"
                onClick={handleCopyCli}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
              >
                {copiedCli ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                ) : (
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                {copiedCli ? '已复制命令' : '复制 CLI 命令'}
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
