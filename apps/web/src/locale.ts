import { create } from 'zustand';

type Language = 'zh-CN' | 'en';
function initialLanguage(): Language {
  try {
    const value = localStorage.getItem('saturn.language');
    if (value === 'zh-CN' || value === 'en') return value;
  } catch {
    /* Browser storage is optional. */
  }
  return navigator.language.startsWith('zh') ? 'zh-CN' : 'en';
}

const useLanguage = create<{ language: Language; change: (language: Language) => void }>((set) => ({
  language: initialLanguage(),
  change(language) {
    set({ language });
    try {
      localStorage.setItem('saturn.language', language);
    } catch {
      /* Session-only preference. */
    }
  },
}));

export function useLocale() {
  const { language, change } = useLanguage();
  const zh = language === 'zh-CN';
  return { zh, language, change, t: (en: string, cn: string) => (zh ? cn : en) };
}
