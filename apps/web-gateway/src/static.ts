import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export const bundledAssets = new URL('./ui/', import.meta.url);
const workspaceAssets = new URL('../../web/dist/ui/', import.meta.url);

const placeholderScript = `
const state = document.querySelector('#connection');
const socket = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/ws');
socket.onopen = () => { state.textContent = 'Connected'; };
socket.onclose = () => { state.textContent = 'Disconnected. Run saturn web for a new login link.'; };
`;
const placeholderHash = createHash('sha256').update(placeholderScript).digest('base64');
const placeholderPage = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Saturn WebUI</title><h1>Saturn WebUI</h1><p id="connection" role="status">Connecting…</p>
<script>${placeholderScript}</script></html>`;

const contentTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export function decodePath(raw: string): string {
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('#')) throw new Error('Invalid URI');
  const pathname = raw.split('?')[0]!;
  const segments = pathname.split('/').map((value) => {
    const part = decodeURIComponent(value);
    if (/[\\/:\u0000-\u001f\u007f]/.test(part) || /[. ]$/.test(part)) throw new Error('Invalid URI');
    return part;
  });
  return segments.join('/');
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return Boolean(
    relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep),
  );
}

export async function serveStatic(
  response: ServerResponse,
  pathname: string,
  origin: URL,
  head: boolean,
  assets: string | URL,
): Promise<void> {
  const resolveAssets = async (directory: string | URL) => {
    const candidate = await realpath(directory).catch(() => undefined);
    if (candidate && (await stat(path.join(candidate, 'index.html')).catch(() => undefined))?.isFile())
      return candidate;
  };
  const root =
    (await resolveAssets(assets)) ??
    (assets === bundledAssets ? await resolveAssets(workspaceAssets) : undefined);
  const index = pathname === '/';
  const scriptSrc = root ? "'self'" : "'sha256-" + placeholderHash + "'";
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src " +
      scriptSrc +
      "; connect-src 'self' " +
      origin.origin.replace(/^http/, 'ws') +
      "; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
  if (root) {
    const target = path.resolve(root, '.' + (index ? '/index.html' : pathname));
    let filename = inside(root, target) ? await realpath(target).catch(() => undefined) : undefined;
    if (!filename && !path.extname(pathname))
      filename = await realpath(path.join(root, 'index.html')).catch(() => undefined);
    if (filename && inside(root, filename) && (await stat(filename).catch(() => undefined))?.isFile()) {
      const ext = path.extname(filename).toLowerCase();
      response.setHeader('Content-Type', contentTypes[ext] ?? 'application/octet-stream');
      if (head) response.end();
      else await pipeline(createReadStream(filename), response);
      return;
    }
  } else if (index) {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(head ? undefined : placeholderPage);
    return;
  }
  response.writeHead(404).end();
}
