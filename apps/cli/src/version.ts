import { createRequire } from 'node:module';

const manifest = createRequire(import.meta.url)('../package.json') as {
  version: string;
  saturnWebVersion?: string;
  saturnRuntimeVersion?: string;
  saturnLatestPrereleases?: string[];
};
export const latestPrereleases = new Set(manifest.saturnLatestPrereleases);

export const SATURN_CLI_VERSION = manifest.saturnRuntimeVersion ?? manifest.version;
export const SATURN_WEB_VERSION = manifest.saturnWebVersion ?? manifest.version;
export const saturnUserAgent = `saturn/${SATURN_CLI_VERSION}`;
