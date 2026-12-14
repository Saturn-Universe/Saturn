import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentSessionId, ModeDefinition, RunId, SandboxConfig } from '@saturn-universe/core';
import {
  buildDockerRunArgs,
  createDockerContainerRunner,
  dockerClientEnvironment,
} from '@saturn-universe/tools';
import type { ContainerRunner } from '@saturn-universe/tools';
import { describe, expect, it } from 'vitest';
import { createSandboxManager, computeWorkspaceHash } from '../apps/runtime-host/src/sandbox-manager.js';

const execute = promisify(execFile);
const image = process.env.SATURN_TEST_DOCKER_NETWORK_IMAGE ?? 'saturn-sandbox:latest';
const docker = (...args: string[]) =>
  execute('docker', args, { timeout: 15000, env: dockerClientEnvironment() });
const logger = { info() {}, error() {} };
const mode = (sandbox: Partial<SandboxConfig>): ModeDefinition => ({
  ref: 'network-test@1',
  displayName: 'Network test',
  description: 'Sandbox network tests',
  sandbox: { backend: 'docker', scope: 'per_run_and_worker', image, ...sandbox },
});

async function sandboxDirectory() {
  const root = await mkdtemp(path.resolve('.tmp/saturn-network-'));
  return { root, [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
}

function run(name: string) {
  return { runId: name as RunId, agentSessionId: name as AgentSessionId };
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

function strictFixture() {
  const operations: string[] = [];
  const runner = createDockerContainerRunner();
  const fake: ContainerRunner = {
    ...runner,
    async checkRuntime() {
      return { ok: true };
    },
    async listManagedContainers() {
      return [];
    },
    async listManagedNetworks() {
      return [];
    },
    async hasImage() {
      return true;
    },
    async createInternalNetwork(name, _labels, options) {
      expect(name).toMatch(/^saturn-egress-/);
      expect(options).toEqual({ isolated: true });
      operations.push('network.create');
    },
    async startEgressProxy(spec) {
      expect(spec.allowedDestinations).toEqual(['upstream.example:443']);
      operations.push('proxy.start');
      return { containerId: 'proxy' };
    },
    async startContainer(spec) {
      expect(buildDockerRunArgs(spec)).toContain(`--network=${spec.networkName}`);
      operations.push('workload.start');
      return { containerId: 'workload' };
    },
    async removeContainer(id) {
      operations.push(`${id}.remove`);
    },
    async removeNetwork() {
      operations.push('network.remove');
    },
    async execCaptureBuffer() {
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false };
    },
  };
  const makeManager = (root: string) =>
    createSandboxManager({
      root,
      runner: fake,
      logger,
      mode: mode({ network: 'strict_proxy', strictProxy: { allowedDestinations: ['upstream.example:443'] } }),
    });
  return { fake, operations, makeManager };
}

describe('sandbox network lifecycle', () => {
  it.each(['startup failure', 'cancellation', 'normal exit'] as const)(
    'cleans the strict proxy topology after %s',
    async (scenario) => {
      await using dir = await sandboxDirectory();
      const f = strictFixture();
      const controller = new AbortController();
      const entered = gate();
      const release = gate();
      const start = f.fake.startContainer;
      f.fake.startContainer = async (spec) => {
        if (scenario === 'startup failure') throw new Error('container startup rejected');
        if (scenario === 'cancellation') {
          entered.resolve();
          await release.promise;
        }
        return start(spec);
      };
      const manager = f.makeManager(dir.root);
      const { runId, agentSessionId } = run('strict-cleanup');
      await manager.activate();
      try {
        const launch = manager.ensureMainSandbox(runId, agentSessionId, 'strict-cleanup', controller.signal);
        if (scenario === 'cancellation') {
          const cancelled = expect(launch).rejects.toMatchObject({ name: 'AbortError' });
          await entered.promise;
          controller.abort();
          const cleanup = manager.teardownRun(runId, 'cancelled');
          expect(f.operations).toEqual(['network.create', 'proxy.start']);
          release.resolve();
          await Promise.all([cancelled, cleanup]);
        } else if (scenario === 'startup failure') {
          await expect(launch).rejects.toThrow('container startup rejected');
          await manager.teardownRun(runId, 'failed');
        } else {
          await launch;
          await manager.teardownRun(runId, 'completed');
        }
        expect(f.operations).toEqual([
          'network.create',
          'proxy.start',
          ...(scenario === 'startup failure' ? [] : ['workload.start', 'workload.remove']),
          'proxy.remove',
          'network.remove',
        ]);
      } finally {
        release.resolve();
        await manager.dispose();
      }
    },
  );

  it('rejects strict proxy overrides before any network or workload starts', async () => {
    await using dir = await sandboxDirectory();
    const f = strictFixture();
    const manager = f.makeManager(dir.root);
    const { runId, agentSessionId } = run('strict-override');
    manager.registerConfigProvider('trusted-plugin', '1', {
      id: 'proxy',
      scope: 'run',
      resolve: () => ({ extraHosts: { 'host.docker.internal': 'host-gateway' } }),
    });
    await manager.activate();
    try {
      await expect(manager.ensureMainSandbox(runId, agentSessionId, 'strict-override')).rejects.toMatchObject(
        {
          code: 'SANDBOX_CONFIG_INVALID',
        },
      );
      expect(f.operations).toEqual([]);
    } finally {
      await manager.dispose();
    }
  });
});

describe.runIf(process.env.SATURN_TEST_DOCKER_NETWORK === '1')('Linux Docker isolation', () => {
  it('shares one approved private service through separate strict proxies and releases it once', async () => {
    await using dir = await sandboxDirectory();
    const name = 'saturn-service-fixture-' + randomUUID();
    const runner = createDockerContainerRunner();
    const manager = createSandboxManager({
      root: dir.root,
      runner,
      logger,
      mode: mode({
        network: 'strict_proxy',
        strictProxy: { image, allowedDestinations: ['fixture.test:8080'] },
      }),
    });
    const main = run('shared');
    let opened = 0;
    let closed = 0;
    let healthy = true;
    try {
      await manager.activate();
      manager.registerRunResource('fixture', '1', {
        kind: 'approved-connection',
        id: 'shared',
        authorize: (input) =>
          input.runId === main.runId && (input.role === 'main' || input.sandboxProfile === 'build'),
        async open({ networkName }) {
          opened++;
          await docker(
            'run',
            '-d',
            '--pull=never',
            '--name',
            name,
            '--network',
            networkName,
            '--network-alias',
            'fixture.test',
            '--entrypoint=python3',
            image,
            '-m',
            'http.server',
            '8080',
          );
        },
        async check() {
          return (
            healthy && (await docker('inspect', '-f', '{{.State.Running}}', name)).stdout.trim() === 'true'
          );
        },
        async release() {
          closed++;
          await docker('rm', '-f', name);
        },
      });
      await manager.ensureMainSandbox(main.runId, main.agentSessionId);
      const request = async (target: typeof main) => {
        const ctx = manager.executionBackend.resolveContext(dir.root, target);
        if (!ctx.containerId) throw Error('No container');
        return runner.execCaptureBuffer(
          ctx.containerId,
          ['curl', '-fsS', '--max-time', '3', '-o', '/dev/null', 'http://fixture.test:8080/'],
          { timeoutMs: 6000, maxBytes: 1024 },
        );
      };
      expect((await request(main)).exitCode).toBe(0);
      const join = async (id: string, sandboxProfile: 'build' | 'default') => {
        const target = { runId: main.runId, agentSessionId: id as AgentSessionId };
        await manager.ensureWorkerSandbox({ ...target, memberId: id, sandboxProfile });
        return target;
      };
      expect((await request(await join('later', 'build'))).exitCode).toBe(0);
      expect((await request(await join('denied', 'default'))).exitCode).not.toBe(0);
      const other = run('other');
      await manager.ensureMainSandbox(other.runId, other.agentSessionId);
      expect((await request(other)).exitCode).not.toBe(0);
      expect(opened).toBe(1);
      healthy = false;
      await expect(
        manager.checkResources(main.runId, main.agentSessionId, new AbortController().signal),
      ).rejects.toMatchObject({ code: 'RUN_RESOURCE_UNAVAILABLE' });
      await manager.teardownRun(main.runId);
      await manager.teardownRun(main.runId);
      expect(closed).toBe(1);
    } finally {
      await manager.dispose();
      await docker('rm', '-f', name).catch(() => {});
    }
  }, 60000);

  it('allows an exact destination through the proxy while direct access and other ports stay blocked', async () => {
    await using dir = await sandboxDirectory();
    const upstream = `saturn-egress-test-${randomUUID()}`;
    const runner = createDockerContainerRunner();
    try {
      await docker(
        'run',
        '-d',
        '--pull=never',
        '--name',
        upstream,
        '--network=bridge',
        '--entrypoint=python3',
        image,
        '-m',
        'http.server',
        '8080',
        '--bind',
        '0.0.0.0',
      );
      const address = (
        await docker('inspect', '-f', '{{(index .NetworkSettings.Networks "bridge").IPAddress}}', upstream)
      ).stdout.trim();
      expect(address).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      const manager = createSandboxManager({
        root: dir.root,
        runner,
        logger,
        mode: mode({
          network: 'strict_proxy',
          strictProxy: { image, allowedDestinations: [`${address}:8080`] },
        }),
      });
      const { runId, agentSessionId } = run('real-strict');
      try {
        await manager.activate();
        await manager.ensureMainSandbox(runId, agentSessionId, 'real-strict');
        const labels = { 'saturn.managed': 'true', 'saturn.workspace': computeWorkspaceHash(dir.root) };
        const [network] = await runner.listManagedNetworks!(labels);
        const containers = await runner.listManagedContainers(labels);
        expect(containers).toHaveLength(2);
        const proxy = containers.find(({ labels }) => labels['saturn.role'] === 'egress-proxy')!;
        const workload = containers.find(({ id }) => id !== proxy.id)!;
        expect(
          await docker(
            'network',
            'inspect',
            '-f',
            '{{.Internal}} {{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}',
            network!.name,
          ),
        ).toMatchObject({ stdout: 'true isolated\n' });
        const networks = async (id: string) =>
          Object.keys(
            JSON.parse((await docker('inspect', '-f', '{{json .NetworkSettings.Networks}}', id)).stdout),
          ).sort();
        expect(await networks(workload.id)).toEqual([network!.name]);
        expect(await networks(proxy.id)).toEqual(['bridge', network!.name]);
        const exec = (command: string) =>
          runner.execCaptureBuffer(workload.id, ['/bin/sh', '-c', command], {
            timeoutMs: 8000,
            maxBytes: 1024,
          });
        const viaProxy = await exec(`curl -fsS --max-time 4 -o /dev/null http://${address}:8080/`);
        expect(viaProxy.exitCode, viaProxy.stderr.toString()).toBe(0);
        const tunnel = await exec(
          `curl -fsS --proxytunnel --max-time 4 -o /dev/null http://${address}:8080/`,
        );
        expect(tunnel.exitCode, tunnel.stderr.toString()).toBe(0);
        const denied = await exec(
          `curl -sS --max-time 4 -o /dev/null -w '%{http_code}' http://${address}:8081/`,
        );
        expect(denied.stdout.toString()).toBe('403');
        const direct = `curl -fsS --max-time 2 --noproxy '*' -o /dev/null http://${address}:8080/`;
        expect((await exec(direct)).exitCode).not.toBe(0);
        expect((await exec('ip route show default')).stdout.toString()).toBe('');
        await runner.removeContainer(proxy.id);
        expect((await exec(direct)).exitCode).not.toBe(0);
        expect((await exec(`curl -fsS --max-time 2 -o /dev/null http://${address}:8080/`)).exitCode).not.toBe(
          0,
        );
        await manager.teardownRun(runId, 'completed');
        expect(await runner.listManagedContainers(labels)).toEqual([]);
        expect(await runner.listManagedNetworks!(labels)).toEqual([]);
      } finally {
        await manager.dispose();
      }
    } finally {
      await docker('rm', '-f', upstream).catch(() => {});
    }
  }, 45_000);

  it('uses distinct local proxy ports, CA variables and read-only mounts on ordinary proxy Runs', async () => {
    await using dir = await sandboxDirectory();
    await using ca = await sandboxDirectory();
    const key = path.join(ca.root, 'key.pem');
    const certificate = path.join(ca.root, 'fixture.pem');
    const opensslConfig = path.join(ca.root, 'openssl.cnf');
    await writeFile(opensslConfig, '[req]\ndistinguished_name = dn\n[dn]\n');
    await execute('openssl', [
      'req',
      '-config',
      opensslConfig,
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-days',
      '1',
      '-subj',
      '/CN=fixture.test',
      '-addext',
      'subjectAltName=DNS:fixture.test',
      '-keyout',
      key,
      '-out',
      certificate,
    ]);
    const target = createTlsServer(
      { key: await readFile(key), cert: await readFile(certificate) },
      (_request, response) => response.end('trusted HTTPS'),
    );
    const tlsPort = await listen(target, '127.0.0.1');
    const proxy = (text: string) => {
      const server = createServer((_request, response) => response.end(text));
      server.on('connect', (_request, client, head) => {
        const socket = connect(tlsPort, '127.0.0.1', () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          socket.write(head);
          socket.pipe(client).pipe(socket);
        });
        client.on('error', () => socket.destroy());
        socket.on('error', () => client.destroy());
      });
      return server;
    };
    const first = proxy('proxy one');
    const second = proxy('proxy two');
    const ports = await Promise.all([listen(first), listen(second)]);
    const runner = createDockerContainerRunner();
    const proxyHost = 'host.docker.internal';
    const staticProxy = `http://${proxyHost}:${ports[0]}`;
    const manager = createSandboxManager({
      root: dir.root,
      runner,
      logger,
      mode: mode({
        network: 'proxy',
        proxyUrl: staticProxy,
        extraHosts: process.platform === 'linux' ? { [proxyHost]: 'host-gateway' } : {},
        env: { STATIC_PROXY_MODE: 'kept' },
      }),
    });
    try {
      const dynamic = run('proxy-run');
      const fallback = run('proxy-static');
      let resolves = 0;
      manager.registerConfigProvider('test', '1', {
        id: 'session',
        scope: 'session',
        resolve({ sessionId }) {
          if (sessionId !== 'dynamic') return;
          resolves++;
          return {
            proxyUrl: `http://${proxyHost}:${ports[1]}`,
            env: {
              SSL_CERT_FILE: '/readonly/fixture.pem',
              NODE_EXTRA_CA_CERTS: '/readonly/fixture.pem',
              REQUESTS_CA_BUNDLE: '/readonly/fixture.pem',
              NO_PROXY: 'localhost',
            },
            readonlyMounts: [{ hostPath: certificate, containerPath: '/readonly/fixture.pem' }],
          };
        },
      });
      manager.registerConfigProvider('test', '1', {
        id: 'run',
        scope: 'run',
        resolve({ runId }) {
          return { env: { RUN_MARKER: runId } };
        },
      });
      await manager.activate();
      await Promise.all([
        manager.ensureMainSandbox(dynamic.runId, dynamic.agentSessionId, 'dynamic'),
        manager.ensureMainSandbox(fallback.runId, fallback.agentSessionId, 'static'),
      ]);
      const labels = { 'saturn.managed': 'true', 'saturn.workspace': computeWorkspaceHash(dir.root) };
      const containers = await runner.listManagedContainers(labels);
      expect(containers).toHaveLength(2);
      for (const [job, expectedText] of [
        [dynamic, 'proxy two'],
        [fallback, 'proxy one'],
      ] as const) {
        const match = containers.find(({ labels }) => labels['saturn.run'] === job.runId)!;
        const exec = (command: string) =>
          runner.execCaptureBuffer(match.id, ['/bin/sh', '-c', command], { timeoutMs: 8000, maxBytes: 4096 });
        const fetched = await exec('curl -fsS --max-time 4 http://fixture.test/');
        expect(fetched.exitCode, fetched.stderr.toString()).toBe(0);
        expect(fetched.stdout.toString()).toBe(expectedText);
        const env = (await exec('env')).stdout.toString();
        expect(env).toContain(`RUN_MARKER=${job.runId}\n`);
        expect(env).toContain('STATIC_PROXY_MODE=kept\n');
        if (job === dynamic) {
          for (const variable of ['SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE'])
            expect(env).toContain(`${variable}=/readonly/fixture.pem\n`);
          expect(env).toContain('NO_PROXY=localhost\n');
          const tls = await exec('curl -fsS --max-time 4 --cacert "$SSL_CERT_FILE" https://fixture.test/');
          expect(tls.exitCode, tls.stderr.toString()).toBe(0);
          expect(tls.stdout.toString()).toBe('trusted HTTPS');
          expect((await exec('printf x >> /readonly/fixture.pem')).exitCode).not.toBe(0);
        } else {
          expect(env).not.toContain('REQUESTS_CA_BUNDLE=/readonly/fixture.pem');
        }
      }
      const reuse = run('proxy-same-session');
      await manager.teardownRun(dynamic.runId, 'completed');
      await manager.ensureMainSandbox(reuse.runId, reuse.agentSessionId, 'dynamic');
      expect(resolves).toBe(1);
    } finally {
      await manager.dispose();
      await Promise.all([first, second, target].map(close));
    }
  }, 45_000);
});

async function listen(server: ReturnType<typeof createServer>, host = '0.0.0.0') {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  return (server.address() as AddressInfo).port;
}

function close(server: ReturnType<typeof createServer>) {
  server.closeAllConnections();
  return new Promise<void>((resolve) => server.close(() => resolve()));
}
