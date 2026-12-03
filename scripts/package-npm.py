"""Create the publishable @saturn-universe/cli npm workspace package."""

from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "apps" / "cli"


def load_manifest(directory: Path) -> dict:
    return json.loads((directory / "package.json").read_text(encoding="utf-8"))


def create_package(output: Path, version: str | None, force: bool) -> None:
    if output.exists():
        if not force:
            raise FileExistsError(f"Output directory already exists: {output}. Use --force to replace it.")
        shutil.rmtree(output)
    cli_manifest = load_manifest(CLI)
    output.mkdir(parents=True, exist_ok=True)
    shutil.copytree(CLI / "dist", output / "dist")
    shutil.copy2(ROOT / "README.md", output / "README.md")
    shutil.copy2(ROOT / "LICENSE", output / "LICENSE")

    package_version = version or cli_manifest["version"]
    dependencies = {
        name: package_version if value == "workspace:*" else value
        for name, value in cli_manifest.get("dependencies", {}).items()
    }
    manifest = {
        "name": cli_manifest["name"],
        "version": package_version,
        "description": cli_manifest["description"],
        "license": cli_manifest["license"],
        "type": "module",
        "files": ["dist", "README.md", "LICENSE"],
        "bin": {"saturn": "./dist/index.js"},
        "engines": {"node": ">=26.0.0"},
        "repository": {
            "type": "git",
            "url": "git+https://github.com/Saturn-Universe/Saturn.git",
            "directory": "apps/cli",
        },
        "dependencies": dependencies,
    }
    (output / "package.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--version")
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()
    create_package(args.output.resolve(), args.version, args.force)
    print(args.output.resolve())
