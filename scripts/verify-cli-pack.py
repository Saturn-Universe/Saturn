"""Check the tarball produced from the same CLI workspace used by recursive publish."""
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

CLI = Path(__file__).resolve().parents[1] / "apps/cli"


def main():
    with tempfile.TemporaryDirectory() as output:
        subprocess.run(
            [shutil.which("pnpm") or "pnpm", "pack", "--pack-destination", output],
            cwd=CLI, check=True, stdout=subprocess.DEVNULL,
        )
        archive, = Path(output).glob("*.tgz")
        with tarfile.open(archive) as package:
            readme = package.extractfile("package/README.md").read().decode("utf-8")
            manifest = json.load(package.extractfile("package/package.json"))
            expected = json.loads((CLI / "package.json").read_text(encoding="utf-8"))
            if manifest["name"] != expected["name"] or manifest["version"] != expected["version"]:
                raise ValueError("Unexpected CLI package identity")
            package.getmember("package/dist/index.js")
            if any(name.startswith('@saturn-universe/web') for name in manifest['dependencies']):
                raise ValueError("CLI must not install Web")
            if any(name.startswith('package/dist/web-') for name in package.getnames()):
                raise ValueError("CLI ships Web implementation files")
            for text in ("Node.js 26", "npm install -g @saturn-universe/cli", "/provider", "/model",
                         "https://github.com/Saturn-Universe/Saturn", "https://saturn-universe.github.io/"):
                if text not in readme:
                    raise ValueError(f"Missing CLI README content: {text}")
        print(f"Checked {archive.name} and its README")
        subprocess.run(
            [shutil.which("pnpm") or "pnpm", "pack", "--pack-destination", output],
            cwd=CLI.parent / 'web', check=True, stdout=subprocess.DEVNULL,
        )
        web, = Path(output).glob("saturn-universe-web-*.tgz")
        with tarfile.open(web) as package:
            spec = json.load(package.extractfile("package/package.json"))
            if ('@saturn-universe/cli' in spec['dependencies'] or spec.get('private')
                    or spec['version'] != manifest['saturnWebVersion']
                    or spec['saturnRuntimeVersion'] != expected['version']
                    or spec['dependencies']['@saturn-universe/runtime-host'] != expected['version'] or
                    spec['bin']['saturn-web'].removeprefix('./') != 'dist/index.js'):
                raise ValueError("Expected independent Web launcher")
            for item in ('index.js', 'web-service.js', 'web-daemon.js', 'ui/index.html'):
                package.getmember('package/dist/' + item)
        print(f"Checked {web.name} and standalone launcher")
        subprocess.run(
            [shutil.which("pnpm") or "pnpm", "pack", "--pack-destination", output],
            cwd=CLI.parent / 'web-gateway', check=True, stdout=subprocess.DEVNULL,
        )
        gateway, = Path(output).glob("saturn-universe-web-gateway-*.tgz")
        with tarfile.open(gateway) as package:
            if any(name.startswith('package/dist/ui/') for name in package.getnames()):
                raise ValueError("Gateway still embeds frontend assets")


if __name__ == "__main__":
    main()
