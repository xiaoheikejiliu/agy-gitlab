---
name: gitlab-mr
description: Inspect, review, or create GitLab Merge Requests across GitLab.com and self-hosted GitLab instances.
---

# GitLab Merge Request Workflow

Use this skill when the user asks to list, review, or create a Merge Request on GitLab.

## Reviewing a Merge Request

1. Identify the target `instanceId` and `projectIdOrPath` (from the user prompt, `gitlab_list_instances`, or `git remote get-url origin` in the active workspace).
2. If no MR IID was given, call `gitlab_list_merge_requests` (`state: "opened"`) and confirm which MR to inspect.
3. Call `gitlab_get_merge_request` to retrieve metadata, changed files/diffs, and non-system discussions.
4. Provide a structured review covering:
   - Correctness & edge cases
   - Security / secret-handling risks
   - Missing tests or breaking changes
   - Concrete suggested fixes with file paths

## Creating a Merge Request

1. Confirm `instanceId`, `projectIdOrPath`, `sourceBranch`, `targetBranch`, and `title`.
2. Summarize the MR parameters and confirm before calling `gitlab_create_merge_request`.
3. Return the created MR link (`webUrl`) and IID.
