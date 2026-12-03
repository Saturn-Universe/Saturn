import path from 'node:path';

// Use the system executable even when the workspace contains a powershell.exe.
export function windowsPowerShell() {
  return path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

export function pipeScriptArgs(script: string) {
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from("$ErrorActionPreference='Stop'\n" + script, 'utf16le').toString('base64'),
  ];
}

export function validateWindowsSid(value: string) {
  if (!/^S-1-5-21-(?:\d{1,10}-){3}\d{1,10}$/.test(value))
    throw new Error('Expected a local or domain account SID');
  return value;
}
