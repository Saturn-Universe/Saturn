# Contributing to Saturn

Thank you for your interest in contributing to Saturn (`Saturn-Universe/Saturn`)!

## Prerequisites & Local Setup

- **Node.js**: `>= 26.0.0`
- **pnpm**: Use the version set by `packageManager` in `package.json`.
- **Python**: `3.12` (used by release packaging/verification scripts)

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm verify
```

Run `pnpm verify --workspace` for dependency boundaries, build, type checking and lint.

For WebUI changes, run `pnpm --dir apps/web test:composer` for the source component and `python -B scripts/verify-release.py <archive.zip> --scenarios --web-browser` for the packaged CLI and UI. The browser checks use Edge on Windows and Playwright Chromium elsewhere (install with `pnpm --dir apps/web exec playwright install chromium`). Set `SATURN_TEST_BROWSER` to override the browser channel. Provider requests use local fixtures.

CI always checks the change scope and scans for secrets. Markdown-only changes in the documented paths skip runtime jobs. Changes limited to known terminal UI files run the workspace checks and focused CLI and REPL tests on Linux and Windows. Other changes run the full source suite in two shards per platform, alongside independent release archive checks. Use the **verify** workflow's manual trigger to request full coverage on any branch.

On a push to `main`, CI can reuse a successful PR run with the same base, head and clean merge tree. Release tags still run a fresh `pnpm verify` before npm publication.

The opt-in Provider smoke test sends one request to the selected `openai-responses` profile in TOML. Set `SATURN_ENABLE_REAL_PROVIDER_SMOKE=1` and run `pnpm test tests/real-provider-smoke.test.ts` to exercise that profile. `SATURN_PROVIDER_PROFILE` can select a named profile.

## Development Standards

Workspace packages live under `packages/*` and `apps/*`, built-in Cordis Host plugins live under `apps/runtime-host/src/cordis/`, and cross-package integration tests live under `tests/`. For external Mode Bundle v1 authoring, see the [Mode Development Guide](docs/mode-development.md).

- **Package Boundaries**: Saturn enforces strict dependency boundaries via `pnpm boundaries` (`scripts/check-project-boundaries.mjs`). Notably:
  - `@saturn-universe/core` and `@saturn-universe/projections` must remain deterministic and free of external runtime I/O.
  - `@saturn-universe/cli` may depend only on `@saturn-universe/protocol` and `@saturn-universe/runtime-host` within the workspace.
  - Cordis (`@deepseek-ai/cordis`) belongs only in `@saturn-universe/runtime-host` and as an optional peer of `@saturn-universe/plugin-sdk`.
  - Model vendor SDKs (`ai`, `@ai-sdk/*`) belong only in `@saturn-universe/model`.
- **Code Style & Commits**:
  - Run `pnpm format`, `pnpm lint`, `pnpm typecheck`, and `pnpm boundaries` before opening a PR.
  - Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `chore:`, `ci:`, `test:`, `refactor:`).
  - Never commit real API keys, `.env` files, personal relay domains, or local machine paths.

## Contributor License Agreement (Dual-Licensing Notice)

Saturn is dual-licensed: the core runtime is released under **GNU AGPL-3.0** ([`LICENSE`](LICENSE)), `@saturn-universe/plugin-sdk` is released under **Apache-2.0** ([`packages/plugin-sdk/LICENSE`](packages/plugin-sdk/LICENSE)), and commercial licenses are offered separately ([`COMMERCIAL_LICENSE.md`](COMMERCIAL_LICENSE.md)).

To allow Saturn to maintain both open-source and commercial licensing without upstream encumbrance, by submitting a Pull Request, patch, or other contribution to this repository, you agree to the following terms:

1. **Right to Contribute**: You certify that the contribution is your original work (or you have sufficient rights and permissions to submit it) and does not knowingly infringe third-party intellectual property.
2. **License Grant to Maintainer**: You retain copyright in your contribution, and you grant `mick0960` a perpetual, worldwide, non-exclusive, no-charge, royalty-free, irrevocable copyright and patent license to reproduce, prepare derivative works of, publicly display, publicly perform, sublicense, and distribute your contribution under:
   - **GNU AGPL-3.0** (and future compatible AGPL/GPL versions),
   - **Apache-2.0** (for contributions touching `packages/plugin-sdk` or documentation), and
   - **Separate commercial licenses** offered by `mick0960` under [`COMMERCIAL_LICENSE.md`](COMMERCIAL_LICENSE.md).
3. **No Obligation**: `mick0960` is not obligated to accept or include any submitted contribution.

If you are contributing on behalf of an employer, please ensure you have their authorization to grant these rights.
