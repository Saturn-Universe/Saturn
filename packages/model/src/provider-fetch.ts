import { Agent, EnvHttpProxyAgent } from 'undici';
import { GatewayError } from './errors.js';

// The CLI sets NODE_USE_ENV_PROXY when spawning a Host. In-process Hosts,
// standalone gateways and live tests must make the same routing decision.
export function createProviderFetch(env: NodeJS.ProcessEnv = process.env, argv = process.execArgv) {
  const flags = [...(env.NODE_OPTIONS ?? '').split(/\s+/), ...argv];
  const switchArg = flags.reverse().find((arg) => arg === '--use-env-proxy' || arg === '--no-use-env-proxy');
  const enabled = switchArg
    ? switchArg === '--use-env-proxy'
    : env.NODE_USE_ENV_PROXY === undefined || env.NODE_USE_ENV_PROXY === '1';
  const httpProxy = (env.http_proxy ?? env.HTTP_PROXY ?? '').trim();
  const httpsProxy = (env.https_proxy ?? env.HTTPS_PROXY ?? '').trim();
  const noProxy = (env.no_proxy ?? env.NO_PROXY ?? '').trim();
  const bypassAll = noProxy.split(/[\s,]+/).includes('*');
  const dispatchers = new Map<string, Agent | EnvHttpProxyAgent>();
  return (baseURL: string, connectTimeout = 30_000): typeof fetch => {
    const url = new URL(baseURL);
    const host = url.hostname.replace(/\.$/, '');
    const local = host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
    const useProxy =
      enabled && !local && !bypassAll && (httpProxy || (url.protocol === 'https:' && httpsProxy));
    const key = (useProxy ? 'env:' : 'direct:') + connectTimeout;
    let dispatcher = dispatchers.get(key);
    if (!dispatcher) {
      if (useProxy) {
        try {
          dispatcher = new EnvHttpProxyAgent({
            httpProxy,
            httpsProxy,
            noProxy,
            connectTimeout,
            requestTls: { timeout: connectTimeout },
            proxyTls: { timeout: connectTimeout },
          });
        } catch {
          // Do not expose a credential-bearing URL or silently send the request directly.
          throw new GatewayError(
            'invalid_request',
            false,
            false,
            undefined,
            'Invalid model proxy configuration',
          );
        }
      } else {
        dispatcher = new Agent({ connectTimeout });
      }
      dispatchers.set(key, dispatcher);
    }
    return (input, init) => fetch(input, { ...init, dispatcher } as RequestInit);
  };
}
