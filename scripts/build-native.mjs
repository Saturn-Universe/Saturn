import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

if (process.platform !== 'win32') {
  console.log('Install the distribution bubblewrap package and run saturn sandbox doctor.');
} else {
  const cwd = path.resolve(import.meta.dirname, '../native/windows');
  const result = spawnSync('cargo', ['build', '--release', '--locked', '--target-dir', 'target'], {
    cwd,
    stdio: 'inherit',
    shell: false,
  });
  if (result.status !== 0) throw result.error ?? new Error('Cannot build the Windows sandbox helper');
  const destination = path.resolve(import.meta.dirname, '../apps/runtime-host/dist/saturn-native.exe');
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(path.join(cwd, 'target/release/saturn-native.exe'), destination);
  writeFileSync(
    destination + '.sha256',
    createHash('sha256').update(readFileSync(destination)).digest('hex'),
  );
}
