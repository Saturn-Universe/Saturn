import path from 'node:path';

export {
  listenLoopbackFixture,
  withLoopbackFixturePort,
} from '../../apps/cli/test-fixtures/loopback-port.js';

export function fixtureProcessEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(environment).filter(([name]) => !name.startsWith('SATURN_PROVIDER_')),
    ),
    SATURN_HOME: environment.SATURN_HOME?.trim() || path.resolve('.tmp/test-saturn-home'),
    SATURN_ENABLE_REAL_PROVIDER_SMOKE: '0',
  };
}
