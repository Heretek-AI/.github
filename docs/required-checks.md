# Required checks

Every repository has one check that must be green before a pull request merges. It is called **Required**, and it passes only when everything else that matters passed.

## What it covers

| Check | Fails when | Where it lives |
| --- | --- | --- |
| Machine-local paths | A tracked file names a folder on someone's own machine | `hygiene.yml` |
| Workflow syntax | GitHub could not run a workflow file (actionlint) | `hygiene.yml` |
| Workflow security | A workflow has a high-severity problem (zizmor) | `hygiene.yml` |
| Secrets | The git history has a leaked credential (gitleaks, and TruffleHog for live ones) | `secrets.yml` |
| Dependencies | A dependency has a known vulnerability with severity 7.0 or higher (OSV-Scanner) | `checks.yml` |
| The repository's own jobs | Its tests, build or lint fail | The repository's `ci.yml` |

`checks.yml` runs the first five. Code quality, dead code, spelling and AI review stay advisory, in their own workflows.

## Adding it to a repository

1. Copy [`templates/workflows/checks.yml`](../templates/workflows/checks.yml) to `.github/workflows/ci.yml`, or add its `shared` and `required` jobs to the `ci.yml` that is there.
2. Replace the all-zero pin with the full commit SHA of the newest version of this repository.
3. List every job of the repository's own under `needs` of `required`.
4. Leave the repository's `hygiene.yml` alone. `scripts/sync-fleet.sh` puts it back when it is missing, and the ruleset may still name its check.
5. Open a pull request and look at the result of **Required**.
6. In the repository's ruleset, make **Required** the only required status check.

Only ever change the ruleset after **Required** has run once on the default branch. A ruleset that names a check that never runs blocks every merge.

## When a finding is wrong

Write the exception down in the repository, with the reason, so that it is reviewed like any other change:

- A made-up credential in a test: add the finding's fingerprint to `.gitleaksignore`.
- A vulnerability that cannot affect the repository: add it to `osv-scanner.toml`, with `reason`.
- A workflow finding: add it to `.github/zizmor.yml`.

A credential that was ever real is not a wrong finding. Revoke it first.
