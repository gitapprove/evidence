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
      - uses: GitApprove/evidence@v2
```

Your organization must turn on **Accept evidence from GitHub Actions** in GitApprove (Organization →
Evidence) and choose GitHub Actions (or both) as the evidence source.

Pin `@v2` for the newest 2.x release. If a 1.x release was published, `@v1` stays on the
newest 1.x release; a previous major line may still receive backport patches and minors, and its major
tag follows them.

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

| Input                        | Default                  | Meaning                                                                                                                                                                                                                                                                   |
| ---------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`                        | `https://gitapprove.com` | The GitApprove URL.                                                                                                                                                                                                                                                       |
| `audience`                   | the URL                  | OIDC audience; change only if GitApprove tells you to.                                                                                                                                                                                                                    |
| `working-directory`          | `.`                      | The project directory (monorepos).                                                                                                                                                                                                                                        |
| `timeout-minutes`            | `30`                     | Most time for one revision's tests (GitApprove's plan may set less).                                                                                                                                                                                                      |
| `base-setup`                 | `auto`                   | `auto` (detected install), `none`, or a shell command run in the base worktree.                                                                                                                                                                                           |
| `base-setup-timeout-minutes` | `10`                     | Most time for the base setup.                                                                                                                                                                                                                                             |
| `secret-env`                 | (none)                   | Names of variables withheld from capture scripts and removed from everything uploaded (secret-looking names and values carrying a credential already are). Wins over `pass-env`.                                                                                          |
| `pass-env`                   | (none)                   | Names of variables passed to capture scripts even though they would be withheld by default (a secret-looking name, or a value carrying a credential); its credential part is still redacted from everything uploaded; the declaration reaches the base setup command too. |
| `authored-tests`             | `true`                   | Run GitApprove's capture scripts in this job (see below). `false`: no scripts, so the evidence run is skipped.                                                                                                                                                            |
| `fail-on-error`              | `false`                  | Fail the step when GitApprove is unreachable or refuses the upload. By default it only warns: GitApprove never fails your job.                                                                                                                                            |

Outputs: `run-id`, `status`, `review-url`, `summary`.

Capture scripts get the job's environment by default, over GitApprove's plain evidence
variables: ordinary variables need no configuration. Withheld by default, and redacted from
everything uploaded: secret-looking names (in any case or spelling: `api_token`,
`clientSecret`), names you list in `secret-env`, and values carrying a credential (a password
or token in a URL or connection string, a credential assignment such as `DB_PASSWORD=...`,
`spring.datasource.password=...`, `--password=...`, `x-api-key: ...` or `Cookie: session=...`
in key=value, JSON (escaped included), YAML, header or command-line form, a bare
issuer-shaped token such as `ghp_...`, `sk-...`, a JWT or `AKIA...` under any name, or an
`Authorization: Bearer` value). Ordinary configuration names pass by the same
classifier (`COOKIE_DOMAIN`, `SESSION_TIMEOUT`, `MFA_ENABLED`, `JWT_ISSUER`,
`SIGNING_ALGORITHM`, `SERVICE_ACCOUNT_EMAIL`), and joined spellings are withheld
(`SIGNINGKEY`, `SESSIONCOOKIE`, `RECOVERYCODE`, `WEBHOOK_URL`, `SESSIONID`). A dummy/short
placeholder value (`REQUIRE_AUTH=true`, `API_KEY=test`) is not a credential: it passes by
default and is never made a redaction needle. Toolchain and proxy/CA names (`CC`/`CXX`,
`CARGO_*`, `PIP_*`, `MAVEN_*`, `HTTP_PROXY`, `SSL_CERT_FILE`, ...) are ordinary build
configuration and pass by default; only code-loading and credential-file names stay
hard-reserved. List a name in
`pass-env` to pass it anyway, to the capture scripts and the base setup command: the script gets the value, but its
credential part is redacted from everything uploaded (the whole value only for an opaque
credential-named variable; a dummy/short placeholder such as `test` is not made a redaction
needle); an ordinary variable listed in `pass-env` is not redacted. `secret-env` and
`pass-env` names are matched in any case, and a declaration that cannot be honored (a
reserved name, a name not in the job) is logged. Always withheld, whatever you list: GitHub's own credentials (`ACTIONS_*`,
`GITHUB_TOKEN`, `GH_TOKEN`), this action's inputs (`INPUT_*`), the runner's command files and
names the runner sets itself (`PATH`, `HOME`, `NODE_OPTIONS`, ...). The step logs the names
withheld by the default matching, with the `pass-env` fix. The `base-setup` command for the base
revision runs under the same withholding: GitHub's credentials and command files
never reach it (in any case), `secret-env` names are left out, hard-reserved code-loading
names (`NODE_OPTIONS`, `LD_PRELOAD`, `JAVA_OPTS`, `PYTHONBREAKPOINT`, `RUSTC_WRAPPER`,
`DOCKER_HOST`, `KUBECONFIG`, `GIT_ASKPASS`, and `NPM_CONFIG_*` other than the basics below, in
any case) are left out, and credential-looking names and values are left out unless named in
`pass-env` — the declaration reaches base setup too, so a private registry or authenticated
proxy the install needs is declared through. Runner basics an install
needs stay (`PATH`, `HOME`, locale, toolchain names and paths, proxy/CA names, ordinary
lower-case names like `http_proxy`, and the package cache/registry basics `PIP_INDEX_URL`,
`PIP_EXTRA_INDEX_URL` and `NPM_CONFIG_CACHE`/`NPM_CONFIG_REGISTRY`/`NPM_CONFIG_PREFIX`); a
registry or proxy value carrying a credential is left out by default like any other
credential-bearing value. Secret evidence variables stored in
GitApprove are never sent to a workflow.

