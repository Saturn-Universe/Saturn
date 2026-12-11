import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pipeScriptArgs, windowsPowerShell } from '@saturn-universe/protocol';
import { CommandError, UsageError } from './cli-diagnostics.js';

async function setWindowsDirectoryAccess(dir: string, create: boolean) {
  const script = `
$dir=[IO.DirectoryInfo]::new($env:SATURN_PRIVATE_DIRECTORY)
$me=[Security.Principal.WindowsIdentity]::GetCurrent().User
$rule=[Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
if (${create ? '$true' : '$false'} -and -not $dir.Exists) {
  $security=[Security.AccessControl.DirectorySecurity]::new()
  $security.SetOwner($me)
  $security.SetAccessRuleProtection($true,$false)
  $security.AddAccessRule($rule)
  $dir.Create($security)
  $dir.Refresh()
}
if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Credential directory is a reparse point'}
$acl=$dir.GetAccessControl()
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $me) {throw 'Credential directory owner mismatch'}
$acl.SetAccessRuleProtection($true,$false)
foreach ($existing in @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))) {$acl.RemoveAccessRuleSpecific($existing)}
$acl.AddAccessRule($rule)
$dir.SetAccessControl($acl)`;
  try {
    await promisify(execFile)(windowsPowerShell(), pipeScriptArgs(script), {
      windowsHide: true,
      env: { ...process.env, SATURN_PRIVATE_DIRECTORY: dir },
    });
  } catch {
    throw new CommandError(
      'CREDENTIAL_DIRECTORY_UNAVAILABLE',
      '无法设置凭据目录的 Windows 权限，请检查目录是否由当前账户拥有。',
    );
  }
}

export async function accessDirectory(workspace?: string) {
  const configured = process.env.SATURN_ACCESS_DIR ?? path.join(homedir(), '.saturn', 'access');
  if (!path.isAbsolute(configured)) throw new UsageError('SATURN_ACCESS_DIR 必须是绝对路径。');
  const root = workspace ? await realpath(workspace) : undefined;
  const dir = path.resolve(configured);
  const contained = (parent: string, child: string) => {
    const rel = path.relative(parent, child);
    return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
  };
  // Resolve existing ancestors before creating anything through a symlink.
  let ancestor = dir;
  for (;;) {
    try {
      await lstat(ancestor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    ancestor = path.dirname(ancestor);
  }
  const canonical = path.resolve(await realpath(ancestor), path.relative(ancestor, dir));
  if ((root && (contained(root, canonical) || contained(canonical, root))) || contained(canonical, homedir()))
    throw new UsageError('凭据库必须使用工作区外的独立目录。');
  const windows = process.platform === 'win32';
  const createWindowsDirectory = windows && ancestor !== dir;
  if (createWindowsDirectory) {
    // An elevated token can default to an Administrators-owned directory. Set the user owner at creation.
    await mkdir(path.dirname(canonical), { recursive: true, mode: 0o700 });
    await setWindowsDirectoryAccess(canonical, true);
  } else if (!windows) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const stat = await lstat(dir);
  if (!stat.isDirectory() || (await realpath(dir)) !== canonical) throw new UsageError('凭据目录无效。');
  const permitted =
    /^(?:[a-f0-9]{64}\.sqlite(?:-journal|-wal|-shm)?|remote-[a-zA-Z0-9_-]+\.json(?:\.[a-f0-9-]+\.tmp)?)$/;
  for (const name of await readdir(dir)) {
    if (!permitted.test(name)) throw new UsageError('凭据目录包含其他文件，请指定独立目录。');
    // SQLite may remove a rollback journal between readdir and lstat.
    const file = await lstat(path.join(dir, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (
      file &&
      (!file.isFile() || file.nlink !== 1 || (process.platform !== 'win32' && file.uid !== process.getuid!()))
    )
      throw new UsageError('凭据文件必须由当前账户独占。');
  }
  if (windows) {
    if (!createWindowsDirectory) await setWindowsDirectoryAccess(canonical, false);
  } else {
    if (stat.uid !== process.getuid!()) throw new UsageError('凭据目录必须由当前账户拥有。');
    await chmod(dir, 0o700);
  }
  return canonical;
}
