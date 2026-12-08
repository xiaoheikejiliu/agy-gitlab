# Changelog

All notable changes to `agy-gitlab` (`gitlab-hub`) are documented in this file.

## [0.1.0] - 2026-12-08

### Added
- **Official MCP App Visual Panel (`ui://gitlab-hub/app.html`)**: Dual native entrypoints for both Antigravity's **Left Global Sidebar (`global`)** and **Right Auxiliary Pane (`aux_pane`)** with automatic light/dark theme synchronization.
- **Multi-Instance GitLab Support**: Ships with generic `GitLab.com` default; add, edit, test, and delete unlimited self-hosted Enterprise GitLab CE/EE instances in the UI.
- **Dual-Mode Credential Manager**:
  - `git-credential` (zero-token-on-disk): resolves tokens on demand from local `git credential fill` and host-scoped / instance-scoped environment variables.
  - `pat`: stores Personal Access Tokens in macOS Keychain (via `security -i` stdin) or Linux Secret Service, with optional `0600` local file fallback.
  - All credential-management MCP tools are strictly `visibility: ["app"]` (hidden from LLMs).
- **Enterprise Network Controls**: Per-instance proxy policy (`system` vs `direct` bypass), custom SSH ports (e.g. `1022`), SSH/HTTPS clone protocol selection, custom CA certificate path, and explicit confirmation-gated TLS skip toggle (scoped per request).
- **Safe Local Cloning**: Uses `execFile('git', ...)` without shell interpolation, enforces path-traversal checks, and uses ephemeral `GIT_ASKPASS` scripts for HTTPS PAT clones (deleted immediately in `finally`; never writes tokens to `.git/config`).
- **Standard Workflow Coverage**: Repository search/group filtering, remote repository creation, Merge Request listing/details/creation + one-click Agent code review, and CI/CD pipeline listing/failed job log inspection/retry/trigger + one-click Agent troubleshooting.
- **Skills & Cross-Platform Installers**: Bundled `/gitlab-clone`, `/gitlab-mr`, `/gitlab-ci` skills, zero-runtime-dependency `dist/` bundles, `install.sh`, `install.ps1`, and `scripts/install.mjs` (`install`, `doctor`, `uninstall`).
