import { create } from 'zustand';

type Reading = { size: 'small' | 'normal' | 'large'; reduced: boolean; starters: boolean };
const key = 'saturn.reading';
function load(): Reading {
  try {
    const prefs = JSON.parse(localStorage.getItem(key) ?? '{}');
    return {
      size: prefs.size === 'small' || prefs.size === 'large' ? prefs.size : 'normal',
      reduced: prefs.reduced === true,
      starters: prefs.starters !== false,
    };
  } catch {
    return { size: 'normal', reduced: false, starters: true };
  }
}
export const useReading = create<Reading>(() => load());
function apply(prefs: Reading) {
  const root = document.documentElement;
  root.dataset.reading = prefs.size;
  root.toggleAttribute('data-reduce-motion', prefs.reduced);
  root.toggleAttribute('data-no-starters', !prefs.starters);
}
apply(useReading.getState());
useReading.subscribe((prefs) => {
  apply(prefs);
  try {
    localStorage.setItem(key, JSON.stringify(prefs));
  } catch {
    /* Private storage is optional. */
  }
});
