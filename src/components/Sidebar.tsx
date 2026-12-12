import { useEffect, useRef } from 'react';
import {
  Archive,
  Download,
  Flame,
  ListChecks,
  Moon,
  Sun,
  X,
} from 'lucide-react';

export type WorkspaceTab = 'batch' | 'queue' | 'archive' | 'settings';

interface SidebarProps {
  activeTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
  activeJobCount: number;
  totalJobCount: number;
  archiveCount: number;
  darkMode: boolean;
  onToggleTheme: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS: Array<{
  id: WorkspaceTab;
  label: string;
  icon: typeof Download;
}> = [
  { id: 'batch', label: '批量下载', icon: Download },
  { id: 'queue', label: '任务队列', icon: ListChecks },
  { id: 'archive', label: '已存档案', icon: Archive },
  { id: 'settings', label: '热点与配置', icon: Flame },
];

export function Sidebar({
  activeTab,
  onSelectTab,
  activeJobCount,
  totalJobCount,
  archiveCount,
  darkMode,
  onToggleTheme,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (mobileOpen) dialog.current?.showModal();
    else dialog.current?.close();
  }, [mobileOpen]);
  const navContent = (
    <div className="flex h-full flex-col bg-[#141824] text-white">
      <div className="flex items-center justify-between h-20 px-5 shrink-0">
        <div className="flex items-center gap-3">
          <img src="/studio.svg" width="36" height="36" alt="" />
          <div>
            <div className="font-bold tracking-wide">抖存工作台</div>
            <div className="text-xs text-slate-400 mt-0.5">Douyin Batch Studio</div>
          </div>
        </div>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="关闭导航菜单"
          className="lg:hidden p-1.5 rounded-md text-slate-300 hover:text-white focus-visible:outline-2 focus-visible:outline-rose-600"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <nav aria-label="主工作区导航" className="flex-1 px-3 py-4 space-y-1">
        <p className="text-xs mb-3 px-3 text-slate-400">工作区</p>
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          let countText = '';
          if (item.id === 'queue') {
            countText = activeJobCount > 0 ? `${activeJobCount} 运行中` : String(totalJobCount);
          } else if (item.id === 'archive') {
            countText = String(archiveCount);
          }

          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                onSelectTab(item.id);
                onCloseMobile();
              }}
              aria-current={isActive ? 'page' : undefined}
              className={`w-full flex items-center justify-between px-3 h-11 rounded-lg text-sm font-medium transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-rose-600 ${
                isActive
                  ? 'bg-rose-600 text-white'
                  : 'text-slate-300 hover:bg-white/10 hover:text-white'
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{item.label}</span>
              </span>
              {countText && (
                <span className="text-xs tabular-nums bg-white/10 rounded-md px-2 py-0.5">
                  {countText}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="p-4 border-t border-white/10">
        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={darkMode ? '切换到浅色模式' : '切换到深色模式'}
          className="w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium text-slate-300 bg-white/5 hover:bg-white/10 transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-rose-600"
        >
          <span>{darkMode ? '切换到浅色' : '切换到深色'}</span>
          {darkMode ? (
            <Sun className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <Moon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );

  return (
    <>
      <aside className="hidden lg:block w-[216px] shrink-0 h-screen sticky top-0">
        {navContent}
      </aside>

      <dialog ref={dialog} aria-label="工作区导航" onCancel={onCloseMobile}
        className="fixed inset-0 m-0 w-screen max-w-none h-dvh max-h-none bg-transparent backdrop:bg-slate-950/40"
        onClick={(event) => { if (event.target === event.currentTarget) onCloseMobile(); }}>
        <aside className="w-[260px] max-w-[85vw] h-full">{navContent}</aside>
      </dialog>
    </>
  );
}
