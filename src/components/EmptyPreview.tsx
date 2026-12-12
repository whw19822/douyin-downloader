import { GalleryHorizontalEnd } from 'lucide-react';

export function EmptyPreview({ discovering, paused }: { discovering: boolean; paused: boolean }) {
  return (
    <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111622] p-5">
      <h2 className="flex items-center gap-2 font-semibold">
        <GalleryHorizontalEnd size={18} className="text-rose-600 dark:text-rose-400" aria-hidden="true" />
        作品预览
      </h2>
      <div className="relative grid justify-items-center text-center py-8">
        <svg width="168" height="106" viewBox="0 0 168 106" fill="none" aria-hidden="true">
          <ellipse cx="83" cy="91" rx="64" ry="5" fill="#94a3b8" opacity=".14" />
          <g transform="rotate(-14 57 53)">
            <rect x="24" y="19" width="63" height="64" rx="9" fill="#e2e8f0" stroke="#cbd5e1"/>
            <rect x="30" y="25" width="51" height="43" rx="5" fill="#f8fafc"/>
            <circle cx="44" cy="37" r="5" fill="#cbd5e1"/>
            <path d="M30 59l11-11 9 8 12-15 19 19v4a4 4 0 0 1-4 4H34a4 4 0 0 1-4-4z" fill="#94a3b8"/>
          </g>
          <g transform="rotate(12 106 55)">
            <rect x="75" y="12" width="57" height="75" rx="10" fill="#fff1f2" stroke="#fda4af"/>
            <rect x="81" y="18" width="45" height="50" rx="6" fill="#fb7185"/>
            <path d="M99 35l12 8-12 8z" fill="white" stroke="white" strokeWidth="3" strokeLinejoin="round"/>
            <path d="M83 76h40" stroke="#fecdd3" strokeWidth="3" strokeLinecap="round"/>
            <path d="M83 76h15" stroke="#f43f5e" strokeWidth="3" strokeLinecap="round"/>
          </g>
          <path d="M144 6v14m-7-7h14M13 47v8m-4-4h8" stroke="#fb7185" strokeWidth="2" strokeLinecap="round"/>
          <circle cx="148" cy="69" r="3" stroke="#94a3b8" strokeWidth="2"/>
        </svg>
        <p className="mt-3 text-sm font-semibold">{paused ? '解析已暂停' : discovering ? '正在获取作品…' : '等待解析链接'}</p>
        <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">解析后可预览封面，按视频、图文或关键词选择作品</p>
      </div>
    </section>
  );
}
