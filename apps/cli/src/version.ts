import { createRequire } from 'node:module';

const manifest = createRequire(import.meta.url)('../package.json') as {
  version: string;
  saturnLatestPrereleases?: string[];
};
export const latestPrereleases = new Set(manifest.saturnLatestPrereleases);

export const SATURN_CLI_VERSION = manifest.version;
export const saturnUserAgent = `saturn/${SATURN_CLI_VERSION}`;
