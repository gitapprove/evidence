# Changelog

The section for a version the deploy publishes becomes that version's GitHub release notes
in `GitApprove/evidence`; a release with no section here changed nothing you need to act on. `@v2` follows the newest 2.x release. If a 1.x release was
published, `@v1` stays on the newest 1.x release; a previous major line may still receive
backport patches (a patch above that line's newest release), and `@v1` follows it. A breaking change is a new major version,
declared with "Breaking:" in its section, and leaves the previous major's tag where it is.
Sections below 2.0.0 record pre-2.0 behavior; they are not retroactively edited, and the
2.0.0 section below is self-contained.

## 2.0.3

A shorter description, so that the action can be listed on the GitHub Marketplace. Nothing else
changed.

## 2.0.2

Python: a `sitecustomize.py` of your own, or the one Homebrew's Python has, runs again during an
evidence run. The action's own copy hid it, and on Homebrew's Python that made every package
installed with `pip` impossible to import.

Vitest 5: when the repository's folder is reached through a symbolic link, a run is again limited to
its own test file. Files whose names contain that file's name ran with it.

## 2.0.1

The environment stubs of an evidence run can no longer set variables that choose a compiler,
a build tool's flags or where a package manager loads its programs and configuration from (for
example `CFLAGS`, `MAKEFLAGS`, `RUSTFLAGS`, `PNPM_HOME`, `PIP_*`, `MAVEN_*` and `GRADLE_*`). Your
job's own environment is passed as before.

## 2.0.0

Runs GitApprove's capture scripts for a pull request in your own GitHub Actions job, after
your own setup steps, and sends the results (screenshots, recordings, request/response
captures, timings and query counts) to the pull request's review in GitApprove. It
authenticates with the job's GitHub Actions OIDC token (`id-token: write`), refuses
`pull_request_target` workflows, and gives fork pull requests no evidence. Inputs and
outputs are listed in the README; `authored-tests: false` turns GitApprove's capture
scripts off for a workflow, which skips its evidence run (your own tests are read as
reference, never run).

**Migration from a 1.x release, if you use one:** capture scripts do not receive every job
variable. Ordinary variables pass with no configuration, but a variable whose name looks
like a credential, or whose value carries one, is withheld — so if a capture script needs
`DATABASE_URL` (or another connection string carrying a password, or a credential-named
variable the script legitimately uses), name it in the `pass-env` input when you move to
`@v2`:

```yaml
- uses: GitApprove/evidence@v2
  with:
    pass-env: DATABASE_URL
```

Withheld names are printed in the job log with this `pass-env` fix, so a script that breaks
for a missing variable names the variable to declare. A variable passed through `pass-env`
that would have been withheld by default has its credential part redacted from everything
uploaded (the whole value only for an opaque credential-named variable; a dummy/short
placeholder is not made a redaction needle); an ordinary variable listed there is not
redacted. `secret-env` wins over `pass-env` when a name is in both, in any case.

Breaking: the environment capture scripts (and the base revision's `base-setup` command)
receive is withheld by default. This breaks with the pre-2.0 behavior recorded in the 1.x
sections below, whether or not a 1.x build was published. Capture scripts get the job's
environment by default, over GitApprove's plain evidence variables. Withheld by default,
and redacted from everything uploaded: GitHub's own credentials and command files (never
passed, whatever `pass-env` lists), the action's inputs, hard-reserved code-loading and credential-file names
(`NODE_OPTIONS`, `LD_PRELOAD`, `JAVA_OPTS`, `PYTHONBREAKPOINT`, `RUSTC_WRAPPER`,
`DOCKER_HOST`, `KUBECONFIG`, `GIT_ASKPASS`, and `NPM_CONFIG_*` other than the
cache/registry/proxy basics; toolchain and proxy/CA names such as `CC`/`CXX`, `CARGO_*`,
`PIP_*`, `MAVEN_*` and `HTTP_PROXY` are ordinary build configuration and pass),
secret-looking names (in any case or spelling, by the classifier below; a dummy/short
placeholder value such as `REQUIRE_AUTH=true` or `API_KEY=test` passes and is never a
redaction needle),
`secret-env` names, and values carrying a credential (a password or token in a URL or
connection string, a credential assignment, or a bare issuer-shaped token). The `pass-env`
input above is the explicit override for the name and value matching, for the capture
scripts and for `base-setup` alike: `base-setup` runs under the same withholding, keeping
the runner basics an install needs (PATH, HOME, locale, toolchain names and paths,
proxy/CA names, and the package cache/registry basics `PIP_INDEX_URL`,
`PIP_EXTRA_INDEX_URL` and `NPM_CONFIG_CACHE`/`NPM_CONFIG_REGISTRY`/`NPM_CONFIG_PREFIX` —
other `NPM_CONFIG_*` names stay out, and a registry or proxy value carrying a credential is
left out by default, declared through with `pass-env` when the install needs it).

