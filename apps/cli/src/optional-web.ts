import { readFile } from 'node:fs/promises';
import { CommandError } from './cli-diagnostics.js';
import { SATURN_CLI_VERSION, SATURN_WEB_VERSION } from './version.js';

type Service = typeof import('./web-service.js');
const install = 'npm install -g @saturn-universe/web@' + SATURN_WEB_VERSION;

// Resolve only a sibling in the same install prefix. Never execute a web
// command from PATH, the working directory, or a parent project's modules.
async function findWeb(): Promise<Service | undefined> {
  const base = new URL('../../web/', import.meta.url);
  let manifest: string;
  try {
    manifest = await readFile(new URL('package.json', base), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const { name, version, saturnRuntimeVersion } = JSON.parse(manifest);
    if (
      name !== '@saturn-universe/web' ||
      version !== SATURN_WEB_VERSION ||
      saturnRuntimeVersion !== SATURN_CLI_VERSION
    )
      throw new CommandError(
        'WEB_VERSION_MISMATCH',
        'WebUI 依赖的运行时与 CLI 版本不一致。请运行 ' + install,
      );
    return await import(new URL('dist/web-service.js', base).href);
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError('WEB_LOAD_FAILED', '无法加载 WebUI。请重新安装：' + install);
  }
}

export async function optionalWebStatus() {
  // A broken or independently upgraded Web installation must not block Host status.
  return (await findWeb().catch(() => undefined))?.webGatewayStatus();
}

export async function withWeb<T>(action: (service: Service) => Promise<T>): Promise<T> {
  const service = await findWeb();
  if (!service) throw new CommandError('WEB_NOT_INSTALLED', '未安装 WebUI。请运行 ' + install);
  try {
    return await action(service);
  } catch (error) {
    // The standalone package has its own copy of the diagnostic class.
    if (error instanceof service.CommandError)
      throw new CommandError(error.code, error.detail, error.diagnosticId);
    throw error;
  }
}
