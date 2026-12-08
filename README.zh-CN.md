<div align="center">

<img src="assets/logo.svg" alt="GitLab Hub Logo" width="84" />

# GitLab Hub (`agy-gitlab`)

**面向 Google Antigravity 的零 CDP、多实例 GitLab 原生插件（MCP App + MCP Server + Skills）**

[![CI](https://github.com/xiaoheikejiliu/agy-gitlab/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaoheikejiliu/agy-gitlab/actions/workflows/ci.yml)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-22C55E?style=flat-square&logo=node.js&logoColor=white)](#快速安装)
[![零运行期依赖](https://img.shields.io/badge/runtime%20deps-0-38BDF8?style=flat-square)](#安全与架构边界)
[![零本地端口](https://img.shields.io/badge/local%20ports-0%20(Stdio%20MCP)-10B981?style=flat-square)](#安全与架构边界)
[![MIT 协议](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

[English](README.md) · 简体中文

</div>

---

**`agy-gitlab`**（插件名 `gitlab-hub`）为 **Google Antigravity**（Desktop 2.0、IDE 与 `agy` CLI）补齐完整的 **GitLab.com** 与 **企业自建 GitLab（CE/EE）** 支持——**不开本地 127 调试端口（零 CDP / 零 HTTP 监听）**、**不修改 `app.asar`**、**运行期零 `node_modules` 依赖**。

## 核心特性

- **双原生可视化入口（官方 MCP App SEP-1865 规范）**：
  - **左侧全局侧边栏（`global`）**：未打开项目/无会话时即可直接浏览、搜索、新建并一键克隆 GitLab 仓库。
  - **右侧辅助栏（`aux_pane`）**：在对话旁实时查看 Merge Requests 与 CI/CD 流水线，支持一键「让 Agent 审查 MR」或「让 Agent 排查失败作业日志」。
  - 自动适配 Antigravity 浅色/深色主题。
- **多实例 & 完整企业内网适配**：
  - 默认仅预置 `GitLab.com`，可在面板内自由添加、编辑、删除任意数量的企业自建 GitLab 实例。
  - 每个实例独立配置：**网络代理策略**（跟随系统 / 直连绕过代理 `--noproxy '*'`）、**自定义 SSH 端口**（如 `1022`）、**默认克隆协议**（`SSH` / `HTTPS`）、**自定义 CA 证书路径**，以及带二次确认的跳过 TLS 校验选项（仅限单次请求生效，绝不污染全局 TLS）。
- **双模式安全鉴权（令牌绝不暴露给 AI 模型）**：
  - **`git-credential`（零令牌落盘）**：实时复用本机 `git credential`（macOS 钥匙串 / Windows 凭据管理器）或实例专属环境变量 `GITLAB_HUB_TOKEN_<ID>`。
  - **`pat`（面板填入 PAT）**：macOS 优先经 `security -i` stdin 存入系统钥匙串（不进进程命令行参数），不可用时可选回退至 `0600` 权限私有文件。
  - 所有凭据与设置管理接口严格声明 `visibility: ["app"]`，对 LLM 完全不可见；HTTPS PAT 克隆使用一次性 `GIT_ASKPASS`（`finally` 立即销毁），绝不将 Token 写入 `.git/config`。
- **Desktop 2.0 与 `agy` CLI 双端通用**：内置 12 个模型可用 MCP 工具及 `/gitlab-clone`、`/gitlab-mr`、`/gitlab-ci` 三个斜杠技能。

## 快速安装

**环境要求：** Node.js `>= 20`、`git`（可选 `curl`，缺失时自动回退 Node.js HTTPS）。仓库已附带预构建单文件产物（`dist/mcp-server.mjs` 与 `dist/app.html`），安装时**无需 `npm install`**。

### 一行命令安装

**macOS / Linux：**
```bash
curl -fsSL https://raw.githubusercontent.com/xiaoheikejiliu/agy-gitlab/main/install.sh | sh
```

**Windows（PowerShell）：**
```powershell
irm https://raw.githubusercontent.com/xiaoheikejiliu/agy-gitlab/main/install.ps1 | iex
```

### 本地克隆安装

```bash
git clone https://github.com/xiaoheikejiliu/agy-gitlab.git
cd agy-gitlab
sh ./install.sh
```

安装完成后：
1. 在 Antigravity Desktop / IDE 打开 **Customizations → Installed**，确认 **GitLab Hub** 已开启。
2. 从 **左侧全局侧边栏** 或 **右侧辅助栏 `+` 菜单** 打开 **GitLab**。
3. 点击右上角 **「实例与设置」→「+ 添加企业 GitLab」** 填入企业自建地址（内网推荐选「直连绕过代理」），点击 **「测试连接」** 即可使用。

## MCP 工具与斜杠技能

### 共享工具（`model` + `app`）
| 工具名 | 说明 |
| :--- | :--- |
| `gitlab_open_panel` | 打开/刷新可视化 GitLab 面板（声明 `aux_pane` 与 `global` 双入口） |
| `gitlab_list_instances` | 列出已配置实例及脱敏鉴权/网络状态（不含 Token） |
| `gitlab_list_projects` | 按实例、关键词、群组搜索仓库 |
| `gitlab_list_groups` | 列出可访问群组与个人命名空间 |
| `gitlab_create_project` | 在指定实例与命名空间远程新建仓库 |
| `gitlab_clone_project` | 按实例 SSH/HTTPS、代理与 CA 配置克隆到本地 |
| `gitlab_list_merge_requests` | 查询仓库 Merge Requests |
| `gitlab_get_merge_request` | 获取 MR 详情、裁剪后 Diff 与评审讨论 |
| `gitlab_create_merge_request` | 创建新的 Merge Request |
| `gitlab_list_pipelines` | 查询近期 CI/CD 流水线 |
| `gitlab_get_pipeline_jobs` | 查看作业状态与失败作业末尾日志（自动脱色并裁剪 ≤ 8 KB） |
| `gitlab_retry_or_trigger_pipeline` | 重试失败流水线或按分支/标签触发新流水线 |

### UI 专用工具（`visibility: ["app"]`，对模型不可见）
`gitlab_ui_get_state`、`gitlab_ui_save_instance`、`gitlab_ui_delete_instance`、`gitlab_ui_test_instance`、`gitlab_ui_save_settings`、`gitlab_ui_open_local_path`。

### 内置技能
- `/gitlab-clone`：跨实例搜索并一键克隆 GitLab 仓库到本地。
- `/gitlab-mr`：拉取 MR 改动做结构化代码审查，或基于当前分支快速提 MR。
- `/gitlab-ci`：排查失败的 CI 流水线日志并定位根因，按需重试或触发流水线。

## 安全与架构边界

详见 [SECURITY.md](SECURITY.md)：
- **0 本地监听端口**：纯 Stdio MCP 通信，不需要开启 `--remote-debugging-port`。
- **0 宿主文件篡改**：不修改 `app.asar` 与 `~/.gemini/config/config.json`。
- **配置与源码彻底隔离**：个人实例配置仅保存在 `~/.gemini/antigravity/plugin_data/gitlab-hub`（`0600` 权限）。

## 维护与本地开发

```bash
# 健康检查（Node、git、curl、实时 MCP 握手与 agy plugin validate --strict）
node ~/.gemini/config/plugins/gitlab-hub/scripts/install.mjs doctor

# 卸载插件（保留个人实例配置）
node ~/.gemini/config/plugins/gitlab-hub/scripts/install.mjs uninstall

# 本地二次开发与测试
npm install
npm run build
npm test
```

## 开源协议

本项目采用 [MIT License](LICENSE) 开源协议。
