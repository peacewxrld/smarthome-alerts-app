# SmartHome alerts — application repository

This application is the HTTP/API layer for the Redis stateful store developed in Lab 6. It is not an in-memory/stateless telemetry stub: API writes and reads use the existing `smartdom:*` Redis key layout, with Redis persistence delegated to the Lab 6 StatefulSet and backup CronJob.

The CI workflow watches only `app/**`, runs dependency-free Node.js tests, builds and pushes `ghcr.io/peacewxrld/alerts:<full-commit-sha>`, validates the separate infra repository with Conftest, then opens and merges a PR that changes the Rollout image tag. Argo CD pulls the infra repository and reconciles Kubernetes; the CI runner never calls `kubectl`.

Set the `INFRA_REPO_TOKEN` Actions secret as described in `task_07/src/README.md` before the first workflow run.
