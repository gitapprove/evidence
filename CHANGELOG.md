# Changelog

Each version's section is its GitHub release notes in `GitApprove/evidence`. `@v1` follows the
newest 1.x release.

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
