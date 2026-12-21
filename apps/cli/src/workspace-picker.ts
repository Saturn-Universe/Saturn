import { execFile } from 'node:child_process';
import path from 'node:path';

// Fixed script only. Neither paths nor browser input are interpolated into commands.
const windowsPicker = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[ComImport,Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
class FileOpenDialog {}
[ComImport,Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ShellItem {
 void Bind(); void Parent();
 void GetDisplayName(uint kind, [MarshalAs(UnmanagedType.LPWStr)] out string path);
}
[ComImport,Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface FileDialog {
 [PreserveSig] int Show(IntPtr owner);
 void Types(); void TypeIndex(); void GetIndex(); void Advise(); void Unadvise();
 void SetOptions(uint flags); void GetOptions(out uint flags);
 void DefaultFolder(); void Folder(); void GetFolder(); void Selection(); void Name(); void GetName();
 void Title([MarshalAs(UnmanagedType.LPWStr)] string title);
 void OkLabel(); void FileLabel();
 void GetResult(out ShellItem item);
}
public static class FolderPicker {
 public static string Pick() {
  var dialog=(FileDialog)new FileOpenDialog();
  uint flags; dialog.GetOptions(out flags);
  dialog.SetOptions(flags | 0x20 | 0x40 | 0x800 | 0x02000000);
  dialog.Title("Saturn - " + (System.Globalization.CultureInfo.CurrentUICulture.Name.StartsWith("zh") ? "选择项目文件夹" : "Select project folder"));
  int hr=dialog.Show(IntPtr.Zero);
  if(hr==unchecked((int)0x800704C7)) return null;
  Marshal.ThrowExceptionForHR(hr);
  ShellItem item; dialog.GetResult(out item);
  string folder; item.GetDisplayName(0x80058000,out folder);
  return folder;
 }
}
"@
[Console]::Write([FolderPicker]::Pick())
`;

export function chooseWorkspaceFolder(signal: AbortSignal): Promise<string | null> {
  const windows = process.platform === 'win32',
    mac = process.platform === 'darwin';
  const program = windows
    ? path.join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      )
    : mac
      ? '/usr/bin/osascript'
      : '/usr/bin/zenity';
  const args = windows
    ? [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-EncodedCommand',
        Buffer.from(windowsPicker, 'utf16le').toString('base64'),
      ]
    : mac
      ? [
          '-e',
          'try',
          '-e',
          'POSIX path of (choose folder)',
          '-e',
          'on error number -128',
          '-e',
          'return ""',
          '-e',
          'end try',
        ]
      : ['--file-selection', '--directory'];
  return new Promise((resolve, reject) => {
    execFile(
      program,
      args,
      { windowsHide: true, encoding: 'utf8', timeout: 120000, signal },
      (err, stdout, stderr) => {
        if (err) {
          if (!windows && !mac && err.code === 1 && !stderr.trim()) return resolve(null);
          return reject(err);
        }
        const folder = windows ? stdout : stdout.replace(/\r?\n$/, '');
        if (folder && !path.isAbsolute(folder)) return reject(Error('Invalid selection'));
        resolve(folder || null);
      },
    );
  });
}
