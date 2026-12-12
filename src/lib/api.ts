import type {
  ArchiveItem,
  BatchJob,
  BatchSettings,
  DiscoveredWork,
  DiscoveryAction,
  DiscoveryStatus,
  HotBoardItem,
  ParsedLink,
  UiPreferences,
} from './types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
    ...init,
  });

  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!data) throw new Error(`服务未返回有效数据 (${res.status})，请检查连接`);
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

export interface CreatorProfileSummary {
  nickname: string;
  secUid: string;
  awemeCount: number;
  favoritingCount: number;
  avatarUrl?: string;
}

export function inspectLinksApi(rawText: string, resolveShort = true) {
  return requestJson<{
    links: ParsedLink[];
    duplicatesRemoved: number;
    supportedCount: number;
    unsupportedCount: number;
  }>('/api/inspect', {
    method: 'POST',
    body: JSON.stringify({ rawText, resolveShort }),
  });
}

export interface DiscoveryResultPayload {
  discoveryId: string;
  links: ParsedLink[];
  works: DiscoveredWork[];
  profiles: CreatorProfileSummary[];
  warnings: string[];
  requiresCookie: boolean;
}

export interface DiscoverySessionResponse {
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

export function startDiscoveryApi(rawText: string, settings: BatchSettings) {
  return requestJson<DiscoverySessionResponse>('/api/discover/start', {
    method: 'POST',
    body: JSON.stringify({ rawText, settings }),
  });
}

export function getDiscoverySessionApi(sessionId: string, previewId?: string) {
  return requestJson<DiscoverySessionResponse>(
    `/api/discover/${encodeURIComponent(sessionId)}${previewId ? `?previewId=${encodeURIComponent(previewId)}` : ''}`,
  );
}

export function controlDiscoveryApi(sessionId: string, action: DiscoveryAction) {
  return requestJson<{ status: DiscoveryStatus }>(
    `/api/discover/${encodeURIComponent(sessionId)}/${action}`,
    { method: 'POST', keepalive: action === 'cancel' },
  );
}

export function discoverWorksApi(rawText: string, settings: BatchSettings) {
  return requestJson<DiscoveryResultPayload>('/api/discover', {
    method: 'POST',
    body: JSON.stringify({ rawText, settings }),
  });
}

export function listJobsApi() {
  return requestJson<{ jobs: BatchJob[] }>('/api/jobs');
}

export function createBatchJobApi(
  payload: {
    discoveryId?: string;
    selectedAwemeIds?: string[];
    urls?: string[];
    works?: DiscoveredWork[];
  },
  settings: BatchSettings,
) {
  return requestJson<{ job: BatchJob }>('/api/jobs', {
    method: 'POST',
    body: JSON.stringify({ ...payload, settings }),
  });
}

export function setJobPausedApi(jobId: string, paused: boolean) {
  return requestJson<{ job: BatchJob }>(
    `/api/jobs/${encodeURIComponent(jobId)}/${paused ? 'pause' : 'resume'}`,
    { method: 'POST' },
  );
}

export function cancelJobApi(jobId: string) {
  return requestJson<{ job: BatchJob }>(
    `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST' },
  );
}

export function cancelJobItemApi(jobId: string, itemId: string) {
  return requestJson<{ job: BatchJob }>(
    `/api/jobs/${encodeURIComponent(jobId)}/items/${encodeURIComponent(itemId)}/cancel`,
    { method: 'POST' },
  );
}

export function downloadJobItemApi(jobId: string, itemId: string) {
  return requestJson<{ job: BatchJob }>(
    `/api/jobs/${encodeURIComponent(jobId)}/items/${encodeURIComponent(itemId)}/download`,
    { method: 'POST' },
  );
}

export function retryJobApi(jobId: string) {
  return requestJson<{ job: BatchJob }>(
    `/api/jobs/${encodeURIComponent(jobId)}/retry`,
    { method: 'POST' },
  );
}

export function deleteJobApi(jobId: string) {
  return requestJson<{ ok: boolean }>(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
  });
}

export function listArchiveApi() {
  return requestJson<{ items: ArchiveItem[] }>('/api/archive');
}

export function deleteArchiveItemApi(awemeId: string) {
  return requestJson<{ ok: boolean }>(
    `/api/archive/${encodeURIComponent(awemeId)}`,
    { method: 'DELETE' },
  );
}

export function toggleArchiveFileApi(awemeId: string) {
  return requestJson<{ item: ArchiveItem }>(
    `/api/archive/${encodeURIComponent(awemeId)}/toggle-file`,
    { method: 'POST' },
  );
}

export function getSettingsApi() {
  return requestJson<{ settings: BatchSettings; yaml: string }>('/api/settings');
}

export function updateSettingsApi(settings: Partial<BatchSettings>) {
  return requestJson<{ settings: BatchSettings; yaml: string }>('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(settings),
  });
}

export function getPreferencesApi() {
  return requestJson<{ preferences: UiPreferences }>('/api/preferences');
}

export function updatePreferencesApi(preferences: Partial<UiPreferences>) {
  return requestJson<{ preferences: UiPreferences }>('/api/preferences', {
    method: 'PUT',
    body: JSON.stringify(preferences),
  });
}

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

export interface GoogleDriveDesktopStatusResponse {
  appInstalled: boolean;
  cloudStorageDir: string;
  mounts: GoogleDriveMountInfo[];
  localDisk?: DiskSpaceInfo;
  message?: string;
}

export interface GoogleDriveDesktopTestResponse {
  ok: boolean;
  message: string;
  targetDir?: string;
  localDisk?: DiskSpaceInfo;
}

export function getGdriveDesktopStatusApi() {
  return requestJson<GoogleDriveDesktopStatusResponse>('/api/gdrive-desktop/status');
}

export async function testGdriveDesktopDestinationApi(payload: {
  gdriveMountPath: string;
  gdriveSubfolder?: string;
}): Promise<GoogleDriveDesktopTestResponse> {
  const res = await fetch('/api/gdrive-desktop/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<GoogleDriveDesktopTestResponse>;
  return {
    ok: Boolean(data.ok),
    message: data.message || (res.ok ? '目录检测通过' : `检测失败 (${res.status})`),
    targetDir: data.targetDir,
    localDisk: data.localDisk,
  };
}

export function getHotBoardApi(forceRefresh = false) {
  return requestJson<{
    items: HotBoardItem[];
    source: 'live' | 'snapshot';
    updatedAt: string;
  }>(forceRefresh ? '/api/hot-board?refresh=1' : '/api/hot-board');
}
