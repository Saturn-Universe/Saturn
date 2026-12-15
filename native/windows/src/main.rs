//! One invocation per process. No privileged service, no shared AppContainer
//! profile and no changes to the ACL of an existing project.
#![cfg(windows)]
use std::{
    env,
    ffi::OsStr,
    io,
    mem::{size_of, size_of_val},
    os::windows::ffi::OsStrExt,
    path::Path,
    process,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::*,
    Security::{Authorization::*, Isolation::*, *},
    Storage::FileSystem::*,
    System::{Console::*, JobObjects::*, Threading::*},
};

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain([0]).collect()
}

fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn win(code: u32) -> io::Result<()> {
    if code == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(code as i32))
    }
}

// Windows CRT argv quoting, including empty arguments and trailing backslashes.
fn quote(command: &mut Vec<u16>, arg: &OsStr) {
    if !command.is_empty() {
        command.push(32);
    }
    command.push(34);
    let mut slashes = 0;
    for c in arg.encode_wide() {
        if c == 92 {
            slashes += 1;
            continue;
        }
        command.extend(std::iter::repeat_n(
            92,
            if c == 34 { 2 * slashes + 1 } else { slashes },
        ));
        slashes = 0;
        command.push(c);
    }
    command.extend(std::iter::repeat_n(92, 2 * slashes));
    command.push(34);
}

fn prepare(sid: PSID, dir: &Path, writable: bool) -> io::Result<()> {
    // create_dir must succeed. Never apply recursive permissions to existing data.
    std::fs::create_dir(dir)?;
    let name = wide(dir.as_os_str());
    unsafe {
        let mut acl = null_mut();
        let mut desc = null_mut();
        win(GetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut acl,
            null_mut(),
            &mut desc,
        ))?;
        let mut grant = EXPLICIT_ACCESS_W::default();
        BuildTrusteeWithSidW(&mut grant.Trustee, sid);
        grant.grfAccessMode = GRANT_ACCESS;
        grant.grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        if writable {
            grant.grfAccessPermissions |= FILE_GENERIC_WRITE | FILE_DELETE_CHILD;
        }
        grant.grfInheritance = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
        let mut new_acl = null_mut();
        win(SetEntriesInAclW(1, &grant, acl, &mut new_acl))?;
        win(SetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            new_acl,
            null(),
        ))?;
    }
    Ok(())
}

