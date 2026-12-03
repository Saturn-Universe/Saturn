import { createRequire } from 'node:module';

const manifest = createRequire(import.meta.url)('../package.json') as { version: string };

export const SATURN_CLI_VERSION = manifest.version;
export const saturnUserAgent = `saturn/${SATURN_CLI_VERSION}`;
