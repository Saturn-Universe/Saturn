# Offline work and file delivery

A native Run works on a private copy. For example, ask Saturn to read a small CSV, write `reports/summary.md`, and check the totals. After the Run, export that file to a new directory and compare it with the source. The original CSV stays in your project.

This is a **source preview** for local use. Existing Modes keep their configured backend. The preview does not change approval settings, isolate Host plugins or MCP servers, or provide a general-purpose development VM. Use trusted test data. Do not use the preview to execute untrusted code.

## Try it without a model

From the repository root, use Node.js 26+ and the pnpm version in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm build
```

- **Windows x64** needs Rust, Cargo, the MSVC build tools and a local NTFS volume. Run `pnpm build:native` to build the AppContainer helper. The helper and its checksum live alongside the compiled runtime. Rebuild after changing the Rust source.
- **Linux and WSL 2** need a non-setuid Bubblewrap with `--disable-userns` and permission to create user namespaces. Use your distribution's package. The launcher checks `/usr/bin/bwrap`, then `~/.local/lib/saturn/bwrap`. In WSL, keep the project and Saturn data in the Linux filesystem. If local policy prevents isolation, use a supported container Mode.

```sh
node apps/cli/dist/index.js sandbox doctor
node scripts/native-sandbox-smoke.mjs
```

The first command runs a temporary process and checks that it can write to its copy and cannot see a private sibling file. The second creates a disposable workspace, runs both shell paths, reopens the same Run, checks a read-only Worker, cancels, and exports the result. Neither command needs a model key or Docker.

## Windows compatibility decision (development preview)

Keep native execution opt-in. On the Windows x64 test machine, document copying and read-only inspection worked with PowerShell. Use a container for tools that need a predictable installation or a connected environment. Do not switch an existing Mode automatically.

| Version probe | Direct launch inside AppContainer | From the sandbox PowerShell |
| --- | --- | --- |
| Windows PowerShell | Passed | Passed |
| Node.js | Passed | Failed |
| Git | Failed | Failed |
| Python | Failed | Failed |

A failure means the installed executable did not return the expected version under that launch path. The test does not establish that all installations fail. Rerun `node scripts/native-sandbox-smoke.mjs 1001 --compat` after `pnpm build:native`. The Windows CI job also runs the probes on a clean runner. Review its results separately before widening support.

The fixture checks sibling-file denial, a private environment canary, a read-only worker, a private loopback listener and cancellation during a delayed write. The helper passes an explicit list of three standard handles and verifies its 64-process job limit and kill-on-close flag before launching. The test does not attempt to exhaust the process limit. In a local 1,001-file sample, activation took 2 ms, first allocation including the OS check took 1,324 ms and reopening the same allocation took 175 ms. These are sandbox measurements, not full CLI startup times.

## Enable a Mode

Use a separate configuration file with your normal profile. Add this table once. Start the **source build** with a new test workspace and the configuration file. A running Host retains its own configuration.

```toml
[modes."default@1".sandbox]
backend = "native"
scope = "per_run_and_worker"
network = "none"
```

```sh
node apps/cli/dist/index.js -C ./example --config ./preview.toml --mode default@1
```

Create the example directory first. Use relative paths in commands. Windows PowerShell starts in a temporary `Saturn:\` drive. Linux commands see `/workspace`, selected system directories, private temporary space and an isolated network. File tools accept relative paths and the `/workspace/` prefix. Programs installed in your user profile may be unavailable. Windows uses an AppContainer with a per-view identity and a Job Object. System resources accessible to applications can still be visible.

- `native` rejects container features such as images, proxy networking, extra mounts and container resource controls. `auto` selects Docker for container-specific options and native execution for offline copies. An unavailable provider stops execution. Neither option permits unsafe Host fallback.
- Each worker gets a separate copy. An asynchronous coordinator starts empty and its workers need an existing `workSubpath`. A child cannot widen its parent's assigned directory or read-only access. The snapshot skips links, multiply linked files, `.git`, `.saturn`, `.env*` and excluded directories. By default `node_modules`, `.venv` and `target` are excluded. Other files can contain secrets. Check your inputs before starting.
- Initial copies take time and disk space proportional to the included data. The runtime tries filesystem cloning, limits concurrent copies and writes an input index outside the execution directory. Resuming the same allocation reuses the copy. There is no automatic merge back into your source tree.

## Retrieve a result

Run these commands against the **same workspace and Saturn home**. Replace `ID` with the full receipt ID from the first command. The destination is relative to the workspace and its parent must exist.

```sh
node apps/cli/dist/index.js -C ./example artifacts list
node apps/cli/dist/index.js -C ./example artifacts verify ID
node apps/cli/dist/index.js -C ./example artifacts export ID --to recovered
node apps/cli/dist/index.js -C ./example artifacts usage
node apps/cli/dist/index.js -C ./example artifacts inventory
```

Use `list --session SESSION_ID` to narrow results and `--limit 20 --offset 20` to page. All actions accept `--json`. Export refuses an existing directory. On an interrupted export, inspect any partial destination and retry into a new directory. The receipt stays available.

### What gets saved

| Workspace | Files collected at teardown |
| --- | --- |
| Native, writable | New or modified regular files, plus all files in declared output folders |
| Writable container with `ttl` or `on_success` and no explicit outputs | New or modified regular files, plus the contents of `deliverables/` |
| Other writable container with no explicit outputs | Contents of `deliverables/` |
| Container with `outputs = ["reports", "exports"]` | Only those top-level paths |
| Read-only copy or Host execution | No automatic delivery |

Use one to 32 top-level names containing letters, digits, underscores or hyphens. Input metadata identifies changes. SHA-256 verifies the bytes selected for storage. This is file delivery, not a full backup. It does not preserve deletions, links, empty directories, permissions, program installations or files outside the copy. Place important originals inside a declared directory. A missing or empty result produces no receipt. A Run's terminal status alone does not confirm delivery.

On completion, failure or cancellation, Saturn streams selected files into the workspace's content store and checks the stored bytes before committing a receipt. Identical bytes share storage. `usage` reports sizes referenced by receipts, excluding temporary copies and other Saturn data. Keep the data directory private. Saved results persist independently of sandbox cleanup.

If verification fails, keep the working copy. Check `artifacts inventory` for its location. A pending copy can also belong to a running task. Wait for writers to stop before recovering it manually. Protected files in declared output directories, unsupported filenames, files that change during collection or more than 10,000 selected files can block delivery. Previous Runs without receipts cannot be reconstructed from metadata alone.

## Recover a file from a retained copy (development branch)

In the main TUI session, use `/artifacts` to browse saved receipts and `/permissions` to check the approval setting for the next submission and the Host's isolation status. Native activation checks the launcher first. The first allocation runs the OS self-test before granting access. Run `saturn sandbox doctor` for an immediate test.

If a receipt is missing or the input index is damaged, wait for writers to stop, then run these commands in the original workspace. Substitute the session ID and the **copy ID** from the inventory, which is different from a receipt ID.

```sh
saturn artifacts inventory --session SESSION_ID
saturn artifacts recover COPY_ID --session SESSION_ID --file reports/summary.md --to recovered
```

If several workers have the same filename, use `--run RUN_ID` and `--member MEMBER_ID` on both commands to narrow the selection. Use a new destination outside the copy. Check `recovered/reports/summary.md` and its printed SHA-256. Recovery leaves the source, receipt state and cleanup protection unchanged. Omit the session filter to inspect older records with no session ID. Entries without a copy ID are unavailable for this command.

### Retry or save one file

After shutting down the workspace Host, use `saturn artifacts inventory --details`. It measures working copies and checks linked receipts against stored bytes. `pending` can still mean active. `missing` indicates a reference with no working directory. `unverified` and `unassigned` entries cannot establish ownership. Never infer a match from a filename. A verified receipt can survive removal of its working copy.

```sh
saturn artifacts inventory --session SESSION_ID --run RUN_ID --member main --details
saturn artifacts retry COPY_ID
saturn artifacts save COPY_ID --file reports/summary.md
saturn artifacts discard COPY_ID
```

Use `retry` to repeat collection after fixing the cause of failure, for example after freeing disk space. Use `save` instead to keep a selected file when the input index is damaged. It leaves the hold intact. The last command previews removal. Only after checking an independent copy, repeat it with `--confirm COPY_ID` to delete the working files permanently. Maintenance requires the Host lock and a known, stopped copy. It never deletes saved objects. If the status cannot be established, use `recover` for individual files.

The optional `sandbox.resources.disk_soft_limit_mb` is a soft limit on snapshots and selected output bytes. Once stopped pending copies reach the limit, new allocations wait for manual recovery. This does not bound all temporary writes during execution. The native provider accepts the disk limit alone. Other resource settings still require a container.

### Existing receipt libraries

New receipts use a session hint in a fixed-width filename. The SHA-256 ID and body determine the record. With the Host stopped, run `saturn artifacts upgrade` once to rename old receipts in place. The command verifies each record before renaming. Rerun it after interruptions. Browsing alone never migrates files, so unconverted libraries still require a scan. Older binaries only recognize the original filenames. Before rolling back, stop the Host and run `saturn artifacts upgrade --legacy` with the newer CLI to restore legacy filenames. Keep the deliveries directory and content objects together in backups. Permissions are local and should be reviewed separately.

### Measuring the session lookup

After building, run `node scripts/benchmark-deliveries.mjs 1000`. It generates ten sessions with 100 receipts each in a temporary directory. Two fresh processes query the first five results in three sessions and look up an empty session. It measures lookup after module loading. A separate offline rename occurs between the two reads. The script compares receipt counts, bytes, allocated file blocks where available and the combined digest.

| Sample | Empty session, old names | Empty session, upgraded | Reader peak RSS, old → upgraded | Offline rename |
| --- | ---: | ---: | ---: | ---: |
| Windows x64 | 457.9 ms | 5.8 ms | 74,708 → 69,240 KiB | 1,867 ms |
| WSL 2 | 257.1 ms | 9.6 ms | 83,812 → 77,044 KiB | 509 ms |
| Windows x64, repeat | 751.6 ms | 8.4 ms | 79,092 → 73,724 KiB | 2,229 ms |
| WSL 2, repeat | 211 ms | 5.2 ms | 83,704 → 77,420 KiB | 416 ms |
| WSL 2, 10,000 receipts | 2,068.8 ms | 49.4 ms | 103,128 → 82,732 KiB | 4,251 ms |

The 1,000-receipt samples retained 202,890 bytes of content and Linux reported 4,096,000 allocated bytes before and after. Node did not report allocated blocks on Windows. With `node scripts/benchmark-deliveries.mjs 10000`, the receipt files retained 2,038,890 bytes of content and 40,960,000 allocated bytes on Linux. These figures exclude directory metadata.

The reader still enumerates directory entries. It skips unrelated upgraded receipts before opening them and checks actual session ownership after validating the digest. No extra per-session files, persistent index or in-memory cache are needed.

### Bound local access

The optional local policy applies to future tool attempts, including retries. Existing workspaces use their original settings until you choose a profile. A stricter Mode, role, sandbox or approval policy still applies. Read Only blocks writes, commands, outside resources and external tools. Auto asks for writes unless an eligible file grant matches. Full preserves the underlying policy and still requires separate approval for Host commands.

```sh
saturn permissions set auto
saturn permissions grant session SESSION_ID default@1 edit_file reports/summary.md sandbox "Revise the summary"
saturn permissions list
saturn permissions revoke GRANT_ID
saturn permissions audit
```

Use `run RUN_ID`, `session SESSION_ID` or `workspace .`. Grants bind the main agent, Mode, tool, file identity and execution location. Use `host` only for edits to the real project. Only `write_file` and `edit_file` support reusable grants. Changing the profile revokes previous grants. A replacement file requires fresh consent. Use the existing approval prompt for one operation. Revocation cannot undo effects already started. The same controls are available under `/permissions`. The singular `/permission` sets the underlying submission policy. Local grant history records changes, not file contents. Treat processes executing as your own Host account as trusted.

To revert the preview, launch your usual configuration in a new Host. Keep any pending copies until you have independently verified your files.
