# GitApprove evidence

Runs GitApprove's capture scripts for your pull request in your GitHub Actions job, after your own
setup steps, with GitApprove's evidence runner, and sends the results (screenshots, recordings,
request/response captures, timings and query counts) to the pull request's review in
[GitApprove](https://gitapprove.com). Your own tests are never run: GitApprove's agent reads them
(fixtures, helpers, how the app starts and logs in) and writes its own scripts that show what the
pull request changes. The scripts assert nothing.

```yaml
on: pull_request

permissions:
  contents: read
  id-token: write

jobs:
  evidence:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - run: docker compose up -d && npm ci && npm run db:seed
      - uses: GitApprove/evidence@v1
```

Your organization must turn on **Accept evidence from GitHub Actions** in GitApprove (Team →
Evidence) and choose GitHub Actions (or both) as the evidence source.

## How it works

1. The action asks GitHub for an OIDC token (`id-token: write`; no API key or secret is needed)
   and indexes the checkout.
2. GitApprove's authoring agent is told exactly what each changed chunk should show, and the
   action is its executor: it writes the agent's capture scripts into the checkout under reserved
   `gitapprove-evidence` names, runs the ones the agent asks for on head or base, posts the
   results, and does what the answer asks next, until the agent is done and names the scripts it
   kept. They are deleted before the step ends and never committed.
3. The action runs the kept scripts, and only them, on the head (the checkout as your steps prepared it), then on the base
   revision in a separate worktree, after `base-setup` (by default the install command detected from
   your lockfiles). Your checkout is left as it was.
4. It uploads the results; the review shows them labeled "Ran in your GitHub Actions". The job
   summary links to the review.

## Inputs

| Input                        | Default                  | Meaning                                                                                                                         |
| ---------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `url`                        | `https://gitapprove.com` | The GitApprove URL.                                                                                                             |
| `audience`                   | the URL                  | OIDC audience; change only if GitApprove tells you to.                                                                          |
| `working-directory`          | `.`                      | The project directory (monorepos).                                                                                              |
| `timeout-minutes`            | `30`                     | Most time for one revision's tests (GitApprove's plan may set less).                                                            |
| `base-setup`                 | `auto`                   | `auto` (detected install), `none`, or a shell command run in the base worktree.                                                 |
| `base-setup-timeout-minutes` | `10`                     | Most time for the base setup.                                                                                                   |
| `secret-env`                 | (none)                   | Names of variables whose values are removed from everything uploaded (names with TOKEN, SECRET, PASSWORD, KEY, ... always are). |
| `authored-tests`             | `true`                   | Run GitApprove's capture scripts in this job (see below). `false`: no scripts, so the evidence run is skipped.                  |
| `fail-on-error`              | `false`                  | Fail the step when GitApprove is unreachable or refuses the upload. By default it only warns: GitApprove never fails your job.  |

Outputs: `run-id`, `status`, `review-url`, `summary`.

The tests get the job's environment (your `env:` and service settings) except GitHub's own
credentials (`ACTIONS_*`, `GITHUB_TOKEN`, `GH_TOKEN`), this action's inputs (`INPUT_*`), the
runner's command files and names the runner sets itself (`PATH`, `HOME`, `NODE_OPTIONS`, ...).
Secret evidence variables stored in GitApprove are never sent to a workflow: map your own secrets
into the step's `env`.

## GitApprove's capture scripts run in your job

**In this mode, the scripts GitApprove's agent writes for a pull request run in your workflow's job,
on your runner, with that job's environment** (minus the names above). They are written under
reserved names, run, and deleted before the step ends; they are never committed.

What they can reach:

- **The network.** Your runner's network is not restricted: an authored test can reach anything
  the job can (the internet, services the workflow starts, your private network on a self-hosted
  runner). GitApprove's "Test network" setting applies to its sandbox only; it does not limit your
  job.
- **The job's variables whose names do not look secret**, for example `DATABASE_URL`,
  `REDIS_URL` or a service's host and port. Names containing TOKEN, SECRET, PASSWORD, PASSWD,
  PRIVATE, CREDENTIAL, API_KEY, ACCESS_KEY, KEY (as a word, as in SIGNING_KEY) or AUTH, and those you list in `secret-env`, are
  removed. While any authored test is in the checkout, every test the step runs, your own
  included, runs without those secret-named variables: a test process loads more than the one
  file (every `_test.go` of a Go package, a JVM or .NET build, `conftest.py`, autoloaders), so
  an authored file could otherwise read them from inside your test's process. Your own tests
  keep them in runs with no authored test present. A credential in a variable with an ordinary
  name (say a password inside `DATABASE_URL`) is visible to authored tests: list such names in
  `secret-env`.

They are checked by the same rules as in GitApprove's sandbox (reserved `gitapprove-evidence`
file names, no child processes, no hosts but loopback, a safety screen), but in your CI **those
checks are not a security boundary**: they look at the text of a test, and code that a model
wrote from your pull request can get past a text check. In GitApprove's sandbox the boundary is
the isolated container with no network; in your job there is none beyond what your runner has.
Turn authored tests off where that is not acceptable.

To keep GitApprove-written code out of a workflow, set:

```yaml
- uses: GitApprove/evidence@v1
  with:
    authored-tests: false
```

Since evidence never runs your own tests, that workflow's evidence run is then skipped
("the workflow turned GitApprove's capture scripts off").

## Limits

- **github.com only.** The OIDC token must come from GitHub.com's issuer
  (`https://token.actions.githubusercontent.com`). GitHub Enterprise Server and GitHub Enterprise
  Cloud with a custom (per-enterprise) issuer are not supported yet: GitApprove refuses their
  tokens, and the step only warns.
- **Uploads.** Screenshots and screen recordings are uploaded one by one (in 16 MiB parts above
  that) to GitApprove's upload route with single-use tickets that expire after 10 minutes and are
  bound to each file's size and SHA-256; they are streamed into storage, never sent in an API
  request body. Only the manifests travel in the request. An artifact is at most 100 MiB and a run's at most 300 MiB. Playwright
  tests are recorded (WebM); a recording over 100 MiB is re-encoded smaller with `ffmpeg` when the
  runner has it (GitHub's Ubuntu runners do), and otherwise left out with a note; GitApprove's
  agent is told and asked for a shorter interaction.
- **Retries.** The upload is idempotent: if a request is retried after GitApprove stored the
  results, the step gets the same result, and the run is stored once.

## Forks and `pull_request_target`

GitHub gives pull requests from forks no OIDC token, so they get no evidence from this action; when
your organization also uses GitApprove's sandbox, forks are covered there. **Never use this action
in a `pull_request_target` workflow**: that event runs with your repository's secrets and write
token, so running a pull request's tests there hands both to its author. The action refuses to run
under it.

## Trust

The tests run on your runner, with whatever the job can reach. GitApprove's sandbox guarantees (no
network, an automated safety check before code runs) do not apply, and the review says so. Like the
sandbox's, the uploaded results come from the pull request's own code: GitApprove validates and
bounds them, and uses them only as evidence for the reviewer.

## Versions

`@v1` follows the newest 1.x release; pin `@v1.0.0` (or a commit SHA) for a fixed version. A
breaking change (inputs, outputs or the upload protocol) is a new major version and leaves `@v1`
where it is. What each version changed: [CHANGELOG.md](CHANGELOG.md), also its GitHub release.

This repository is published from `actions/evidence` in GitApprove's own (private) repository; `dist/` is the bundled build of it.

## License

[MIT](LICENSE).
