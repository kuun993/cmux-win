const languageKey = 'cmux-win:language';
type Language = 'zh-CN' | 'en';

export function language(): Language {
  return typeof document !== 'undefined' && document.documentElement.lang === 'en' ? 'en' : 'zh-CN';
}

// Both the runtime and the React panels are separate bundles. The root
// element is their shared source of truth, including for assistive tools.
export function t(zh: string, en: string): string {
  return language() === 'en' ? en : zh;
}

export function initLanguage() {
  document.documentElement.lang = localStorage.getItem(languageKey) === 'en' ? 'en' : 'zh-CN';
}

export function saveLanguage(value: string) {
  if ((value !== 'en' && value !== 'zh-CN') || language() === value) return;
  localStorage.setItem(languageKey, value);
  document.documentElement.lang = value;
  window.dispatchEvent(new Event('cmux-language-change'));
}
