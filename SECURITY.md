# Security Policy

## Security Architecture

`agy-gitlab` (`gitlab-hub`) is designed around least-privilege local boundaries:

1. **Zero Local Listening Ports & Zero Host Patching**
   - Communicates exclusively with Google Antigravity over standard MCP Stdio.
   - Never opens a localhost HTTP server, never requires `--remote-debugging-port` (CDP), and never modifies Antigravity's `app.asar` or `~/.gemini/config/config.json`.
2. **Strict Secret Isolation from AI Models**
   - All instance/credential management tools (`gitlab_ui_*`) declare `_meta.ui.visibility = ["app"]`, making them invisible to LLMs.
   - Model-visible tools (`gitlab_list_instances`, `gitlab_open_panel`, etc.) only return sanitized metadata (`hasToken`, `tokenSource`, masked hint) and never raw tokens.
3. **No Secrets in Process Arguments or `.git/config`**
   - HTTP requests pass authorization headers to `curl` via stdin (`--config -`), keeping tokens out of `ps` command-line listings.
   - macOS Keychain writes use `security -i` over stdin.
   - HTTPS PAT clones use a temporary `0700` `GIT_ASKPASS` helper reading from a transient environment variable and unlink the helper in `finally`; tokens are never embedded in clone URLs or `.git/config`.
4. **Scoped TLS & Proxy Controls**
   - Per-instance proxy bypass (`--noproxy '*'`), custom CA bundles (`--cacert` / `http.sslCAInfo`), and optional TLS verification skip (`--insecure` / `http.sslVerify=false`) apply strictly to that instance's requests and never mutate process-global TLS variables.
5. **Host-Scoped Environment Fallback**
   - Instance-specific `GITLAB_HUB_TOKEN_<ID>` overrides only apply to that instance; generic `GITLAB_TOKEN` is honored only when `GITLAB_HOST` explicitly matches the instance hostname, preventing accidental cross-host token leakage.

## Reporting a Vulnerability

If you discover a security vulnerability, please open a private security advisory on GitHub or report it responsibly via the repository's Issues page without disclosing real credentials.
