import { describe, expect, it } from 'vitest';
import manifest from '../package.json' with { type: 'json' };
import {
  defineCordisPlugin,
  defineSaturnPlugin,
  SATURN_PLUGIN_API_VERSION,
  SATURN_PLUGIN_SDK_VERSION,
  SUPPORTED_CORDIS_VERSION,
  validatePluginCompatibility,
} from './index.js';

class HostContext {}
class OtherContext {}

const registrar = defineSaturnPlugin({
  id: 'fixture',
  version: '1.2.3',
  setup(_api, _config: { enabled: boolean }) {},
});
const cordis = defineCordisPlugin({
  id: 'advanced',
  version: '2.0.0',
  sdkVersion: SATURN_PLUGIN_SDK_VERSION,
  cordisVersion: SUPPORTED_CORDIS_VERSION,
  cordisContextClass: HostContext,
  plugin(_ctx: HostContext, _config: { enabled: boolean }) {},
});

it('defines the two versioned plugin descriptors', () => {
  expect(SATURN_PLUGIN_API_VERSION).toBe(1);
  expect(SATURN_PLUGIN_SDK_VERSION).toBe(manifest.version);
  expect(SUPPORTED_CORDIS_VERSION).toBe('4.1.0');
  expect(registrar).toMatchObject({
    kind: 'saturn-registrar',
    apiVersion: 1,
    id: 'fixture',
    version: '1.2.3',
    setup: expect.any(Function),
  });
  expect(cordis).toMatchObject({
    kind: 'cordis',
    apiVersion: 1,
    id: 'advanced',
    version: '2.0.0',
    cordisVersion: '4.1.0',
    cordisContextClass: HostContext,
    plugin: expect.any(Function),
  });
});

describe('validatePluginCompatibility', () => {
  const matchingCordis = { ...cordis, hostCordisContextClass: HostContext };

  it('accepts both registrar and same-instance Cordis descriptors', () => {
    expect(validatePluginCompatibility(registrar)).toEqual({ ok: true });
    expect(validatePluginCompatibility(matchingCordis)).toEqual({ ok: true });
  });

  it.each(['0.1.0', '0.1.0-dev.2', '0.1.2-dev.1', '0.1.20'])(
    'accepts plugins in the same SDK minor series (%s)',
    (sdkVersion) => {
      expect(validatePluginCompatibility({ ...registrar, sdkVersion })).toEqual({ ok: true });
      expect(validatePluginCompatibility({ ...matchingCordis, sdkVersion })).toEqual({ ok: true });
    },
  );

  it.each([
    [{ ...registrar, apiVersion: 2 }, 'PLUGIN_API_INCOMPATIBLE'],
    [{ ...registrar, sdkVersion: '0.2.0-dev.1' }, 'PLUGIN_SDK_INCOMPATIBLE'],
    [{ ...registrar, sdkVersion: 'invalid' }, 'PLUGIN_SDK_INCOMPATIBLE'],
    [{ ...matchingCordis, cordisVersion: '4.2.0' }, 'PLUGIN_CORDIS_INCOMPATIBLE'],
    [{ ...matchingCordis, cordisContextClass: OtherContext }, 'PLUGIN_CORDIS_INSTANCE_MISMATCH'],
    [
      { ...matchingCordis, cordisContextClass: undefined, hostCordisContextClass: undefined },
      'PLUGIN_CORDIS_INSTANCE_MISMATCH',
    ],
  ] as const)('reports an explicit error for incompatible declarations', (input, code) => {
    expect(validatePluginCompatibility(input)).toMatchObject({
      ok: false,
      error: { code, message: expect.any(String) },
    });
  });

  it('allows registerTool without source/version/idempotency boilerplate and accepts typed Cordis context', () => {
    const simplified = defineSaturnPlugin({
      id: 'minimal',
      version: '1.0.0',
      setup(api) {
        api.registerTool(
          {
            name: 'minimal_ping',
            description: 'Ping without boilerplate',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            effects: 'read',
            concurrency: 'parallel',
            timeoutMs: 1000,
          },
          {
            async invoke() {
              return { effect: 'none', outcome: { status: 'success', content: [] } };
            },
          },
        );
      },
    });
    const typedCordis = defineCordisPlugin<{ flag: boolean }, HostContext>({
      id: 'typed-cordis',
      version: '1.0.0',
      cordisVersion: SUPPORTED_CORDIS_VERSION,
      cordisContextClass: HostContext,
      plugin(_ctx: HostContext, config) {
        return config.flag;
      },
    });
    expect(simplified.kind).toBe('saturn-registrar');
    expect(typedCordis.kind).toBe('cordis');
  });
});
