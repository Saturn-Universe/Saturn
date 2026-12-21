import { useState } from 'react';
import { request } from './api.js';
import { useLocale } from './locale.js';

type Entry = { name: string; data: string };
type Preview = { name: string; description: string; exists: boolean; count: number };
async function unpack(files: File[], zip: boolean) {
  const limit = 4 * 1024 * 1024;
  if (files.length > 256 || files.reduce((s, f) => s + f.size, 0) > limit) throw Error();
  const entries: Entry[] = [];
  function add(name: string, bytes: Uint8Array) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192)
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    entries.push({ name, data: btoa(binary) });
  }
  if (zip) {
    const { unzipSync } = await import('fflate');
    let total = 0;
    const names = new Set<string>();
    const extracted = unzipSync(new Uint8Array(await files[0]!.arrayBuffer()), {
      filter: (f) => {
        if (f.name.endsWith('/')) return false;
        total += f.originalSize;
        if (
          total > limit ||
          names.size >= 256 ||
          names.has(f.name) ||
          f.name.split('/').some((s) => !s || s.startsWith('.'))
        )
          throw Error();
        names.add(f.name);
        return true;
      },
    });
    for (const [name, bytes] of Object.entries(extracted)) add(name, bytes);
  } else
    for (const file of files)
      add(file.webkitRelativePath || file.name, new Uint8Array(await file.arrayBuffer()));
  const manifests = entries.filter((f) => f.name.split('/').at(-1) === 'SKILL.md');
  if (manifests.length !== 1) throw Error();
  const prefix = manifests[0]!.name.slice(0, -8);
  for (const f of entries) {
    if (!f.name.startsWith(prefix)) throw Error();
    f.name = f.name.slice(prefix.length);
  }
  return entries;
}
export function PackageImport({ refresh }: { refresh: () => void }) {
  const { t } = useLocale();
  const [preview, set] = useState<Preview & { files: Entry[] }>();
  const [busy, wait] = useState(false);
  const [message, notify] = useState('');
  async function check(files: File[], zip: boolean) {
    wait(true);
    set(undefined);
    notify('');
    try {
      const entries = await unpack(files, zip);
      const result = await request<Preview>('/api/local/extensions', 'POST', {
        kind: 'skills',
        action: 'inspect',
        files: entries,
      });
      set({ ...result, files: entries });
    } catch {
      notify(
        t(
          'Check the package structure, size and SKILL.md metadata.',
          '检查未通过，请确认文件大小、包结构和 SKILL.md 的名称、描述与正文。',
        ),
      );
    } finally {
      wait(false);
    }
  }
  return (
    <div className="package-import">
      <strong>{t('Import a skill package', '导入技能包')}</strong>
      <p>
        {t(
          'One SKILL.md with its resources. Up to 256 files, 4 MiB unpacked.',
          '包含一个 SKILL.md 及其资源。最多 256 个文件，解压后不超过 4 MiB。',
        )}
      </p>
      {[false, true].map((zip) => (
        <label className="secondary" key={String(zip)}>
          {zip ? 'ZIP' : t('Choose folder', '选择文件夹')}
          <input
            disabled={busy}
            type="file"
            {...(zip ? { accept: '.zip' } : { webkitdirectory: '' })}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (files.length) void check(files, zip);
            }}
          />
        </label>
      ))}
      {busy && <p role="status">{t('Working…', '处理中…')}</p>}
      {preview && (
        <div>
          <strong>
            {preview.name} · {preview.count} {t(preview.count === 1 ? 'file' : 'files', '个文件')}
          </strong>
          <p>{preview.description}</p>
          {preview.exists ? (
            <p>{t('Already installed', '同名技能已存在')}</p>
          ) : (
            <button
              disabled={busy}
              className="primary"
              onClick={async () => {
                wait(true);
                try {
                  await request('/api/local/extensions', 'POST', {
                    kind: 'skills',
                    action: 'install',
                    files: preview.files,
                  });
                  set(undefined);
                  notify(t('Installed. Restart the Host to load it.', '已安装，重启 Host 后加载。'));
                  refresh();
                } catch {
                  notify(t('Could not install package', '无法安装技能包'));
                } finally {
                  wait(false);
                }
              }}
            >
              {t('Checks passed · Install', '检查通过 · 安装')}
            </button>
          )}
        </div>
      )}
      {message && <p role="status">{message}</p>}
    </div>
  );
}
