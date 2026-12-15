"""Check the Windows launcher actually shipped inside the runtime-host tarball."""
from hashlib import sha256
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile


def main():
    host = Path(__file__).resolve().parents[1] / "apps" / "runtime-host"
    with tempfile.TemporaryDirectory() as output:
        subprocess.run(
            [shutil.which("pnpm") or "pnpm", "pack", "--pack-destination", output],
            cwd=host, check=True, stdout=subprocess.DEVNULL,
        )
        archive, = Path(output).glob("*.tgz")
        with tarfile.open(archive) as package:
            binary = "package/dist/saturn-native.exe"
            data = package.extractfile(binary).read()
            digest = sha256(data).hexdigest()
            if not data.startswith(b"MZ") or digest != package.extractfile(binary + ".sha256").read().decode("ascii"):
                raise ValueError("Invalid Windows helper or checksum")
            if digest != sha256((host / "dist/saturn-native.exe").read_bytes()).hexdigest():
                raise ValueError("Tarball does not contain the tested helper")
        print(f"Verified Windows helper in {archive.name}")


if __name__ == "__main__":
    main()
