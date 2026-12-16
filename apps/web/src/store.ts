import { create } from 'zustand';

type Theme = 'obsidian' | 'ivory';
function savedTheme(): Theme {
  try {
    return localStorage.getItem('saturn.theme') === 'ivory' ? 'ivory' : 'obsidian';
  } catch {
    return 'obsidian';
  }
}
export const useUI = create<{
  theme: Theme;
  panel: 'context' | 'settings' | undefined;
  menu: boolean;
  page: 'workspace' | 'organization';
  toggleTheme: () => void;
  setPanel: (panel: 'context' | 'settings' | undefined) => void;
  setMenu: (menu: boolean) => void;
  setPage: (page: 'workspace' | 'organization') => void;
}>((set) => ({
  theme: savedTheme(),
  panel: window.matchMedia('(max-width: 860px)').matches ? undefined : 'context',
  menu: false,
  page: 'workspace',
  toggleTheme: () =>
    set((state) => {
      const theme = state.theme === 'obsidian' ? 'ivory' : 'obsidian';
      try {
        localStorage.setItem('saturn.theme', theme);
      } catch {
        /* Private storage is optional. */
      }
      return { theme };
    }),
  setPanel: (panel) => set({ panel }),
  setMenu: (menu) => set({ menu }),
  setPage: (page) => set({ page, menu: false }),
}));
