"""Exercise an unpacked platform archive from outside the source checkout."""
import argparse
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import stat
import sqlite3
import subprocess
import tempfile
from urllib.parse import urljoin
from urllib.request import build_opener, ProxyHandler
from zipfile import ZipFile


class WebAssets(HTMLParser):
    """Follow the generated entry points, including Vite's content hashes."""
    def __init__(self):
        super().__init__()
        self.assets = []

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == 'script' and attributes.get('src'):
            self.assets.append(('script', attributes['src']))
        if tag == 'link' and attributes.get('rel') in ('stylesheet', 'icon', 'modulepreload'):
            self.assets.append((attributes['rel'], attributes['href']))


def check_web_assets(opener, base):
    with opener.open(base, timeout=5) as response:
        page = response.read().decode('utf-8')
    if 'Saturn Workspace' not in page:
        raise RuntimeError('Packaged Web gateway did not serve the built UI')
    parser = WebAssets()
    parser.feed(page)
    if not {'script', 'stylesheet', 'icon'} <= {kind for kind, _ in parser.assets}:
        raise RuntimeError('WebUI entry point is missing a script, stylesheet or icon')
    # Theme-specific artwork is selected by React, not the HTML entry point.
    artwork = [('wordmark', f'/saturn-wordmark-{theme}.png') for theme in ('light', 'dark')]
    valid = {'script': ('text/javascript', 'application/javascript'),
             'modulepreload': ('text/javascript', 'application/javascript'),
             'icon': ('image/png',), 'wordmark': ('image/png',), 'stylesheet': ('text/css',)}
    for kind, asset in parser.assets + artwork:
        url = urljoin(base, asset)
        if not url.startswith(base):
            raise RuntimeError('WebUI assets must be served by the gateway')
        with opener.open(url, timeout=5) as response:
            mime = response.headers.get_content_type()
            content = response.read()
            if mime not in valid[kind] or not content:
                raise RuntimeError(f'Invalid packaged WebUI {kind}: {asset}')
            if mime == 'image/png' and not content.startswith(b'\x89PNG\r\n\x1a\n'):
                raise RuntimeError(f'Invalid packaged WebUI PNG: {asset}')


