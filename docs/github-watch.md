# GitHub change alerts

`scripts/github_watch.py` compares the organization with its state an hour ago and sends an alert for each
security-relevant change. It runs outside GitHub, so someone who takes over the organization can't switch it off there.

The weekly `scripts/audit_org.py` answers a different question: whether the organization is set up as intended.

## What it reports

| Severity | Change |
| --- | --- |
| Critical | New member, admin, outside collaborator, invitation, app, deploy key, webhook or runner |
| Critical | Organization or Actions setting changed; ruleset changed or removed |
| Critical | Private repository made public, or a repository removed |
| Critical | Release published by a person, or its files replaced or removed |
| Critical | New leaked-secret alert |
| Warning | Something above removed, a repository or ruleset added, a secret added, replaced or removed |
| Warning | A part GitHub no longer lets the check read |

It shows what changed, not who did it. Look that up in the organization's audit log on GitHub.

Archived repositories are only watched for visibility and removal. Of each repository's releases, the newest 30 are
watched.

## GitHub App

Create a private GitHub App in the organization, without a webhook, and install it on all repositories. Every
permission is **read-only**:

- **Repository:** Administration, Contents, Metadata, Secrets, Secret scanning alerts, Webhooks
- **Organization:** Administration, Members, Secrets, Self-hosted runners, Webhooks

The first alert lists any part that can't be read. On private repositories, some parts need a paid GitHub plan.

## Settings

| Variable | Meaning |
| --- | --- |
| `GITHUB_WATCH_ORG` | Organization name |
| `GITHUB_WATCH_APP_ID`, `GITHUB_WATCH_INSTALLATION_ID` | From the app's settings page and its installation address |
| `GITHUB_WATCH_APP_KEY_FILE` | File with the app's private key |
| `GITHUB_WATCH_TOKEN_FILE` | File with a token, instead of the three app settings |
| `GITHUB_WATCH_STATE_FILE` | Where the last state is kept |
| `GITHUB_WATCH_WEBHOOK_URL` | IncidentRelay's generic webhook address |
| `GITHUB_WATCH_WEBHOOK_TOKEN_FILE` | File with the token of the IncidentRelay route |
| `GITHUB_WATCH_HEARTBEAT_URL` | Optional address to call after each good run, without its token, ending with `/` |
| `GITHUB_WATCH_HEARTBEAT_TOKEN_FILE` | File with the last part of that address, its token |
| `GITHUB_WATCH_PUBLISHERS` | Accounts that may publish releases. Default: `github-actions[bot]` |
| `GITHUB_WATCH_IGNORE` | Patterns to leave out, such as `runners/app/*`, separated by commas |

## Running it

It needs Python 3.11 or newer and `openssl`, and no Python packages.

```bash
python3 scripts/github_watch.py --dry-run  # prints changes, sends and saves nothing
python3 scripts/github_watch.py
```

The first run records the current state and sends one alert to say so. A failed run saves nothing and skips the
heartbeat, so the next run repeats its alerts. Every change is also printed as a line of JSON.
