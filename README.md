<div align="center">

<img src="assets/logo.svg" alt="GitLab Hub Logo" width="84" />

# GitLab Hub (`agy-gitlab`)

**Zero-CDP, Multi-Instance GitLab Plugin (MCP App + MCP Server + Skills) for Google Antigravity**

[![CI](https://github.com/xiaoheikejiliu/agy-gitlab/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaoheikejiliu/agy-gitlab/actions/workflows/ci.yml)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-22C55E?style=flat-square&logo=node.js&logoColor=white)](#quick-start)
[![Zero Runtime Deps](https://img.shields.io/badge/runtime%20deps-0-38BDF8?style=flat-square)](#architecture--security)
[![Zero CDP](https://img.shields.io/badge/local%20ports-0%20(Stdio%20MCP)-10B981?style=flat-square)](#architecture--security)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

English · [简体中文](README.zh-CN.md)

</div>

---

**`agy-gitlab`** (`gitlab-hub`) brings full **GitLab.com** and **self-hosted Enterprise GitLab (CE/EE)** support natively into **Google Antigravity** (Desktop 2.0, IDE, and `agy` CLI) — without opening any localhost HTTP/CDP debugging ports, without patching `app.asar`, and with **zero runtime `node_modules` dependencies**.

## Key Features

- **Dual Native Visual Entrypoints (Official MCP App SEP-1865)**
  - **Left Global Sidebar (`global`)**: Browse, search, create, and clone repositories even before opening a project.
  - **Right Auxiliary Pane (`aux_pane`)**: Inspect Merge Requests & CI/CD pipelines alongside your active chat, and ask the Agent to review MRs or diagnose failed CI job logs in one click.
  - Automatically syncs with Antigravity light & dark themes.
- **Multi-Instance & Enterprise Intranet Ready**
  - Ships cleanly with `GitLab.com` only — add unlimited self-hosted Enterprise GitLab servers directly in the UI.
  - Per-instance configuration for **Proxy policy** (`system` vs `direct` bypass via `--noproxy '*'`), **custom SSH ports** (e.g. `1022`), **default clone protocol** (`SSH` / `HTTPS`), **custom CA certificate path**, and an explicit confirmation-gated TLS verification skip toggle for internal self-signed testing.
- **Dual-Mode Credential Security (Zero Token Exposure to LLMs)**
  - **`git-credential` mode (zero tokens written to disk)**: Reuses your existing `git credential` helper (macOS Keychain / Windows Credential Manager) or instance-scoped env var `GITLAB_HUB_TOKEN_<ID>`.
  - **`pat` mode**: Stores Personal Access Tokens in macOS Keychain (via `security -i` stdin) or Linux Secret Service, with optional `0600` private file fallback.
  - Credential management tools are marked `visibility: ["app"]` (completely invisible to AI models). HTTPS PAT clones use an ephemeral `GIT_ASKPASS` script deleted immediately in `finally`, never writing tokens into `.git/config`.
- **Works in Both Desktop 2.0 & `agy` CLI**
  - Exposes 12 model-usable MCP tools plus 3 slash skills: `/gitlab-clone`, `/gitlab-mr`, `/gitlab-ci`.

## Quick Start

**Requirements:** Node.js `>= 20` and `git` (optional `curl`, with automatic Node.js HTTPS fallback). Pre-built single-file bundles (`dist/mcp-server.mjs` and `dist/app.html`) are shipped in this repository so no `npm install` is needed to install.

### One-Command Install

**macOS / Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/xiaoheikejiliu/agy-gitlab/main/install.sh | sh
```

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/xiaoheikejiliu/agy-gitlab/main/install.ps1 | iex
```

### Install from Local Clone

```bash
git clone https://github.com/xiaoheikejiliu/agy-gitlab.git
cd agy-gitlab
sh ./install.sh
```

After installation:
1. In Antigravity Desktop / IDE, open **Customizations → Installed** and verify **GitLab Hub** is enabled.
2. Open **GitLab** from the **left global sidebar** or the **right side pane `+` menu**.
3. Open **Instances & Settings** → **+ Add Enterprise GitLab** to connect any self-hosted GitLab instance and click **Test Connection**.

## MCP Tools & Skills

### Shared Tools (`model` + `app`)
| Tool | Description |
| :--- | :--- |
| `gitlab_open_panel` | Open or focus the visual GitLab panel (`aux_pane` & `global`) |
| `gitlab_list_instances` | List configured instances with sanitized auth/network status (no tokens) |
| `gitlab_list_projects` | Search and browse repositories by keyword or group |
| `gitlab_list_groups` | List accessible groups and user namespaces |
| `gitlab_create_project` | Create a remote repository on a chosen GitLab instance & namespace |
| `gitlab_clone_project` | Clone a repository using instance SSH/HTTPS, proxy, and CA settings |
| `gitlab_list_merge_requests` | List Merge Requests for a project |
| `gitlab_get_merge_request` | Retrieve MR metadata, trimmed diffs, and review discussions |
| `gitlab_create_merge_request` | Create a new Merge Request |
| `gitlab_list_pipelines` | List recent CI/CD pipelines |
| `gitlab_get_pipeline_jobs` | Inspect pipeline jobs and trimmed failed job log tails |
| `gitlab_retry_or_trigger_pipeline` | Retry a failed pipeline or trigger a new pipeline on a ref |

### App-Only Tools (`visibility: ["app"]`, hidden from LLMs)
`gitlab_ui_get_state`, `gitlab_ui_save_instance`, `gitlab_ui_delete_instance`, `gitlab_ui_test_instance`, `gitlab_ui_save_settings`, `gitlab_ui_open_local_path`.

### Slash Skills
- `/gitlab-clone` — Search & clone a repository across configured GitLab instances.
- `/gitlab-mr` — Review an open MR or create a new Merge Request.
- `/gitlab-ci` — Diagnose failed CI pipeline job logs and optionally retry/trigger pipelines.

## Architecture & Security

See [SECURITY.md](SECURITY.md) for the full threat model and security guarantees:
- **0 local listening TCP ports** (pure Stdio MCP, no `--remote-debugging-port` CDP).
- **0 modifications to host app files** (`app.asar` and `~/.gemini/config/config.json` are untouched).
- **Private user config stored outside the repo** at `~/.gemini/antigravity/plugin_data/gitlab-hub` (`0600`).

## Maintenance & Development

```bash
# Health check (Node, git, curl, live MCP handshake, agy plugin validate --strict)
node ~/.gemini/config/plugins/gitlab-hub/scripts/install.mjs doctor

# Uninstall plugin (preserves your instance settings)
node ~/.gemini/config/plugins/gitlab-hub/scripts/install.mjs uninstall

# Local development & tests
npm install
npm run build
npm test
```

## License

[MIT](LICENSE)