def verify(archive, node, scenarios, web_browser=False, web_archive=None):
    # Keep socket paths below the POSIX sockaddr_un length limit.
    with tempfile.TemporaryDirectory(prefix='saturn-dist-') as temp:
        root = Path(temp)
        package = root / 'app'
        work = root / 'work'
        work.mkdir()
        with ZipFile(archive) as zip_file:
            standalone = 'saturn-web' in zip_file.namelist()
            name = 'saturn-web' if standalone else 'saturn'
            unix_shim = zip_file.getinfo(name)
            unix_mode = unix_shim.external_attr >> 16
            if unix_shim.create_system != 3 or not (unix_mode & stat.S_IXUSR):
                raise RuntimeError('Archive is missing execute permission on the Unix launcher')
            zip_file.extractall(package)
        launcher = [node, str(package / (name + '.mjs'))]
        saturn_home = root / 'saturn-home'
        saturn_home.mkdir()
        env = {k: v for k, v in os.environ.items() if not k.startswith('SATURN_PROVIDER_') and k != 'NODE_PATH'}
        env['SATURN_ENABLE_REAL_PROVIDER_SMOKE'] = '0'
        env['SATURN_HOME'] = str(saturn_home)

        for shim in (name, name + '.cmd', name + '.ps1'):
            if not (package / shim).is_file():
                raise RuntimeError(f'Missing CLI shim {shim} in archive')
        if node == 'node':
            if os.name == 'posix':
                (package / name).chmod(stat.S_IMODE(unix_mode))
                shim_command = [str(package / name), 'help']
            else:
                shim_command = ['cmd.exe', '/d', '/c', name + '.cmd', 'help']
            shim_help = subprocess.run(shim_command, cwd=package, env=env, timeout=30, capture_output=True, check=True)
        def command(*args, success=True, cwd=root):
            proc = subprocess.run([*launcher, *map(str, args)], cwd=cwd, env=env, capture_output=True,
                                  timeout=30, encoding='utf-8')
            if (proc.returncode == 0) != success:
                raise RuntimeError(f'{args[0]} exit {proc.returncode}: {proc.stderr[:500]}')
            return proc.stdout

        scope = package / 'node_modules/@saturn-universe'
        release = json.loads((package / 'release.json').read_text(encoding='utf-8'))
        if command('--version').strip() != release['version']:
            raise RuntimeError('Launcher version does not match product version')
        if standalone:
            if (scope / 'web-gateway/dist/ui').exists():
                raise RuntimeError('Web assets duplicated in gateway')
            if (scope / 'cli').exists() or 'saturn-web' not in command('--help'):
                raise RuntimeError('Expected a standalone Web distribution')
            try:
                login = json.loads(command('--json', cwd=work))['result']['webLogin']
                status = json.loads(command('status', '--json', cwd=work))['result']['webGateway']
                if status['pid'] != login['pid']:
                    raise RuntimeError('Web launcher did not reuse its gateway')
                check_web_assets(build_opener(ProxyHandler({})), status['url'])
            finally:
                command('shutdown', cwd=work)
                command('host', 'shutdown', cwd=work)
            print(json.dumps({'archive': str(archive), 'standaloneWeb': True}))
            return
        if any((scope / 'cli/dist').glob('web-*')):
            raise RuntimeError('CLI contains Web launcher code')
        if (scope / 'web').exists() or (scope / 'web-gateway').exists():
            raise RuntimeError('CLI archive unexpectedly includes Web')
        missing = subprocess.run([*launcher, 'web'], cwd=work, env=env, capture_output=True,
                                 timeout=30, encoding='utf-8')
        if missing.returncode == 0 or 'npm install -g @saturn-universe/web' not in missing.stderr:
            raise RuntimeError('Missing Web installation guidance')
        if web_browser and not web_archive:
            raise RuntimeError('--web-browser requires the matching --web-archive')
        if web_archive:
            verify(web_archive, node, False)
            # Reject incompatible siblings before importing any of their code.
            sibling = scope / 'web'
            sibling.mkdir()
            metadata = sibling / 'package.json'
            cli_spec = json.loads((scope / 'cli/package.json').read_text(encoding='utf-8'))
            metadata.write_text(json.dumps({'name': '@saturn-universe/web', 'version': cli_spec['saturnWebVersion'],
                                            'saturnRuntimeVersion': '0.0.0-mismatch'}), encoding='utf-8')
            mismatch = subprocess.run([*launcher, 'web'], cwd=work, env=env, capture_output=True,
                                      timeout=30, encoding='utf-8')
            if mismatch.returncode == 0 or '版本不一致' not in mismatch.stderr:
                raise RuntimeError('Expected actionable version mismatch')
            metadata.unlink()
            sibling.rmdir()
            with ZipFile(web_archive) as web_zip:
                info = json.loads(web_zip.read('release.json'))
                cli_info = json.loads((package / 'release.json').read_text(encoding='utf-8'))
                if info.get('product') != 'web' or any(info[k] != cli_info[k] for k in
                                                       ('runtimeVersion', 'os', 'arch', 'abi', 'sourceSha256')):
                    raise RuntimeError('Web and CLI archives must be from the same build')
                # Exercise a side-by-side install without replacing the CLI or its dependencies.
                for entry in web_zip.namelist():
                    if not (package / entry).exists():
                        web_zip.extract(entry, package)

        top_help = command('--help')
        builtins = json.loads(command('mode', 'list', '--json'))['builtins']
        if builtins != ['default@1']:
            raise RuntimeError(f'Unexpected packaged built-in Modes: {builtins}')
        if top_help != command('help') or top_help != command('-h') or 'saturn mcp' not in top_help:
            raise RuntimeError('Packaged CLI help aliases disagree')
        if node == 'node' and shim_help.stdout.decode('utf-8').replace('\r\n', '\n') != top_help:
            raise RuntimeError('Packaged shell shim help differs from the CLI')
        if command('help', 'mcp') != command('mcp', '--help'):
            raise RuntimeError('Packaged MCP help aliases disagree')
        if command('help', 'mcp', 'add') != command('mcp', 'add', '--help'):
            raise RuntimeError('Packaged MCP add help aliases disagree')
        if 'saturn mcp add' not in command('mcp', 'add', '--help'):
            raise RuntimeError('Packaged MCP add help is missing its usage')
        web_help = command('web', '--help')
        if web_help != command('help', 'web') or not all(note in web_help for note in (
                'saturn web org init', '--org-mode', '--public-origin', 'saturn shutdown web')):
            raise RuntimeError('Packaged Web gateway help is missing setup instructions')

        def cli(workspace, *args):
            return json.loads(command('cli', workspace, *args, '--json'))['result']

        if web_archive:
            guide = (package / 'docs/web-gateway.md').read_text(encoding='utf-8')
            if not all(example in guide for example in ('saturn web --open', 'nginx -t', 'caddy validate')):
                raise RuntimeError('Packaged Web guide is missing setup or proxy examples')

            try:
                login = json.loads(command('web', '--port', '0', '--json'))['result']['webLogin']
                web = json.loads(command('status', '--json'))['result']['webGateway']
                if (web['status'] != 'running' or web['pid'] != login['pid']
                        or not login['url'].startswith(web['url'] + '?token=')):
                    raise RuntimeError('Packaged Web gateway did not report readiness')
                opener = build_opener(ProxyHandler({}))
                check_web_assets(opener, web['url'])
            finally:
                command('shutdown', 'web', '--json')
            if (saturn_home / 'web-gateway.json').exists():
                raise RuntimeError('Packaged Web gateway did not remove daemon state')

        if web_browser:
            web_dir = Path(__file__).resolve().parents[1] / 'apps/web'
            for suite in ('gateway', 'providers'):
                subprocess.run([node, str(web_dir / f'e2e/{suite}.mjs'), str(package / (name + '.mjs'))],
                               cwd=root, env=env, check=True, timeout=300)
            # Feed deterministic API fixtures to the shipped UI, never the checkout's dist.
            ui = package / 'node_modules/@saturn-universe/web/dist/ui'
            for suite in ('navigation', 'settings', 'identity', 'workspace', 'tasks', 'resources', 'recovery'):
                subprocess.run([node, f'e2e/{suite}.mjs'], cwd=web_dir,
                               env={**env, 'SATURN_TEST_WEB_UI': str(ui)}, check=True, timeout=180)

        def with_host(workspace, check, *args, cwd=root):
            with subprocess.Popen([*launcher, 'host', *map(str, args)], cwd=cwd, env=env, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, encoding='utf-8') as host:
                try:
                    with ThreadPoolExecutor(1) as pool:
                        ready = pool.submit(host.stdout.readline)
                        try:
                            line = ready.result(timeout=30)
                        finally:
                            if not ready.done():
                                host.kill()
                    try:
                        status = json.loads(line)
                    except json.JSONDecodeError as error:
                        raise RuntimeError('Packaged Host did not return a JSON ready response') from error
                    if not isinstance(status, dict) or status.get('ready') is not True:
                        raise RuntimeError('Packaged Host did not report readiness')
                    result = check()
                    cli(workspace, 'shutdown')
                    if host.wait(timeout=15):
                        raise RuntimeError('Packaged Host failed to stop')
                    return result
                finally:
                    if host.poll() is None:
                        host.kill()

        backup = root / 'backup' / 'runtime.sqlite'

        def initialize():
            workspace_id = cli(work, 'init')['workspaceId']
            pwd_status = json.loads(command('status', '--json', cwd=work))
            if not pwd_status.get('ok') or 'epoch' not in pwd_status.get('result', {}):
                raise RuntimeError('pwd-default status --json failed')
            cli(work, 'session', '--title', 'Packaged session')
            command('backup', work, backup, success=False)
            return workspace_id

        workspace_id = with_host(work, initialize, '--mode', 'default@1', cwd=work)
        command('compact', work)
        query_file = root / 'query.sqlite'
        command('export-sqlite', work, query_file)
        with closing(sqlite3.connect(query_file)) as query:
            if not query.execute('SELECT count(*) FROM events_decoded WHERE json_valid(payload_json)').fetchone()[0]:
                raise RuntimeError('Packaged SQLite export is missing its event history')
        command('backup', work, backup)
        command('restore', work, backup, success=False)
        [runtime_db] = (saturn_home / 'workspaces').glob('*/runtime.sqlite')
        runtime_db.parent.rename(root / 'saved-state')
        restored = json.loads(command('restore', work, backup))
        if (restored['eventCount'] <= 0
                or with_host(work, lambda: cli(work, 'init')['workspaceId'],
                             work, '--mode', 'default@1') != workspace_id):
            raise RuntimeError('Restore did not reproduce original workspace')
        dashed = root / '-workspace'
        dashed.mkdir()
        with_host(dashed, lambda: cli(dashed, 'status'), dashed.name, '--mode', 'default@1')

        plugin_results = {}
        checkout = Path(__file__).resolve().parent.parent
        subprocess.run([node, 'scripts/verify-release-compat.mjs', str(package)], cwd=checkout, env=env, check=True)
        if scenarios:
            vitest = [node, 'node_modules/vitest/vitest.mjs', 'run']
            release_env = {**env, 'SATURN_TEST_RELEASE': str(package)}
            timings_file = root / 'host-ready.json'
            subprocess.run([*vitest, 'tests/external-plugins.test.ts'], cwd=checkout,
                           env={**release_env, 'SATURN_TEST_HOST_READY_REPORT': str(timings_file)}, check=True)
            timings = json.loads(timings_file.read_text(encoding='utf-8'))
            if (timings.keys() != {'baseline', 'trustedExternalPlugin'}
                    or any(type(value) is not int or value <= 0 for value in timings.values())):
                raise RuntimeError('Invalid hostReadyMs in external plugin scenario report')
            print(f"hostReadyMs (ms): baseline={timings['baseline']}, "
                  f"trustedExternalPlugin={timings['trustedExternalPlugin']}", flush=True)
            subprocess.run([*vitest,
                            'tests/cli-single-agent.test.ts',
                            'tests/cli-mcp-approval.test.ts',
                            'tests/cli-team-tree.test.ts',
                            *(['tests/web-gateway-cli.test.ts'] if web_archive else [])],
                           cwd=checkout, env=release_env, check=True)
            plugin_results.update({
                'externalPlugins': {'trustedRegistrar': True, 'workspaceRejected': True,
                                    'sharedCordis': True, 'duplicateCordisRejected': True},
                'hostReadyMs': timings,
            })
        print(json.dumps({'archive': str(archive), 'startup': True, 'cli': True, 'webGateway': bool(web_archive), 'backup': True,
                          'dashPrefixedWorkspace': True, 'webBrowser': web_browser,
                          'restore': True, 'restoredEvents': restored['eventCount'], 'scenarios': scenarios,
                          **plugin_results}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('--node', default='node')
    parser.add_argument('--web-archive', type=Path, help='Also check Web alone and alongside the CLI')
    parser.add_argument('--web-browser', action='store_true',
                        help='Run the Playwright gateway, provider and UI workflows against the unpacked archive')
    checks = parser.add_mutually_exclusive_group()
    checks.add_argument('--core-only', action='store_true',
                        help='Exercise the launcher, default Host, CLI, backup, restore and database compatibility')
    checks.add_argument('--scenarios', action='store_true',
                        help='Run single-agent, MCP, team and external plugin CLI tests against the extracted release')
    args = parser.parse_args()
    verify(args.archive, args.node, args.scenarios, args.web_browser, args.web_archive)
