import { Eye, EyeOff, KeyRound } from 'lucide-react';
import { useState, type Ref } from 'react';

export function CookieField({ id, value, onChange, inputRef, recommended }: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  inputRef?: Ref<HTMLInputElement>;
  recommended?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 text-xs">
        <label htmlFor={id} className="inline-flex items-center gap-1.5 font-medium">
          <KeyRound size={14} aria-hidden="true" /> 登录 Cookie
        </label>
        <span className={value.trim() ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'}>
          {value.trim() ? '已填写' : recommended ? '建议填写' : '可选'}
        </span>
      </div>
      <div className="relative">
        <input ref={inputRef} id={id} type={visible ? 'text' : 'password'} value={value}
          placeholder="解析个人主页或喜欢列表时填写" autoComplete="off" spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent pl-3 pr-10 h-10 text-xs" />
        <button type="button" aria-label={visible ? '隐藏 Cookie' : '显示 Cookie'}
          className="absolute right-0 inset-y-0 px-3 text-slate-500 hover:text-rose-600"
          onClick={() => setVisible(!visible)}>
          {visible ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      </div>
    </div>
  );
}
