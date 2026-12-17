"""Build and package the workspace with its installed native production dependencies."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent.parent
MODULES = Path('node_modules')
PLUGIN_SDK = '@saturn-universe/plugin-sdk'
CORDIS = '@deepseek-ai/cordis'
WORKSPACE_GENERATED_DIRS = {
    '.tmp', 'coverage', '.vite', '.vite-temp', '.vitest', '.vitest-cache',
    '.pnpm-store', '.npm-cache', '.saturn', '__pycache__',
}
WORKSPACE_GENERATED_SUFFIXES = (
    '.tsbuildinfo', '.sqlite-shm', '.sqlite-wal', '.sqlite-journal',
    '.sqlite3-shm', '.sqlite3-wal', '.sqlite3-journal',
)


def manifest(directory):
    return json.loads((directory / 'package.json').read_text(encoding='utf-8'))


def workspace_directories(node):
    paths = json.loads(subprocess.check_output(
        [node, 'scripts/workspace-packages.mjs'], cwd=ROOT, encoding='utf-8',
    ))
    return {ROOT / relative for relative in paths}


def package_files(source, extra_exclusions=(), root_exclusions=()):
    excluded = {'node_modules', '.git', *extra_exclusions}
    for directory, subdirs, names in os.walk(source):
        here = Path(directory)
        exclusions = excluded.union(root_exclusions) if here == source else excluded
        subdirs[:] = sorted(name for name in subdirs
                            if name not in exclusions and not (here / name).is_junction())
        for name in sorted(names):
            filename = here / name
            if not name.startswith('.env') and not filename.is_symlink():
                yield filename


def release_source_files(workspace):
    files = {ROOT / name for name in (
        'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json',
        'README.md', 'docs/remote-access.md', 'docs/web-gateway.md',
        'scripts/release-entry.mjs', 'scripts/build.mjs', 'scripts/workspace-packages.mjs',
        'scripts/verify-all.mjs', 'scripts/package-release.py', 'scripts/verify-release.py',
        'scripts/verify-release-compat.mjs',
    )}
    for directory in workspace:
        children = package_files(
            directory, WORKSPACE_GENERATED_DIRS, root_exclusions=('dist',),
        )
        files.update(filename for filename in children
                     if not filename.name.endswith(WORKSPACE_GENERATED_SUFFIXES))
    return files


def source_digest(files):
    digest = hashlib.sha256()
    for source in sorted(files, key=lambda file: file.relative_to(ROOT).as_posix()):
        name = source.relative_to(ROOT).as_posix().encode()
        content = source.read_bytes()
        if b'\0' not in content:
            content = content.replace(b'\r\n', b'\n')
        digest.update(name + b'\0' + hashlib.sha256(content).digest())
    return digest.hexdigest()


def require_source_inputs(inputs, files):
    missing = {ROOT / filename for filename in inputs} - files
    if missing:
        names = ', '.join(sorted(filename.relative_to(ROOT).as_posix() for filename in missing))
        raise RuntimeError(f'Compiler inputs outside the release source snapshot: {names}')


def dependency_source(package, name):
    for directory in (package, *package.parents):
        if not directory.is_relative_to(ROOT):
            break
        candidate = directory / 'node_modules' / name
        if (candidate / 'package.json').is_file():
            return candidate.resolve()
    return None


def add_package(archive, source, destination):
    for filename in package_files(source):
        archive.write(filename, destination / filename.relative_to(source))


def add_local_package(archive, source, destination, outputs):
    if 'index.js' not in outputs:
        raise FileNotFoundError(f'Missing build output for {source}')
    archive.write(source / 'package.json', destination / 'package.json')
    for relative, expected_hash in sorted(outputs.items()):
        filename = source / 'dist' / relative
        if filename.is_symlink():
            raise RuntimeError(f'Build output changed: {filename}')
        content = filename.read_bytes()
        if hashlib.sha256(content).hexdigest() != expected_hash:
            raise RuntimeError(f'Build output changed: {filename}')
        info = ZipInfo.from_file(filename, (destination / 'dist' / relative).as_posix())
        archive.writestr(info, content, compress_type=archive.compression, compresslevel=archive.compresslevel)


def plugin_runtime_metadata(archive, installed, node, staging):
    specs = {
        destination: json.loads(archive.read((destination / 'package.json').as_posix()))
        for destination in installed
    }
    for name in (PLUGIN_SDK, CORDIS, 'import-meta-resolve', 'semver'):
        if MODULES / name not in specs:
            raise ValueError(f'Missing top-level plugin dependency: {name}')
    for name in (PLUGIN_SDK, CORDIS):
        copies = [destination for destination, spec in specs.items() if spec['name'] == name]
        if copies != [MODULES / name]:
            raise ValueError(f'Release must contain a single top-level copy of {name}')

    # Load the shipped module graph using Node's normal package resolution.
    archive.extractall(staging, members=[name for name in archive.namelist() if name.startswith('node_modules/')])
    metadata = json.loads(subprocess.check_output([
        node, '--input-type=module', '-e', '''
const sdk = await import(process.argv[1]);
console.log(JSON.stringify({
  pluginApiVersion: sdk.SATURN_PLUGIN_API_VERSION,
  pluginSdkVersion: sdk.SATURN_PLUGIN_SDK_VERSION,
  cordisVersion: sdk.SUPPORTED_CORDIS_VERSION,
}));
''', PLUGIN_SDK,
    ], cwd=staging, text=True))
    if (type(metadata.get('pluginApiVersion')) is not int
            or metadata.get('pluginSdkVersion') != specs[MODULES / PLUGIN_SDK]['version']
            or metadata.get('cordisVersion') != specs[MODULES / CORDIS]['version']):
        raise ValueError('Built plugin SDK API or versions do not match the release dependencies')
    return metadata


def package(output, node, verify_workspace=False, product='both'):
    if os.path.dirname(node):
        node = os.path.abspath(node)
    runtime = json.loads(subprocess.check_output([node, '-p',
        'JSON.stringify({os:process.platform,arch:process.arch,node:process.versions.node,abi:process.versions.modules})'], text=True))
    output.mkdir(parents=True, exist_ok=True)
    workspace = workspace_directories(node)
    sources = release_source_files(workspace)
    source_sha = source_digest(sources)
    version = manifest(ROOT)['version']
    with tempfile.TemporaryDirectory(dir=output) as temp:
        build_manifest = Path(temp) / 'build-outputs.json'
        subprocess.run(
            [node, 'scripts/verify-all.mjs', '--all' if verify_workspace else 'build'],
            cwd=ROOT, stdout=sys.stderr, check=True,
            env={**os.environ, 'SATURN_RELEASE_BUILD_MANIFEST': str(build_manifest)},
        )
        if source_digest(release_source_files(workspace_directories(node))) != source_sha:
            raise RuntimeError('Release sources changed during build')
        receipt = json.loads(build_manifest.read_text(encoding='utf-8'))
        require_source_inputs(receipt['inputs'], sources)
        build_outputs = receipt['outputs']
        for name in (('cli', 'web') if product == 'both' else (product,)):
            write_product(name, output, node, runtime, workspace, source_sha, version, build_outputs)


def write_product(product, output, node, runtime, workspace, source_sha, version, build_outputs):
    shim = 'saturn-web' if product == 'web' else 'saturn'
    product_version = manifest(ROOT / 'apps' / product)['version']
    target = output / f"{shim}-{product_version}-{runtime['os']}-{runtime['arch']}.zip"
    if target.exists():
        raise FileExistsError(target)
    # Prefer a shared top-level copy; install a conflicting version at its requesting package.
    top = MODULES
    installed = {}
    pending = []

    def require(source, name, parent=None):
        candidates = [top / name]
        if parent:
            candidates = [d / 'node_modules' / name for d in (parent, *parent.parents)
                          if d != Path('.') and d.name != 'node_modules'] + candidates
        for candidate in candidates:
            if candidate in installed:
                if installed[candidate] == source:
                    return
                break
        destination = top / name if top / name not in installed else candidates[0]
        if destination in installed:
            raise ValueError(f'Conflicting dependencies at {destination}')
        installed[destination] = source
        pending.append((source, destination))

    for directory in (f'apps/{product}', 'apps/runtime-host'):
        source = ROOT / directory
        require(source, manifest(source)['name'])
    with tempfile.TemporaryDirectory(dir=output) as temp:
        staged = Path(temp) / target.name
        with ZipFile(staged, 'x', compression=ZIP_DEFLATED, compresslevel=5) as archive:
            while pending:
                source, destination = pending.pop(0)
                spec = manifest(source)
                if source in workspace:
                    add_local_package(archive, source, destination, build_outputs.get(spec['name'], {}))
                elif spec['name'].startswith('@saturn-universe/'):
                    raise ValueError(f"Release dependency {spec['name']} is outside the workspace: {source}")
                else:
                    add_package(archive, source, destination)
                optional = set(spec.get('optionalDependencies', {}))
                optional.update(n for n, meta in spec.get('peerDependenciesMeta', {}).items() if meta.get('optional'))
                names = set(spec.get('dependencies', {})) | set(spec.get('peerDependencies', {})) | optional
                for name in sorted(names):
                    dep = dependency_source(source, name)
                    if dep:
                        require(dep, name, destination)
                    elif name not in optional:
                        raise ValueError(f"{spec['name']} requires missing {name}")
            host = ROOT / 'apps/runtime-host'
            if product == 'web':
                archive.getinfo((top / '@saturn-universe/web/dist/ui/index.html').as_posix())
                if top / '@saturn-universe/cli' in installed:
                    raise ValueError('Web must not depend on CLI')
            elif any(manifest(src)['name'] in ('@saturn-universe/web-gateway', '@saturn-universe/web')
                     for src in installed.values()):
                raise ValueError('CLI must not depend on Web')
            for source in (host / 'src/cordis').rglob('*.ts'):
                if source.name.endswith(('.test.ts', '.d.ts')):
                    continue
                built = source.relative_to(host / 'src').with_suffix('.js')
                archive.getinfo((top / '@saturn-universe/runtime-host' / 'dist' / built).as_posix())
            archive.write(ROOT / 'scripts/release-entry.mjs', shim + '.mjs')
            archive.writestr(shim + '.cmd', f'@echo off\r\nsetlocal\r\nnode "%~dp0{shim}.mjs" %*\r\n')
            archive.writestr(
                shim + '.ps1',
                f"$ErrorActionPreference = 'Stop'\r\n& node (Join-Path $PSScriptRoot '{shim}.mjs') @args\r\nexit $LASTEXITCODE\r\n",
            )
            unix_shim = ZipInfo(shim)
            unix_shim.create_system = 3
            unix_shim.external_attr = (0o100755 & 0xFFFF) << 16
            archive.writestr(
                unix_shim,
                f'#!/usr/bin/env sh\nset -eu\nBASEDIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec node "$BASEDIR/{shim}.mjs" "$@"\n',
                compress_type=ZIP_DEFLATED,
            )
            archive.write(ROOT / 'README.md', 'README.md')
            archive.write(ROOT / 'docs/remote-access.md', 'docs/remote-access.md')
            if product == 'web':
                archive.write(ROOT / 'docs/web-gateway.md', 'docs/web-gateway.md')
        with ZipFile(staged, 'a', compression=ZIP_DEFLATED, compresslevel=5) as archive:
            metadata = plugin_runtime_metadata(archive, installed, node, Path(temp) / 'runtime')
            archive.writestr('release.json', json.dumps({
                'product': product, 'version': product_version, 'runtimeVersion': version, 'sourceSha256': source_sha, **runtime, **metadata,
            }, indent=2))
        if source_digest(release_source_files(workspace_directories(node))) != source_sha:
            raise RuntimeError('Release sources changed during packaging')
        # Publish only a complete archive and refuse an existing release.
        os.link(staged, target)
    with target.open('rb') as stream:
        checksum = hashlib.file_digest(stream, 'sha256').hexdigest()
    print(f"{target} ({len(installed)} packages, {platform.system()}, sha256={checksum})")


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--node', default='node')
    parser.add_argument('--verify', action='store_true', help='Run the full workspace checks before packaging')
    parser.add_argument('--product', choices=['cli', 'web', 'both'], default='both')
    args = parser.parse_args()
    package(args.output.resolve(), args.node, args.verify, args.product)
