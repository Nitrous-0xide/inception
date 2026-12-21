# `.github/workflows/` — INCEPTION CI

## What is automated

### `ci.yml` — runs on every push and pull request

Two independent jobs, both on `ubuntu-latest`, **both hard gates** (no
`continue-on-error`, no `|| true`):

1. **`typecheck`** — `bun install --frozen-lockfile` then `bun run typecheck`
   (`tsc --noEmit`, strict).
2. **`test`** — `bun install --frozen-lockfile` then `bun test` with:
   - `INCEPTION_SHELL=bash`, `INCEPTION_BASH=/bin/bash`
   - **`PINS_CHECK=1`** — the frame-pin drift gate (`test/helpers/frame-pins.ts`).
     Never writes; prints `FRAME PIN DRIFT` and **fails** on any mismatch.
     `PINS_CHECK` beats `UPDATE_PINS`, so CI cannot rewrite a golden even if
     both were exported. **`UPDATE_PINS=1` is a local, deliberate act** — run it
     by hand, review the golden diff, commit the golden.
   - the full `bun test` output is uploaded as the `bun-test-log` artifact
     (14 days) so a red run is diagnosable without re-running.

   The step is written `set -o pipefail` + `bun test 2>&1 | tee bun-test.log`
   because **`tee` swallows the exit code**. Measured on the same tree:
   `bun test` bare → exit 1; `bun test | tee` **without** pipefail → exit 0;
   `set -o pipefail; bun test | tee` → exit 1. The `pipefail` line is what makes
   the gate a gate — do not remove it.

`bun` is pinned to **1.4.5** (the version on the dev box) via
`oven-sh/setup-bun@v2`. `bun.lock` is committed, so `--frozen-lockfile` fails
loudly if the lockfile and `package.json` ever disagree.

### `release.yml` — runs on a `v*` **tag push** only

Three jobs: `gate` → `build` → `publish`.

- `gate` is `ci.yml` again (typecheck + full suite + `PINS_CHECK=1`), so a red
  tree cannot produce a release.
- `build` verifies `v<VERSION>` == `src/version.ts` == `package.json`, runs
  `bash scripts/build-release.sh`, then **asserts** the assets:
  - **`dist/install.sh` has zero `0x0D` bytes** and is byte-identical to the
    LF worktree copy — the v0.1.17 CRLF regression, caught at build time;
  - `sh -n`, `dash -n`, `bash -n` all exit 0 (`dash -n` is the one that caught
    v0.1.17: exit 2, `15: Syntax error: word unexpected`);
  - `sha256sum -c SHA256SUMS` passes and the manifest lists exactly the 4
    binaries; all 7 assets exist and are non-empty;
  - re-runs `test/release-assets.test.ts` **with `dist/` populated** (see the
    vacuity note below);
  - smoke-tests `./dist/inception-linux-x64 --version`.
- `publish` creates the GitHub release with `gh release create`, uploads the 7
  assets, then **downloads the published `install.sh` back and re-asserts zero
  CR bytes + byte-identity + `dash -n`**, and re-verifies the published
  `SHA256SUMS` against the 4 binaries (a hard failure, not a warning). The
  upload is not proof; the served bytes are.

`workflow_dispatch` runs in **dry-run** mode by default (`publish: false`):
build + verify + upload as workflow artifacts, no release created.

---

## Release checklist

Commit `docs/releases/<tag>.md` with the matching version in `package.json` and `src/version.ts`. Push the version tag after CI passes. Check the published assets and the workflow verification log.

- **Vacuity in `test/release-assets.test.ts`.** Two of its eleven assertions
  `if (!existsSync(distInstall)) return;` — on a clean checkout (`dist/` is
  gitignored) they pass without asserting anything. `release.yml` therefore
  re-runs that file *after* the build. In `ci.yml` those two are still vacuous;
  the CR-byte guard in `release.yml` is what actually protects the release.
- **`SHA256SUMS` covers only the 4 binaries.** `install.sh` / `install.ps1`
  have no published hash, so a post-publish swap of the installer is invisible
  to `sha256sum -c`; only the GitHub API `digest` field shows it (that is how
  the v0.1.17 swap was detected). Extending `SHA256SUMS` means editing
  `scripts/build-release.sh` — not this workflow's call.
- **Cross-compile runtimes.** `bun build --compile` for `linux-arm64`,
  `windows-x64` and `windows-arm64` downloads cross-compile runtimes at build
  time (~315 MB cached on the dev box). GitHub-hosted runners have network;
  the step is the slowest and most network-dependent one.
- **arm64 is build-only verified.** No arm64 emulation on the runner, so the
  arm64 binary is never executed. Do not claim it is smoke-tested.
- **No commit hash is embedded** in the binaries; the version is a literal in
  `src/version.ts`. The tag must point at the version-bump commit — the
  `Tag matches src/version.ts` step enforces that.
- **No Windows runner.** The Windows-specific tests still run on Linux
  (`windows-tools.test.ts` is parameterised over an explicit `platform`
  argument) but a real Windows job is not configured. That is a deliberate
  scope choice for v0.1.18, not an oversight.
