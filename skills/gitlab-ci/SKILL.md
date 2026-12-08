---
name: gitlab-ci
description: Inspect GitLab CI/CD pipelines, diagnose failed job logs, and retry or trigger pipelines across GitLab.com and self-hosted GitLab instances.
---

# GitLab CI/CD Pipeline Workflow

Use this skill when the user wants to check CI pipeline status, troubleshoot a failed GitLab CI job, or retry/trigger a pipeline.

## Steps

1. Identify `instanceId` and `projectIdOrPath` (via user input, `gitlab_list_instances`, or local `git remote get-url origin`).
2. Call `gitlab_list_pipelines` to view recent pipelines and status.
3. For a failed or requested pipeline, call `gitlab_get_pipeline_jobs` (`includeFailedTrace: true`) to inspect job stages, failure reasons, and trimmed failure log tails.
4. Diagnose the root cause from the failed job logs and propose a concrete fix (or edit code in the workspace if requested).
5. Only call `gitlab_retry_or_trigger_pipeline` when the user explicitly requests retrying a pipeline or triggering a new run on a branch/ref.
