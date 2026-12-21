import { setTimeout as sleep } from 'node:timers/promises';

// Node 26's optional FFI module isn't present in older @types/node.
interface Kernel {
  CreateJobObjectW(attributes: bigint, name: bigint): bigint;
  GetCurrentProcess(): bigint;
  AssignProcessToJobObject(job: bigint, process: bigint): number;
  QueryInformationJobObject(
    job: bigint,
    kind: number,
    data: Buffer,
    length: number,
    returned: bigint,
  ): number;
  OpenProcess(access: number, inherit: number, pid: number): bigint;
  IsProcessInJob(process: bigint, job: bigint, member: Buffer): number;
  TerminateProcess(process: bigint, code: number): number;
  CloseHandle(handle: bigint): number;
}
interface Ffi {
  dlopen(
    path: string,
    definitions: Record<keyof Kernel, { return: string; arguments?: string[] }>,
  ): { functions: Kernel };
}

// Prepare the job before spawn. A dedicated supervisor joins it itself so
// children inherit membership. A shared Host assigns just the new child.
export function createWindowsJob() {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) return;
  try {
    const ffi = process.getBuiltinModule('node:ffi') as Ffi | undefined;
    if (!ffi) return;
    const ptr = 'pointer',
      int = 'int32',
      uint = 'uint32';
    const { functions: k } = ffi.dlopen('kernel32.dll', {
      CreateJobObjectW: { return: ptr, arguments: [ptr, ptr] },
      GetCurrentProcess: { return: ptr },
      AssignProcessToJobObject: { return: int, arguments: [ptr, ptr] },
      QueryInformationJobObject: { return: int, arguments: [ptr, int, 'buffer', uint, ptr] },
      OpenProcess: { return: ptr, arguments: [uint, int, uint] },
      IsProcessInJob: { return: int, arguments: [ptr, ptr, 'buffer'] },
      TerminateProcess: { return: int, arguments: [ptr, uint] },
      CloseHandle: { return: int, arguments: [ptr] },
    });
    const job = k.CreateJobObjectW(0n, 0n);
    if (!job) return;
    let supervisor = false;
    return {
      close: () => k.CloseHandle(job),
      assign(pid?: number) {
        supervisor = pid === undefined;
        // PROCESS_SET_QUOTA | PROCESS_TERMINATE
        const handle = pid === undefined ? k.GetCurrentProcess() : k.OpenProcess(0x101, 0, pid);
        if (!handle) return false;
        try {
          return !!k.AssignProcessToJobObject(job, handle);
        } finally {
          if (!supervisor) k.CloseHandle(handle);
        }
      },
      async stop() {
        const list = Buffer.alloc(8 + 4096 * 8),
          member = Buffer.alloc(4);
        for (let pass = 0; pass < 100; pass++) {
          // JobObjectBasicProcessIdList: two DWORD counts followed by ULONG_PTRs.
          if (!k.QueryInformationJobObject(job, 3, list, list.length, 0n)) return false;
          const count = list.readUInt32LE(4);
          if (count !== list.readUInt32LE(0)) return false;
          if (!count) return !supervisor;
          if (supervisor && count === 1) return list.readBigUInt64LE(8) === BigInt(process.pid);
          for (let i = 0; i < count; i++) {
            const pid = Number(list.readBigUInt64LE(8 + 8 * i));
            if (pid === process.pid) continue;
            // Pin the process and verify membership on that handle before acting
            // on a potentially reused PID. PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE.
            const handle = k.OpenProcess(0x1001, 0, pid);
            if (!handle) continue;
            try {
              if (k.IsProcessInJob(handle, job, member) && member.readInt32LE())
                k.TerminateProcess(handle, 1);
            } finally {
              k.CloseHandle(handle);
            }
          }
          await sleep(10);
        }
        return false;
      },
    };
  } catch {
    // FFI can be disabled, or an enclosing job can forbid nested jobs.
    return;
  }
}