## GitApprove's capture scripts run in your job

**In this mode, the scripts GitApprove's agent writes for a pull request run in your workflow's job,
on your runner, with that job's environment (minus the withheld variables below).** They are written under
reserved names, run, and deleted before the step ends; they are never committed.

What they can reach:

- **The network.** Your runner's network is not restricted: an authored test can reach anything
  the job can (the internet, services the workflow starts, your private network on a self-hosted
  runner). GitApprove's "Test network" setting applies to its sandbox only; it does not limit your
  job.
- **The job's variables, minus the credential-looking ones.** Ordinary job variables and
  GitApprove's plain evidence variables reach them by default. Credential-looking names by the one classifier (joined spellings such as `SIGNINGKEY`,
  `SESSIONCOOKIE`, `RECOVERYCODE`, `WEBHOOK_URL` and `SESSIONID` included; ordinary
  configuration such as `COOKIE_DOMAIN`, `SESSION_TIMEOUT`, `JWT_ISSUER` and
  `SIGNING_ALGORITHM` passes; matched in any case or spelling, so `api_token` and
  `clientSecret` count), names you list in `secret-env`, and any value carrying a credential —
  a password inside `DATABASE_URL`, a connection string's
  `password=` — are withheld whatever their name, unless you explicitly list the name in
  `pass-env` (for a test database URL, say): then the value is passed to the capture scripts (and the base setup command)
  but its credential part is still redacted from everything uploaded. `secret-env` wins over
  `pass-env`. While any
  authored test is in the checkout, every test the step runs runs without the withheld
  variables: a test process loads more than the one file (every `_test.go` of a Go package, a
  JVM or .NET build, `conftest.py`, autoloaders), so an authored file could otherwise read
  them from inside your test's process.

They are checked by the same rules as in GitApprove's sandbox (reserved `gitapprove-evidence`
file names, no child processes, no hosts but loopback, a safety screen), but in your CI **those
checks are not a security boundary**: they look at the text of a test, and code that a model
wrote from your pull request can get past a text check. In GitApprove's sandbox the boundary is
the isolated container with no network; in your job there is none beyond what your runner has.
Turn authored tests off where that is not acceptable.

To keep GitApprove-written code out of a workflow, set:

```yaml
- uses: GitApprove/evidence@v2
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

`@v2` follows the newest 2.x release; pin `@v2.0.0` (or a commit SHA) for a fixed version.
If a 1.x release was published, `@v1` follows the newest 1.x release; a previous major line
may still receive backport patches and minors, and its major tag follows them. A breaking change
(inputs, outputs, the environment capture scripts receive, or the upload protocol) is a new
major version, declared with "Breaking:" in its changelog section, and leaves the previous
major's tag where it is; a default or runtime change within the same runtime kind is a minor
version unless it breaks that contract. What each version changed: [CHANGELOG.md](CHANGELOG.md); the
section for a version the deploy publishes becomes its GitHub release notes.

This repository is published from `actions/evidence` in GitApprove's own (private) repository; `dist/` is the bundled build of it.

## License

[MIT](LICENSE).
