# Changelog

Each version's section is its GitHub release notes in `GitApprove/evidence`. `@v1` follows the
newest 1.x release.

## 1.0.0

The first release. Runs GitApprove's capture scripts for a pull request in your own GitHub Actions
job, after your own setup steps, and sends the results (screenshots, recordings, request/response
captures, timings and query counts) to the pull request's review in GitApprove.

- Authenticates with the job's GitHub Actions OIDC token (`id-token: write`); no API key.
- Runs the capture scripts GitApprove's authoring agent keeps on the head (your checkout as your
  steps prepared it), then on the base in a separate worktree; your checkout is left as it was.
- Refuses `pull_request_target` workflows; pull requests from forks get no evidence.
- Inputs and limits: see the README.
