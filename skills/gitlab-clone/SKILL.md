---
name: gitlab-clone
description: Search repositories across configured GitLab instances (GitLab.com or self-hosted Enterprise GitLab) and clone a chosen repository to a local folder using the instance's SSH/HTTPS, proxy, and CA certificate settings.
---

# GitLab Clone Workflow

Use this skill when the user wants to find and clone a repository from GitLab.com or a self-hosted GitLab instance.

## Steps

1. Call `gitlab_list_instances` to see available configured instances.
2. If the user did not specify an instance and more than one exists, ask which instance to use (or match by hostname/name if obvious).
3. Call `gitlab_list_projects` with `instanceId` and the user's `search` keyword (or `groupId` if filtering a group).
4. If multiple projects match, present a concise list with `pathWithNamespace`, `visibility`, `defaultBranch`, and ask the user to pick one.
5. Call `gitlab_clone_project` with `instanceId`, `projectIdOrPath`, and optional `targetParentDir` / `folderName` / `protocol` / `branch`.
   - Never ask the user to paste a PAT into chat; if auth is missing, instruct them to open the **GitLab** panel (`gitlab_open_panel`) and configure `git-credential` or PAT there.
6. Report the exact cloned local path and remind the user they can open that folder as a project in Antigravity.
