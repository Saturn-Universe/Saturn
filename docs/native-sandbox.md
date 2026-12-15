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

To revert the preview, launch your usual configuration in a new Host. Keep any pending copies until you have independently verified your files.