fn run() -> io::Result<u32> {
    let mut args = env::args_os().skip(1);
    let key = args.next().unwrap_or_default();
    let key = key
        .to_str()
        .filter(|v| v.len() == 32 && v.bytes().all(|x| x.is_ascii_hexdigit()))
        .ok_or(io::ErrorKind::InvalidInput)?;
    let name = wide(OsStr::new(&format!("Saturn.Work.{key}")));
    let mut sid = null_mut();
    let op = args.next().unwrap_or_default();
    if op == "release" {
        let hr = unsafe { DeleteAppContainerProfile(name.as_ptr()) };
        if hr < 0 && hr as u32 != 0x80070002 && hr as u32 != 0x80070003 {
            return Err(io::Error::from_raw_os_error(hr));
        }
        return Ok(0);
    }
    let hr = if op == "exec" || op == "probe" {
        unsafe {
            CreateAppContainerProfile(
                name.as_ptr(),
                name.as_ptr(),
                name.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        }
    } else {
        0x800700b7u32 as i32
    };
    let hr = if hr as u32 == 0x800700b7 {
        unsafe { DeriveAppContainerSidFromAppContainerName(name.as_ptr(), &mut sid) }
    } else {
        hr
    };
    if hr < 0 {
        return Err(io::Error::from_raw_os_error(hr));
    }
    if op == "create" || op == "create-readonly" {
        prepare(
            sid,
            Path::new(&args.next().ok_or(io::ErrorKind::InvalidInput)?),
            op == "create",
        )?;
        return Ok(0);
    }
    if op != "exec" && op != "probe" {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let cwd = args.next().ok_or(io::ErrorKind::InvalidInput)?;
    let program = args.next().ok_or(io::ErrorKind::InvalidInput)?;
    if !Path::new(&program).is_absolute() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut cmd = Vec::new();
    quote(&mut cmd, &program);
    if op == "probe" {
        // Fixed probe only. User commands always use the argv quoting path.
        cmd.extend(
            r#" /d /q /c "if exist ..\private.txt (exit /b 5) else (echo ok>probe.txt)""#
                .encode_utf16(),
        );
    } else {
        for arg in args {
            quote(&mut cmd, &arg);
        }
    }
    cmd.push(0);
    // The OS releases all allocations and closes our private job handle even on
    // abrupt runner termination. Attach the job at creation to avoid a race.
    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        limits.BasicLimitInformation.ActiveProcessLimit = 64;
        check(SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        ))?;
        // Do not launch if the effective job policy differs from the requested
        // process ceiling or would allow descendants to outlive the launcher.
        let mut effective = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        check(QueryInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw mut effective).cast(),
            size_of_val(&effective) as u32,
            null_mut(),
        ))?;
        let required = limits.BasicLimitInformation.LimitFlags;
        if effective.BasicLimitInformation.LimitFlags & required != required
            || effective.BasicLimitInformation.ActiveProcessLimit != 64
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut info = STARTUPINFOEXW::default();
        info.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        let handles = [
            GetStdHandle(STD_INPUT_HANDLE),
            GetStdHandle(STD_OUTPUT_HANDLE),
            GetStdHandle(STD_ERROR_HANDLE),
        ];
        for h in handles {
            check(SetHandleInformation(
                h,
                HANDLE_FLAG_INHERIT,
                HANDLE_FLAG_INHERIT,
            ))?;
        }
        [
            info.StartupInfo.hStdInput,
            info.StartupInfo.hStdOutput,
            info.StartupInfo.hStdError,
        ] = handles;
        let mut bytes = 0;
        InitializeProcThreadAttributeList(null_mut(), 3, 0, &mut bytes);
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        info.lpAttributeList = storage.as_mut_ptr().cast();
        check(InitializeProcThreadAttributeList(
            info.lpAttributeList,
            3,
            0,
            &mut bytes,
        ))?;
        let caps = SECURITY_CAPABILITIES {
            AppContainerSid: sid,
            ..Default::default()
        };
        for (attr, ptr, size) in [
            (
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                (&raw const caps).cast(),
                size_of_val(&caps),
            ),
            (
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                handles.as_ptr().cast(),
                size_of_val(&handles),
            ),
            (
                PROC_THREAD_ATTRIBUTE_JOB_LIST,
                (&raw const job).cast(),
                size_of_val(&job),
            ),
        ] {
            check(UpdateProcThreadAttribute(
                info.lpAttributeList,
                0,
                attr as usize,
                ptr,
                size,
                null_mut(),
                null(),
            ))?;
        }
        let mut proc = PROCESS_INFORMATION::default();
        check(CreateProcessW(
            wide(&program).as_ptr(),
            cmd.as_mut_ptr(),
            null(),
            null(),
            1,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
            null(),
            wide(&cwd).as_ptr(),
            &info.StartupInfo,
            &mut proc,
        ))?;
        CloseHandle(proc.hThread);
        if WaitForSingleObject(proc.hProcess, INFINITE) != WAIT_OBJECT_0 {
            return Err(io::Error::last_os_error());
        }
        let mut code = 0;
        check(GetExitCodeProcess(proc.hProcess, &mut code))?;
        // A successful wait covers the direct child only. Stop any descendants
        // and confirm the job is empty before the Host snapshots the workspace.
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        for attempt in 0..=200 {
            check(QueryInformationJobObject(
                job,
                JobObjectBasicAccountingInformation,
                (&raw mut accounting).cast(),
                size_of_val(&accounting) as u32,
                null_mut(),
            ))?;
            if accounting.ActiveProcesses == 0 {
                CloseHandle(job);
                return Ok(code);
            }
            if attempt == 0 {
                check(TerminateJobObject(job, 1))?;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        Err(io::ErrorKind::TimedOut.into())
    }
}

fn main() {
    match run() {
        Ok(code) => process::exit(code as i32),
        Err(e) => {
            eprintln!("Saturn native launch failed: {e}");
            process::exit(125)
        }
    }
}
