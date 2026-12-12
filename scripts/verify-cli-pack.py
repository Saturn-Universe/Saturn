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
            for text in ("Node.js 26", "npm install -g @saturn-universe/cli", "/provider", "/model",
                         "https://github.com/Saturn-Universe/Saturn", "https://saturn-universe.github.io/"):
                if text not in readme:
                    raise ValueError(f"Missing CLI README content: {text}")
        print(f"Checked {archive.name} and its README")


if __name__ == "__main__":
    main()