- One credential-name classifier decides a variable's name, a credential assignment inside
  its value, and log scrubbing: ordinary configuration (`COOKIE_DOMAIN`, `COOKIE_SECURE`,
  `SESSION_TIMEOUT`, `MFA_ENABLED`, `OTP_LENGTH`, `DB_SEED_FILE`, `JWT_ISSUER`,
  `JWT_AUDIENCE`, `HMAC_ALGORITHM`, `SIGNING_ALGORITHM`, `SERVICE_ACCOUNT_EMAIL`) passes by
  default, and joined spellings (`SIGNINGKEY`, `SESSIONCOOKIE`, `ENCRYPTIONKEY`,
  `MASTERKEY`, `CLIENTKEY`, `ACCOUNTKEY`, `SESSIONKEY`, `RECOVERYCODE`, `BACKUPCODE`,
  `VERIFICATION_CODE`, `ONE_TIME_CODE`, `RESET_CODE`, `DISCORD_WEBHOOK_URL`, `WEBHOOK_URL`,
  `SESSIONID`, `PASSCODE`) are withheld, in both directions.
- Credential shapes recognized and redacted from everything uploaded include names such as
  `DB_PWD`, `PGPASSFILE`, `KEYSTORE`, `MFA_CODE` and `CLIENT_ASSERTION`; credential
  assignments numbered or value-suffixed (`password1=`, `secret_value=`, `client_key_data=`
  in a kubeconfig, `sessionid=`); GitApprove's own tokens joined to a preceding word or
  with a rewritten separator (`stored_gat1.…`, `gat1-…`, `gag-…`, `gtap-…`, `whsec-…`), and
  a `gag_` token whose first part is short; joined spellings (`SESSIONID`, `PHPSESSID`,
  `JSESSIONID`, `CONNECT_SID`, `SID`, `PASSCODE`, `PINCODE`, `OTPCODE`, `MFACODE`,
  `KEYFILE`, `SSHKEY`, `PGPASS`, `SLACK_WEBHOOK_URL`); credential assignments naming the
  credential's form (`mnemonic_phrase=`, `pass_phrase=`, `private_key_pem=`,
  `recovery_code=`, `auth_code=`, `otpcode=`, `passcode=`); and Stripe tokens with a
  rewritten separator. Ordinary lookalikes (`session_timeout=`, `token_count=`,
  `secret_name=`) are not redacted.
- `secret-env` and `pass-env` names are matched in any case (`secret-env: database_url`
  withholds `DATABASE_URL` and wins over `pass-env`), and a declaration that cannot be
  honored — a reserved name, a name not in the job, an invalid entry — is logged instead of
  silently ignored.
- Server and runner log scrubbing (GitApprove's side, beyond the action's upload
  redaction): credential assignments are scrubbed at write time in the runner's feedback
  logs, terminal artifacts and manifest, in Actions' second scrub and evidence log reads,
  and in PostHog log text and event properties, covering concatenated names (such as
  `apikey=`, `sessionid=`, `authcode=`, `otpcode=`, `pwd=`, `pin=`, `jwt=`, `sig=`),
  escaped JSON, `Cookie:` headers and bare `Bearer` values.

## 1.0.1

- Minitest 5: each test result is recorded once. 1.0.0 loaded every Minitest plugin as soon as
  minitest was required (Minitest 6, which Ruby 4 bundles, no longer loads them itself), and
  Minitest 5 then loaded them again, so each result was recorded twice. The evidence reporter is
  now loaded by name, on Minitest 6 only, and registers at most once.
- Minitest 6: only the evidence reporter is loaded, not every other Minitest plugin installed.
- Ruby 4: `bundle exec rspec` runs under the capture hook. The hook wrapped `require` in a way
  that Ruby 4's bundled-gems warning wrapper broke, so RSpec under Bundler failed before running
  any test.
- The capture hooks load wherever the action is installed. Before, a hooks path with a space or a
  quote turned Ruby's HTTP capture off (and on Minitest 6 lost the test results too) and broke
  Node.js's preload; one with the path separator (`:`) did the same for Python and .NET; and
  a home directory with a quote or `=` did so for the JVM, as did a quote for PHP. Ruby's hook is
  now named by feature in `RUBYOPT` with its directory on `RUBYLIB`, Node.js takes the path quoted,
  and a path a variable still cannot carry is reached through a plainly named link in the
  temporary directory.

## 1.0.0

The first release. Runs GitApprove's capture scripts for a pull request in your own GitHub Actions
job, after your own setup steps, and sends the results (screenshots, recordings, request/response
captures, timings and query counts) to the pull request's review in GitApprove.

- Authenticates with the job's GitHub Actions OIDC token (`id-token: write`); no API key.
- Runs the capture scripts GitApprove's authoring agent keeps on the head (your checkout as your
  steps prepared it), then on the base in a separate worktree; your checkout is left as it was.
- Refuses `pull_request_target` workflows; pull requests from forks get no evidence.
- Inputs and limits: see the README.
