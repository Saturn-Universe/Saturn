export type Task = {
  id: string;
  name: string;
  kind: 'competition' | 'other';
  deadline: string;
  sessions: string[];
};

export function load(key: string): Task[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(raw)
      ? raw.filter(
          (t) =>
            t &&
            typeof t.id === 'string' &&
            typeof t.name === 'string' &&
            typeof t.deadline === 'string' &&
            ['competition', 'other'].includes(t.kind) &&
            Array.isArray(t.sessions) &&
            t.sessions.every((s: unknown) => typeof s === 'string'),
        )
      : [];
  } catch {
    return [];
  }
}

export const taskStorage = (scope: string, mode: string) =>
  'saturn.tasks.v1.' + JSON.stringify([scope, mode]);
