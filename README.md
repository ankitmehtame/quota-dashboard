# Quota / usage

A Node service and installable PWA for AI usage across multiple machines and provider
quota status. Local and remote usage reporting requires the external `ccusage`
command-line tool. Remote agents send their usage to the dashboard over HTTP(S).

## Run

```sh
cd src
npm start
```

The server requires Node.js 22 or newer. `npm start` compiles the TypeScript source
to `src/dist/` before starting the server. Install and configure `ccusage` separately
if you want local usage statistics; the dashboard reports an error when the command
is unavailable.

For development and verification, run `npm run build` or `npm test` from `src/`.

The build renders `src/public/icon.svg` into 192px and 512px PNG app icons with
content-hashed filenames and writes their URLs into the generated PWA manifest.
It also includes them in the service worker's offline cache. Edit the SVG and
rebuild to change the installed app icon. Chrome checks the manifest periodically
and can update installed icons without reinstalling, but the update is not immediate.
The manifest URL stays fixed and the server serves it with `Cache-Control: no-cache`.

The build also puts the version and a content hash in the script and style addresses,
such as `/app.js?v=0.120.0-0a1b2c3d4e5f6789`, and in the name of the offline cache.
Each release has new addresses, so browsers do not use a cached copy from an older
release. Neither do proxies that treat the query string as part of the address, which
is Cloudflare's default. The page and `sw.js` keep fixed addresses and are served with
`Cache-Control: no-cache`.

The Build number in the footer is the version of the open page. Hover, focus or tap it
to see the server's version too, with a tick when they match or yellow reload arrows
when they do not. When the two differ, after an update or a rollback, the page shows a notice
with a **Reload** button; it never reloads by itself. It compares them when it loads
data, when you return to the tab, and every 15 minutes while the tab is visible.
Dismissing the notice hides it until the server's version changes again or the page is
reloaded.

Open `http://127.0.0.1:4173`. To expose it on your local network, run:

```sh
HOST=0.0.0.0 npm start
```

### UI demo

Run `npm ci` followed by `npm run demo` from `src/`, then open
`http://127.0.0.1:4174`. The demo uses sample quota and usage data, including an
offline machine with stored usage. Try the period selector, machine filters,
quota markers, model details, and settings. Changes stay in memory until the
demo restarts. It never reads credentials or usage files, contacts providers,
or starts collectors. Set `DEMO_PORT` to choose another local port.
For LAN access, run `DEMO_HOST=0.0.0.0 npm run demo` and open port 4174 on
the server's LAN address. The demo has no authentication; use a trusted network.

Application TypeScript source lives in `src/`; generated runtime JavaScript is written
to `src/dist/` and is ignored by git. GitHub Actions uploads the contents of `src/dist/`
as the `quota-dashboard-node` artifact. Each build also writes a deterministic Git-derived
version to `src/dist/version.json` and into the page, whose footer shows it. Tagged commits
use their `vX.Y.Z` tag; other commits use a version such as `0.1.0-dev.3+gba87213`.
Extract it on a Node.js 22+ host and run
`node server.js` from the extracted directory.

## Releases

Every push to `main` automatically creates the next minor version tag (`vX.Y.0`)
and GitHub Release. The release is created after the build, tests, and runtime
smoke test pass. Tags whose commits are on `main` create regular releases; tags
from other branches create pre-releases. Each release includes separate compressed
dashboard and remote-agent Node.js archives. Manual tag pushes are intended for branch pre-releases;
normal releases should be produced by merging to `main`.

Extract `quota-dashboard-node-vX.Y.Z.tar.gz` on a Node.js 22+ host and run
`node server.js` from the extracted directory. To install only a remote agent,
extract `quota-dashboard-remote-agent-vX.Y.Z.tar.gz` and run its bundled installer:

```sh
REMOTE_AGENT_DIR="${HOME}/.local/share/quota-dashboard/remote-agent"
mkdir -p "${REMOTE_AGENT_DIR}"
tar -xzf quota-dashboard-remote-agent-vX.Y.Z.tar.gz --strip-components=1 -C "${REMOTE_AGENT_DIR}"
"${REMOTE_AGENT_DIR}/setup.sh"
```

The remote agent uses only Node.js built-ins, so installation does not need npm or
network access. Install Node.js 22+ and `ccusage` separately first.
Keep `${HOME}/.local/share/quota-dashboard/remote-agent` in place after installation;
`setup.sh` records the absolute path to its `index.js`. Host upgrades remain manual:
replace that directory with a newer archive, then rerun its `setup.sh`:

```sh
REMOTE_AGENT_DIR="${HOME}/.local/share/quota-dashboard/remote-agent"
rm -rf "${REMOTE_AGENT_DIR}"
mkdir -p "${REMOTE_AGENT_DIR}"
tar -xzf quota-dashboard-remote-agent-vX.Y.Z.tar.gz --strip-components=1 -C "${REMOTE_AGENT_DIR}"
"${REMOTE_AGENT_DIR}/setup.sh"
```

## Configuration

Provider enablement and dashboard order are stored in `~/.config/quota-dashboard/config.json` with mode `0600`.
Usage sources are discovered from normalized tool files across all stored hosts and dates,
not just the selected chart range. Newly discovered tools default to enabled. Manage
Providers saves each tool's preference under `usageSources` by its sanitized tool ID,
including preferences for tools no longer present on disk. Known tools keep their display
names and colors; other tools use title-cased names and stable palette colors. Shared
multi-agent rows are included whenever at least one usage source is enabled.
Discovery scans are cached for 30 seconds and invalidated after each successful ingest.
Files added directly by another process appear after the cache expires.

### Quota list

Each enabled provider is one row, in the order set in Settings; rows are never
re-sorted. A row has three columns: the short window (any window up to a day, such as
5-hour or daily, with an hour's leeway, so up to 25 hours), the weekly
window, and Other. Each window sits in the column that matches its length. When two
windows want Short or Weekly, the one the provider reports first keeps it, so a
provider's main limits stay in place. The others compete for Other with Other's own
windows, and the most used wins, so a full model limit such as Claude's Fable limit is
shown. A window left without a column is listed only when the row is expanded.

A collapsed row draws each window as a ring. The arc is the share used, the number in the middle is that share
rounded down to a whole percent, and a tick on the ring marks how much of the window has passed. Hover, focus or
tap a ring for the exact reading, the elapsed share, when the window ends and when the reading was taken. Expanding a
row keeps its rings and adds a bar for every window, with the same tick. Rings and bars keep the provider's colour;
a warning, such as an OpenRouter run-out date, shows in the text. A reset time that has already passed is not shown.

A pill beside each ring and bar shows the window's pace: the share used against the share of the window that had
passed when the reading was taken. More than 5 points over is ahead of pace (orange, trending up), more than 5 under
is under pace (green, trending down), and anything between is on pace (green, gauge). The pill sits before a ring's
countdown, before a bar cell's value, and at the start of a detail line's pacing row. Hover, focus or tap it for the
readings and when the window ends, and for where the window is heading on a straight line from its start through the
reading:

- Ahead of pace: how long before the reset the limit is reached, and at about what time, or "Limit reached" when it
  already is.
- Under pace: about how many points will be left unused at the reset.
- On pace: no projection.

The Claude API credit has the same pill beside the amount under Claude's name and in its details.
Its pace is measured at the time Anthropic's data is from. The total can include some costs from
after that, so the pace can read too high, mostly in the first days after a reset. Spending can go
past the credit, so the pill says when the credit is used up instead of when a limit is reached.
The pill's popup, which hovering the amount opens too, also gives the time Anthropic's data is from
and the time after which a refresh reads the costs again.

OpenRouter's monthly spend counts as ahead of pace whenever the account balance is projected to run out before the
month ends, and its pill gives that run-out, as the cell's "out ~" date does. In the first three days of a month the
spend rate is too noisy to project from, so neither gives a date.

Collapsed rows show only these windows, with OpenRouter's account balance and what is left of
the Claude API credit under the provider's name. Expand a row with its chevron, or by clicking
it, to see pacing, reset dates, plan and renewal, credit balances, errors and
breakdowns such as Grok's per-product split. One row is open at a time, and the
browser remembers which. The refresh button at the end of each row refreshes that
provider. A status line under the provider's name appears only when something needs attention
(paused, stale, error, setup needed). Below 720px wide, each row stacks: name and buttons
on one line, its windows in three columns underneath. Each OpenRouter key has its own row,
and so does each Codex account.

A usage limit reset that expires within 72 hours turns the row's reset chip amber,
with the time left until the soonest one, and marks the row's left edge. When the
list has more rows than fit, it scrolls inside a capped height so the Usage section
stays on screen, and the line below the list counts the rows still below, including
any with a reset about to expire.

### Provider and tool icons

Known providers and usage tools display locally served SVG icons. Unknown tools keep
their palette squares, and chart bars keep their existing colors. Bundled icons work
without upstream connectivity. Opening the dashboard or returning to its tab asks the
server to check for updates, at most once per 24 hours across all clients. The server
contacts only the approved selfh.st and theSVG asset URLs for these icons; browsers never contact those
sites directly. Updates run in the background and appear on a subsequent opening.

In Settings, Appearance, each configured OpenRouter label has a selfh.st icon slug
field beside its color controls. Use the catalog link to find a slug, such as
`home-assistant`. Leaving the field or pressing Enter fetches a preview through the
server. Leaving Appearance or closing Settings saves assignments, even if the icon
could not be fetched. Clear the field to remove an assignment. Failed previews use
the label's color and show an error only on that Appearance row. Edit the slug to
retry. Successfully fetched icons receive the same daily background updates as
built-in icons. Built-in rows show their actual source identifier read-only.

Assignments follow the exact configured label after trimming, not a key. Keys with
the same label share an icon. Renaming a label starts without an icon. Assignments
for removed labels are deleted only when the key configuration can be confirmed;
an invalid or incomplete configuration preserves them.

Validated icons are stored in an `icons` directory beside `USAGE_DATA_DIR`, by default
`~/.local/share/quota-dashboard/icons`. Keep this directory writable and persistent
alongside usage storage when deploying the dashboard. Failed or unsafe updates retain
the last valid copy and are logged without dashboard alerts. The service worker caches
icons for offline use. Sources, license notices, and modifications are recorded in
[`src/public/icons/ATTRIBUTION.md`](src/public/icons/ATTRIBUTION.md).

No machine-specific absolute paths or identifiers are stored in the application. Provider credentials and machine-specific overrides remain server-side and can be supplied through environment variables:

- `CCUSAGE_BIN` (defaults to `ccusage`)
- `USAGE_TIMEZONE` (server-authoritative IANA timezone; defaults to the server timezone)
- `USAGE_DATA_DIR` (defaults to `~/.local/share/quota-dashboard/usage`)
- `QUOTA_LOG_DIR` (optional daily-log directory; see Logging below)
- `CCUSAGE_HOT_INTERVAL_MS` (local hot refresh interval; defaults to 600000)
- `CCUSAGE_HOT_TIMEOUT_MS` (local hot command timeout; defaults to 600000)
- `CCUSAGE_HOT_ONLINE_TIMEOUT_MS` (timeout for the online hot attempt before falling back to cached pricing; defaults to 120000)
- `CCUSAGE_COLD_TIMEOUT_MS` (local cold command timeout; defaults to 1800000)
- `CCUSAGE_COLD_INTERVAL_MS` (local cold scheduler interval; defaults to 86400000)
- `CCUSAGE_COLD_MODE` (`offline` or `online`, defaults to `offline`)
- `SNAPSHOT_MAX_AGE_DAYS` (days to keep finished manual cold snapshots before pruning; must be greater than `0`, defaults to `30`)
- `SNAPSHOT_MAX_MANUAL_RUNS` (maximum finished manual cold runs to keep, including `undo:` runs; accepts `0`, defaults to `50`)
- `SNAPSHOT_MAX_SCHEDULED_RUNS` (maximum finished scheduled cold runs to keep across all scheduled runs that took a snapshot; accepts `0`, defaults to `14`)
- `SNAPSHOT_TOMBSTONE_DAYS` (days to keep tombstones and stopped or reverted host records after the last prune or revert; must be greater than `0`, defaults to `30`)
- `LOCAL_HOST_ID` (defaults to the sanitized system hostname)
- `REMOTE_API_TOKEN` (enables remote usage; agents send it as a bearer token. Without it the remote endpoints return 404)
- `REMOTE_STALE_AFTER_SECONDS` (a remote host shows as offline once it has not checked in for this long; defaults to `1500`)
- `REMOTE_MAX_BODY_BYTES` (largest accepted ingest request; defaults to and is capped at 32 MiB)
- `REMOTE_LOCAL_TRIGGER_PORT` (the loopback port the PWA calls to wake an agent on the same device; defaults to `4174`)
- `OPENROUTER_API_KEY`
- `OPENROUTER_KEY_<number>_LABEL` and `OPENROUTER_KEY_<number>` (multiple labeled OpenRouter keys)
- `OPENROUTER_MANAGEMENT_API_KEY`, `OPENROUTER_USAGE_KEYS`, `OPENROUTER_QUOTA_KEYS`, `OPENROUTER_INACTIVE_KEYS` (OpenRouter model and token usage; see below)
- `OPENROUTER_CREDIT_KEYS` (explicit association of quota rows with the management key's account balance; see below)
- `OLLAMA_API_KEY` (reserved for Ollama Cloud API requests)
- `OPENCODE_GO_API_KEY` (optional OpenCode Go API key; when unset, the dashboard uses OpenCode's own sign-in. It replaces `OPENCODE_GO_WORKSPACE_ID` and `OPENCODE_GO_AUTH_COOKIE`, which are no longer read)
- `OPENCODE_AUTH_PATH` (defaults to `~/.local/share/opencode/auth.json`; OpenCode Go and the mark on the Codex account OpenCode uses look for OpenCode's database in this file's directory, and when this is unset uses `$XDG_DATA_HOME/opencode` if `XDG_DATA_HOME` is set)
- `OPENCODE_DB` (OpenCode's database file, absolute or relative to that directory; defaults to `opencode.db`. Set it for OpenCode builds that use another file name, such as `opencode-local.db` for source builds)
- `QUOTA_CACHE_TTL_SECONDS` (defaults to `120` for existing providers; Claude and Antigravity use `300`)
- `CODEX_AUTH_PATH` (defaults to `~/.codex/auth.json`)
- `CODEX_ACCOUNT_<number>_LABEL` and `CODEX_ACCOUNT_<number>_AUTH_PATH` (more Codex accounts; see below)
- `CODEX_API_ADMIN_KEY` and `CODEX_API_MONTHLY_BUDGET_USD`, or `CODEX_ACCOUNT_<number>_API_ADMIN_KEY` and `CODEX_ACCOUNT_<number>_API_MONTHLY_BUDGET_USD` (OpenAI API spend beside a Codex account; the budget defaults to `50`; see below)
- `CLAUDE_API_ADMIN_KEY`, `CLAUDE_API_CREDIT_RESETS_AT` and `CLAUDE_API_MONTHLY_CREDIT_USD` (monthly Claude API credit on the Claude row; the credit defaults to `100`; see below)
- `CLAUDE_OAUTH_TOKEN` (Claude subscription OAuth access token, not an API key)
- `CLAUDE_AUTH_PATH` (explicit Claude credential file)
- `CLAUDE_CONFIG_DIR` (directory containing `.credentials.json`)
- `CLAUDE_USER_AGENT` (defaults to `claude-code/2.1.69`)
- `CLAUDE_RESET_USER_AGENT` (defaults to `claude-cli/2.1.280 (external, cli)` for reset grants; non-empty printable ASCII only)
- `GROK_AUTH_PATH` (Grok CLI login file; defaults to `$GROK_HOME/auth.json`, then `~/.grok/auth.json`)
- `GROK_HOME` (Grok CLI home directory, used for the login file when `GROK_AUTH_PATH` is unset)
- `GROK_CLIENT_VERSION` (sent as `x-grok-client-version`; defaults to `1.0.92`)
- `AGY_PATH` (Antigravity CLI binary; defaults to `agy` on `PATH`)
- `CONFIG_PATH` (defaults to `~/.config/quota-dashboard/config.json`)
- `HOST` and `PORT` (server bind address and port)

Ollama Cloud reads `OLLAMA_API_KEY` from the environment or from
`~/.config/quota-dashboard/.env`. Usage is fetched from
`https://ollama.com/api/balance`. Monthly quota usage is calculated as
`(allowance_usd - balance_usd) / allowance_usd * 100`. The row shows included
credits remaining, credits used, the monthly allowance, and the reported reset
date. Elapsed time uses the API's actual billing-period dates. A balance summary
below the quota windows shows total available credits with an included/purchased
breakdown, including zero purchased credits. Purchased credits do not affect the monthly percentage.
There is no fallback to `/api/usage` or its old limit response format.

### Model families

The `Tools | Families` switch above the usage chart sets what the bars, legend and hover text
are split by. Families are groups of models such as GPT, Claude or Gemini, whichever tool used
them. Totals stay the same. Each browser remembers its choice, and each view keeps its own
legend filter. The hover text lists a bar's 12 largest parts and counts the rest.

Click a bar for its models, with subtotals. In Tools they are listed by tool, and a tool's
models are split by family when it used several families and at least one of them has several
models. In Families they are listed by family, then by model, then by the tools that used it. If
only one tool used a model, it is named beside the model, not in a row below. A route such as `openai/` is dropped there,
and case is ignored, so `openai/gpt-5.4` and `gpt-5.4` count as one model, and so do `MiniMax-M3` and `minimax-m3`.

The families and the companies behind them come from [models.dev](https://models.dev). A model
listed there has the family it is listed with, so Gemini's image models are under Nano. For
other models, the page looks for a family's name in the model name. A route such as `openai/`
is ignored. Names that hide the model, such as `auto`, are under Other. So are `hermes-agent` and
`hermes-default`, which are settings of the Hermes tool and not Nous Research's models. Composer is not in that
catalog, so the dashboard adds it, under xAI.

A family takes the first of these colors:

1. The one chosen for it in Settings → Appearance → Families, saved for every device.
2. The color of its company's tool: Claude for Anthropic, Codex for OpenAI, Antigravity for
   Google, and Grok Build for xAI.
3. A default color shared by all families of that company. Two companies can get the same one.

Families from Anthropic, OpenAI, Google and xAI have the Claude, OpenAI, Gemini and Grok logos.
Composer has Cursor's. Other families have their company's logo from models.dev, in the family's
color. If models.dev has no logo of the company, they have a square in that color.

The server checks `https://models.dev/models.json` once a day, starting a minute after it
starts, and downloads it only if it changed. The request carries nothing about your usage, and
browsers never contact models.dev. The last good copy is kept in `model-families.json` beside
`USAGE_DATA_DIR`, and is used however old it is, so nothing changes without internet. A failed
or incomplete download leaves it alone and is tried again after about an hour. Families and
models that leave the catalog are kept. Each release also has a copy, which fills in what the
saved one lacks. Where they differ, the newer one counts.

After each check that works, the server downloads the companies' logos from
`https://models.dev/logos/labs/`. It asks for the logo of every company in the catalog, whichever
models you use, so the requests carry nothing about your usage. Each logo passes the same check as
the other icons. The last good copies are in `maker-logos.json`, beside `model-families.json`. A
logo that fails keeps its last copy until the next day. If no logo can be downloaded, the server
tries again after about an hour. Each release also has a copy, and the newer copy of each logo counts.

Run `npm run update-families` in `src/` to update both copies that ship with a release.

### Several Codex accounts

To show the quota of more than one ChatGPT subscription, sign in to each extra account in
a Codex home of its own, as the account running the dashboard:

```sh
mkdir -p ~/.codex-work
CODEX_HOME=~/.codex-work codex login
```

Then list its login file in `~/.config/quota-dashboard/.env` and restart the service:

```dotenv
CODEX_ACCOUNT_1_LABEL=Work
CODEX_ACCOUNT_1_AUTH_PATH=~/.codex-work/auth.json
```

The login in `CODEX_AUTH_PATH` stays the first account, labeled "Default". To name it, add
a numbered entry with the same path. It keeps its row even without a login, so set
`CODEX_AUTH_PATH` to an account you use. Numbers may have gaps, and an entry without a
label is called "Account" and its number. With one account, the row is named "Codex" as
before.

Never copy an `auth.json` to add an account. The dashboard renews expired logins and saves
them to the file, so two copies of one login end up signing each other out. An entry that
repeats another entry's file shows an error. Codex must keep its login in a file: set
`cli_auth_credentials_store = "file"` in that home's `config.toml` if it uses the system
keyring.

One account's error does not hide the others, and the refresh button on any Codex row
refreshes them all. API clients should read `codexAccounts`, which is present only with
several accounts. The provider-level windows, plan, renewal date and reset credits are the
default account's, even when it fails. `configured` and `status` cover all accounts: `status`
is `partial` when only some could be read. `error` is the default account's message if it
failed, or a general one if only others did.

A small OpenCode icon marks the account OpenCode is using; hover over it or tap it for
details. The dashboard compares the account ID of the OpenAI login selected in OpenCode v2's
database with the ID in each Codex login file. It opens the database read-only and never uses
or renews the login there. SQLite may still create its usual `-wal` and `-shm` files beside
the database, as it does when OpenCode opens it. A switch in OpenCode shows at the next quota read. If OpenCode is
using an account that is not listed, a note under the Codex rows says so. The note is left out
if a row's own account ID cannot be read, because that row could be the account. There is no
icon or note if the database cannot be read, or if several rows have the ID OpenCode is
using. OpenCode's "Codex browser (legacy)" and "Codex device code (legacy)" sign-ins save an
account ID, but its newer "Sign in with ChatGPT" does not, so that sign-in shows no icon or
note either. The icon is not about Codex CLI, which has its own login. In the API, the account has
`inUseByOpenCode: true`, or the Codex quota has `openCodeAccountUnlisted: true`. Account IDs
are never sent.

### OpenAI API spend

A Codex row can also show what an OpenAI API organization spent this month, as a ring
against a monthly budget. Add an [admin key](https://platform.openai.com/settings/organization/admin-keys),
which only an organization owner can create, to the account it should appear on:

```dotenv
CODEX_ACCOUNT_1_LABEL=Work
CODEX_ACCOUNT_1_AUTH_PATH=~/.codex-work/auth.json
CODEX_ACCOUNT_1_API_ADMIN_KEY=sk-admin-replace-me
CODEX_ACCOUNT_1_API_MONTHLY_BUDGET_USD=50
```

`CODEX_API_ADMIN_KEY` and `CODEX_API_MONTHLY_BUDGET_USD` do the same for the default
account. A numbered entry that names the default login can set either one, and its value is
used first. Each account has its own budget, `50` when unset. The budget is only what the
ring is measured against: it does not limit spending at OpenAI.

The spend is the key's whole organization, from `GET https://api.openai.com/v1/organization/costs`,
by UTC month. It is billed apart from the ChatGPT plan, and nothing links the two, so check
that the key belongs with the account. OpenAI may take a while to report recent use. The
expanded row adds the spend of the past 365 days including today, because OpenAI does not
report costs from more than a year ago. OpenAI has no API for the remaining credit balance.
If either the spend or the quota cannot be read, the row still shows the other.

An ordinary project key cannot read costs. Admin keys can manage the organization, so give
this one read-only usage access if you can, and protect it accordingly. It is never sent to
the browser or passed to the commands the dashboard runs, such as `ccusage`.

### Claude API credit

Claude Max, Ultra and Team plans include a
[monthly API credit](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers)
in a linked Claude Console organization. The Claude row can show how much of it is left, and its
details how much is used:

```dotenv
CLAUDE_API_ADMIN_KEY=sk-ant-admin01-replace-me
CLAUDE_API_CREDIT_RESETS_AT=2027-01-01T03:07:00Z
CLAUDE_API_MONTHLY_CREDIT_USD=100
```

- `CLAUDE_API_ADMIN_KEY` is an [admin key](https://platform.claude.com/keys/admin-keys) of
  the linked organization. An individual Console account has to be converted to a team
  organization before it can create one.
- `CLAUDE_API_CREDIT_RESETS_AT` is the credit's expiry, from "Promotional credits" on the
  Console's [billing page](https://platform.claude.com/spending/billing), with its timezone.
  It moves on by itself every month, on the same UTC day and time or the last day of a
  shorter month, so set it again only when billing changes. If billing falls on the 29th to
  31st, enter an expiry from a month that has that day, or later resets move to that
  month's last day.
- `CLAUDE_API_MONTHLY_CREDIT_USD` is optional and defaults to `100`, the Max plan's credit.
  Set it on other plans: `200` for Ultra, or the pooled amount for Team.

Keep the key in `~/.config/quota-dashboard/.env`. A key exported in the shell instead is also
passed to the build that `npm start` runs before the server.

Anthropic has no API for the credit or its balance. The dashboard reads the organization's
costs since the last reset from
`GET https://api.anthropic.com/v1/organizations/analytics/cost` (beta), so what is left is
an estimate. The collapsed row shows it under the name, as `$76.60 API credit`, unless the
last read failed, one of these settings is invalid, the credit has reset since, or Anthropic has
not reported any costs since the reset yet. The costs cover all of the organization's API use,
including any beyond the credit.
Costs that Anthropic reports as Claude Code or a Claude app, such as Cowork, are left out,
since the credit does not cover them; Anthropic does not document whether Claude Code
includes the Agent SDK, which the credit does cover. Costs without a product, such as code
execution, count. Recent Claude Code use may be among them until Anthropic assigns its
product, so the total can go down again. The row shows the time that Anthropic's data is
from; some later costs may already be in it. The data is usually up to 4 hours behind and
can take 24, so it is read once an hour. After a reset it is read every 15 minutes until the
first data arrives, and after a failure every five minutes. Refreshing the row does not read
it sooner. If either the costs or the quota cannot be read, the row still shows the other.

A Console admin key cannot be made read-only and can manage the organization, so give it an
expiration and protect it. It is never sent to the browser or passed to the commands the
dashboard runs, such as `ccusage`.

### Usage by Codex account

Usage charts do not separate accounts, because `ccusage` does not report which one was used.

### OpenRouter per-key usage

Keep credentials server-side in `~/.config/quota-dashboard/.env`, owned by the
account running the dashboard. The dashboard loads this file at startup; restart
the service after editing it. Existing environment variables take precedence.

```dotenv
OPENROUTER_KEY_1_LABEL=Home Assistant
OPENROUTER_KEY_1=sk-or-v1-replace-me
OPENROUTER_KEY_2_LABEL=Other automations
OPENROUTER_KEY_2=sk-or-v1-replace-me-too
```

Use mode `0700` for the configuration directory and `0600` for the file. Run these
as the service account, and do not commit the file:

```sh
chmod 700 ~/.config/quota-dashboard
chmod 600 ~/.config/quota-dashboard/.env
```

Numbered entries need both a non-empty label and key. Numbers may have gaps.
Incomplete pairs display a configuration error without blocking valid entries.
`OPENROUTER_API_KEY` remains a separate entry labeled "Default", even alongside
numbered keys. When it is absent or empty, the existing OpenCode `openrouter`
credential remains the default fallback, read from `OPENCODE_AUTH_PATH` or
`~/.local/share/opencode/auth.json`, even with numbered keys; it can create an
additional or duplicate row. Quote labels containing ` #`, e.g. `"Home #2"`.
No credentials can be entered, edited, or
viewed in the browser.

Each active entry independently calls `GET https://openrouter.ai/api/v1/key` with its own
key. Entries named in `OPENROUTER_INACTIVE_KEYS` are not queried, and
`OPENROUTER_QUOTA_KEYS` limits which rows appear. An optional management-key request
to `GET https://openrouter.ai/api/v1/credits` retrieves one account-wide balance per
refresh, shown only on rows selected by `OPENROUTER_CREDIT_KEYS` (see below). If
the endpoint is unavailable, key usage still appears. Each key's row shows the
account balance under the key's name. If the key has a spending limit, its bar shows
the limit used, with a tick for the daily, weekly or monthly period when the limit
resets; when OpenRouter does not report the remaining amount, the spend in that period
is used, plus BYOK spend when the limit includes it. A $0 limit shows no bar. A reading fetched before the current period began asks for a refresh instead
of showing the previous period's spend. Otherwise
the bar shows this UTC month's key spend out of the spend plus the remaining balance,
with a tick for how much of the month has passed. Keys that share the account balance
are filled and projected from their combined spend this month; an entry that repeats
another entry's key counts once, and a reading from an earlier month counts nothing. A bar ahead of the tick will run
out before the month ends at the current rate, and from the fourth day of the month
the row then shows the projected run-out date in warning text. A key that reports
only lifetime usage shows that instead. The expanded row
shows total lifetime OpenRouter credit usage in USD, plus the key's spending limit,
remaining amount, and reset period when reported. Zero usage is
valid; missing usage stays "Not reported". Authentication errors, invalid responses,
timeouts, and API failures affect only that entry. Refreshes use the existing
provider cache, 120 seconds by default, and concurrent refreshes share requests.
The effective budget, which may apply at a workspace or guardrail scope, is shown
separately when reported.

API clients should read `openrouterKeys`: the provider-level `windows` now contains
the first entry's four USD usage windows, not the previous `credits` window. It is
empty if that entry fails, even when another succeeds. The dashboard uses the lifetime
total and the monthly window; the daily and weekly windows remain in the API.

Daily periods start at midnight UTC, weekly periods run Monday through Sunday UTC,
and monthly periods use UTC calendar months. These periods do not follow the chart
date selector or `USAGE_TIMEZONE`.

BYOK lifetime usage appears separately when reported and
is not added to credit usage. Limits may include BYOK, as indicated in the expanded row.
Account-wide balances are not per-key spending limits.

Usage belongs to the API key, not to an application or machine. A shared key reports
the combined usage of all its applications. Repeating a key under multiple labels
shows the same quota usage more than once. Selecting a key whose usage is also reported
by ccusage can double-count usage in charts.
API responses include only labels, non-secret entry IDs, usage, limits, and status,
never keys or OpenRouter's potentially sensitive response labels or raw errors.

### OpenRouter detailed usage

To chart model and token usage per key, add an OpenRouter management key to the
server's `.env`. Management keys can read analytics but cannot make model requests;
keep it as private as the keys above.

```dotenv
OPENROUTER_MANAGEMENT_API_KEY=sk-or-v1-replace-me
# Optional: quota rows belonging to this management key's account.
OPENROUTER_CREDIT_KEYS=1,2
# Optional: usage selector, default is every numbered key.
OPENROUTER_USAGE_KEYS=1,2
# Optional: quota row selector, default is every key including the default.
OPENROUTER_QUOTA_KEYS=1,2
# Optional: keys that are never queried, for usage or quota.
OPENROUTER_INACTIVE_KEYS=2
```

Selectors are comma-separated numbers matching `OPENROUTER_KEY_<number>`, plus
`default` for `OPENROUTER_API_KEY` or the OpenCode fallback. `none` selects nothing.
An unset or empty usage selector selects every numbered key, so the default key is
only charted when listed; an unset or empty quota selector selects every key. The two
selectors are independent. An unknown number or malformed value is a configuration
error: nothing is queried or shown for that setting, and the dashboard reports a
fixed message rather than the offending value.

**Account balance.** OpenRouter's `/credits` endpoint requires a management key and
reports that key's account balance, not a key-specific balance. Set
`OPENROUTER_CREDIT_KEYS` to the entries you have verified belong to the management
key's account (the same selector syntax applies). Unset, empty, `none`, malformed,
or unknown selections show no balance; usage still works. Never select keys from a
different account. Credits are fetched once per quota refresh and failures leave the
balance unavailable without affecting usage. Management keys have broad administrative
permissions; protect them accordingly.

**Inactive keys.** `OPENROUTER_INACTIVE_KEYS` stops all requests for a key, including
through any other entry that carries the same credential. A selected inactive key
keeps its stored history on the charts. Leave its secret and label configured: the
history is found by a hash of the secret, and the label names it. Unselect the key
with `OPENROUTER_USAGE_KEYS` to hide that history; deleting the secret orphans it.

**Labels.** Each usage source is the key's exact current label. Keys sharing a label
(case-sensitive) are combined into one source, summed per day and model, and
relabelling a key regroups its history immediately without refetching. Repeating one
credential under two different labels is an error and charts nothing, since its
usage cannot belong to both. Repeating it under one label counts it once.
An incomplete numbered pair is skipped and reported while other keys keep working.

**Collection.** Usage follows the same hot and cold schedule as ccusage, in
`USAGE_TIMEZONE`. Hot refreshes today and yesterday every `CCUSAGE_HOT_INTERVAL_MS`
(10 minutes), on a manual refresh, and on dashboard requests, which start a refresh
at most once per 10 minutes. Cold backfills older days within the
rolling window, newest first one day at a time, plus ranges requested through
`POST /api/v1/usage/cold`. A day that was only fetched before it ended, or within
15 minutes of ending, is fetched once more afterwards, because analytics rows can
arrive late. Dates are local calendar days: each query covers local midnight to the
next local midnight, including daylight-saving days and fractional offsets.
Manual local cold requests are accepted for both ccusage and analytics together: if
either queue is full, a local-targeted request returns 429. An all-host request can
still dispatch remotely and reports `localAccepted: false`; retry the local work.
Failed analytics dates remain recorded in memory and are retried even after leaving
the rolling window. When both need work, rolling and historical dates alternate;
cold failures affect usage health only for ranges containing the failed dates.
Failures are not persisted across server restarts.

**Accuracy and errors.** A day is replaced only after the whole query and write
succeed. A failed, rate-limited (OpenRouter allows 64 requests a minute), truncated,
warned or inconsistent response leaves the last good snapshot and marks usage as
partial; other keys and days are unaffected. A successful empty response replaces the
day with zero. Cache reads and reasoning tokens are stored as part of prompt and
completion tokens, never added on top, so token totals equal OpenRouter's. Treat the
result as operational analytics, not a billing ledger: OpenRouter's history and
delivery can be incomplete. Quota rows stay on `GET /api/v1/key`: they show this month's spend or the key's limit, and lifetime spend when expanded.

**Privacy and storage.** Snapshots are stored under `openrouter-usage` beside the
usage data directory, separated by `USAGE_TIMEZONE`, in `0700` directories with `0600`
files, named by a SHA-256 of the secret. That same hash is sent as the `api_key_id`
analytics filter; `/key` does not return it. Neither secrets nor hashes appear in
snapshot contents, dashboard API responses, logs or `config.json`. Usage source IDs are derived from labels, which are visible to the
dashboard, so do not put secrets in labels. Usage sources that no longer match a
current label disappear from the source list, while their history stays on disk.

### Claude subscription quota

Enable Claude in Manage providers. It defaults to disabled and does not add a usage
source. Credential lookup stops at the first selected source:

1. A non-empty `CLAUDE_OAUTH_TOKEN`.
2. `CLAUDE_AUTH_PATH`, if set.
3. `<CLAUDE_CONFIG_DIR>/.credentials.json`, if the directory override is set.
4. `~/.claude/.credentials.json`.

An invalid explicit source never falls back to another account. The supported file
format has a `claudeAiOauth` object with `accessToken` or `access_token`. Optional
`expiresAt` or `expires_at` accepts positive epoch seconds below `1e11`, epoch
milliseconds at or above that threshold, or an ISO timestamp with a timezone.
Camel-case keys take precedence when both forms are present. Optional `scopes`
accepts a string array or whitespace-separated string. Malformed metadata fails
locally; absent metadata is unknown and the upstream service validates the token.

A normal Claude Code subscription login is expected to work. The token needs
`user:profile`, a permission granted during login, not an extra header or secret.
An inference-only `claude setup-token` token may lack that permission. Anthropic
API keys and Admin usage/cost APIs do not provide subscription quota. macOS commonly
stores credentials in the `Claude Code-credentials` Keychain entry. This version
does not import Keychain entries; supply a quota-capable token or supported file.
Do not paste tokens or credential files into issues or chat.

The dashboard reads credentials again for each actual fetch and never changes the
file or refreshes OAuth tokens. Claude Code or the operator must renew credentials.
Direct-token deployments must replace expired tokens themselves. Tokens and private
cache fingerprints never go to the browser or logs. Account/source changes detected
on credential re-read clear previous measurements, including aggregate snapshots.
Settings also re-check credentials without requesting quota. Otherwise changes are
not detected immediately while a cached result or cooldown is active.

Quota comes from the undocumented `https://api.anthropic.com/api/oauth/usage`
endpoint using `anthropic-beta: oauth-2025-04-20`. Standard 5-hour, weekly, Sonnet,
and Opus weekly windows appear when reported, as do other model-scoped weekly limits
(such as Fable) reported as `weekly_scoped` entries in `limits[]`. Missing utilization
remains unavailable, not zero. Window start dates are inferred from reset time and
fixed duration. Monetary extra usage, browser cookies, and billing
are deferred until their schemas and units are verified.

Unused limit resets appear in "Usage limit resets", ordered by expiry. A separate
read-only request uses `?cedar_ember=1&skip_spend=1` and `CLAUDE_RESET_USER_AGENT`.
It runs at most once per hour per credential source, so forced refreshes do not add
requests. A refreshed OAuth token gets at most one early recheck per hour window so its
grants reappear; if the token refreshes again within that window, its grants stay blank
until the next scheduled check. A `Retry-After` after HTTP 429
also pauses the normal quota request, since the penalty covers the whole account.
Checks run after the normal quota request succeeds and has no active cooldown, and
the row waits at most 3 seconds for them. Grants are only shown for the token that
fetched them, and expired grants are dropped from cached and stale results. Failures retain known,
unexpired grants without changing quota windows or row status. Paused, exhausted,
and expired grants are hidden; multiple resets show their remaining count.
This cache is in memory and does not survive server restarts. The dashboard never
redeems resets or calls the reset mutation endpoint.

The default User-Agent versions above come from reported compatibility tests, not
authenticated tests by this project. Override them with printable ASCII text if
needed. The API and accepted client identities can change. This is not a published
API contract or a guarantee against throttling or Cloudflare challenges. The
dashboard does not rotate identities or bypass challenges.

Claude has a five-minute cache TTL. Concurrent refreshes share one request, and
forced refresh and provider-test actions cannot bypass cooldowns. Valid
`Retry-After` delay-seconds or IMF-fixdate values apply even to authentication errors.
HTTP 429 without a future deadline backs off from five minutes to a one-hour cap;
a longer server deadline is never shortened. Success resets fallback backoff.
These are application polling policies, not a published safe API polling rate.
Cooldowns are in memory and do not survive server restarts.

Network errors, timeouts, HTTP 5xx, and HTTP 429 retain clearly marked stale quota
with its original measurement time. Authentication, configuration, and schema errors
clear retained data. The provider-test response includes `verified: true` only for
a successful live request, never for stale or cached results. Quota markers and reset
countdowns use a monotonic estimate from fresh dashboard/usage server timestamps,
subject to network delay and server clock error. Measurement age stays separate.

Local usage is collected in the background for one date at a time. The parsed result is separated into Codex, OpenCode, Hermes, and Antigravity groups using its provider/source fields; those groups are independently toggleable in the Providers dialog. Antigravity usage appears when the installed `ccusage` release supports that source. The dashboard reads normalized records from `USAGE_DATA_DIR` immediately and never waits for a `ccusage` process. Each host/date directory also keeps the exact current document in `raw.json` plus timestamped raw backups when a later complete result omits a previously present tool. After a hot run it also keeps that run's metadata, without usage data, in `raw.hot.json`. The dashboard reads that file first to decide whether a host's data is fresh, because a later cold run for the same date replaces `raw.json`. Once every date of a hot run is stored, the host directory's `hot-run.json` records that run, and the dashboard takes the host's freshness from it, so a refresh is not reported complete while one of the run's dates is still being written. If you restore an older `raw.json` by hand, delete `raw.hot.json` in that directory and the host's `hot-run.json` too. Usage collection does not read provider-local databases directly. Codex/ChatGPT quota is fetched directly from `https://chatgpt.com/backend-api/wham/usage` using the Codex OAuth credentials in `~/.codex/auth.json`; an expired access token is refreshed automatically when the endpoint returns `401`. OpenCode Go uses the Console sign-in or API key that OpenCode has selected, or `OPENCODE_GO_API_KEY` when set. OpenCode v2 keeps credentials in `opencode.db`, which the dashboard opens read-only for the OpenCode Go quota (this needs Node.js 22.13 or newer); API keys in `auth.json` are used only until OpenCode v2 has imported that file. The dashboard does not renew an expired Console sign-in: open OpenCode to renew it. A separate OpenCode Go API key is used only when OpenCode has no Console account selected, or the selected account has no Go subscription. If the selected account cannot be used, for example because it belongs to another Console server, the card says so. Quota comes from `https://opencode.ai/console/api/go/status`, falling back to `https://opencode.ai/inference/go/v1/usage` for API keys, and covers rolling, weekly, and monthly windows.

### Quota history

Every live quota reading is stored, whatever asked for it: a refresh, opening the page, a
provider test, or an API client. Storing never contacts a provider, and there is no
timer, so nothing is recorded while nobody asks for quotas. Cached, stale and failed
results are not stored. The dashboard does not show the history; it is there for scripts
and agents to read.

Readings are kept in `quota-history/` next to `USAGE_DATA_DIR`, by default
`~/.local/share/quota-dashboard/quota-history`, as one `YYYY-MM.jsonl` file per UTC month
with one JSON object per line. They are never pruned. They can also be read with
`GET /api/v1/quotas/history`, which returns `{ from, to, readings, serverNow }`, oldest
first. Its optional parameters are `provider` (such as `claude`) and `from` and `to`
(inclusive UTC dates, YYYY-MM-DD, at most 370 days; by default the last 30 days):

```sh
curl 'http://127.0.0.1:4173/api/v1/quotas/history?provider=claude&from=2026-12-01&to=2026-12-31'
```

Each reading has `at` (when it was read), `provider` and `type`:

- `quota`: `windows`, each with its `name`, `usedPercent` or `usedValue`, and `resetAt`,
  plus the plan, balances, limits and unused reset grants where the provider reports them.
- `api-spend`: OpenAI API spend, with `monthUsd`, `pastYearUsd` and `budgetUsd`.
- `api-credit`: the Claude API credit, with `spentUsd`, `creditUsd`, `periodStart`,
  `resetsAt` and `dataAt`.

An absent field was not reported; it does not mean zero.

`resetCredits` lists the unused reset grants the dashboard knew of, so take it as a hint and
not as a record of their use. An empty list means that it knew of no usable grant. Grants
that are paused, or that the dashboard cannot read, are left out. Claude's come from a
separate check, which normally runs at most once an hour, with one early recheck after a
token refresh, and keeps its last answer when it fails (see
[Claude subscription quota](#claude-subscription-quota)), so they can be older than `at`. A
grant that is no longer listed may therefore have been used earlier, or not at all.

A window can reset between two readings, even more than once, so check for that before
subtracting one from the next. Compare `resetAt` where the window has one; without one,
the readings do not show whether it reset. OpenRouter's daily, weekly and monthly windows
never have one: they follow the UTC periods under
[OpenRouter per-key usage](#openrouter-per-key-usage), so work out the period from `at`.

OpenRouter keys have `accountId` and `accountLabel`, and so do Codex accounts when several
are configured. A single Codex account has neither, and is `default` once there are more.
`accountId` names the configured slot, such as `key-1`, not the credential in it. Changing
the key or login in a slot continues that slot's history, and moving a key to another slot
starts a new one. Other providers' readings have no account at all, so signing in to
another account continues the same history there too.

### Grok (X Subscription) usage pool

Enable Grok in Manage providers. It defaults to disabled. The row shows the weekly
usage pool that The X Subscription shares between Grok and Cursor: the percentage
used and the reset time. The expanded row adds how much of it each product used (for
example `Cursor 2% · Grok Build 1%`). Cursor usage counts toward this pool, so the row
also covers Cursor on X Subscription plans.

Credentials come from the Grok CLI's own login on the host running the dashboard,
looked up the same way as the CLI: `GROK_AUTH_PATH`, then `$GROK_HOME/auth.json`,
then `~/.grok/auth.json`. Sign in there with `grok login`. Only grok.com logins are
used. A stored xAI API key is never sent, because it has no subscription usage. If
the file holds more than one login, the one that expires last is used. The
dashboard reads the file again for each fetch and never writes it. The access token
lasts about 6 hours, and the CLI renews it with the stored refresh token when it runs.
When the token in the file has expired, the dashboard runs `grok models` once
(`$GROK_HOME/bin/grok`, default `~/.grok/bin/grok`, then `grok` on `PATH`) so the CLI
renews it, then reads the file again. This only happens on an expired token, at most
once every 5 minutes, and nothing happens if grok is not installed. If the token is
still expired, the row asks you to run `grok` on that host. Tokens,
the login's email address, and private cache fingerprints never go to the browser or logs.

Usage comes from the undocumented
`https://cli-chat-proxy.grok.com/v1/billing?format=credits` endpoint, which the
Grok CLI itself uses for plan usage. It is not a published API and may change.
The response also reports a prepaid balance, but its unit is not documented and has
not been verified with a non-zero balance, so the row does not show it. Logins
that are not on The X Subscription have no shared pool and show an error instead
of a zero. In responses seen so far, the endpoint leaves out a usage percentage of
zero, so at the start of a period, before any usage, the response has none. The row
then shows 0% for that period, but only when the period has valid start and end
dates and no product reports usage. Grok uses the default `QUOTA_CACHE_TTL_SECONDS`
cache and the same `Retry-After`, 429 backoff, and stale-data rules as Claude.

### Antigravity quota

Enable Antigravity in Manage providers. It defaults to disabled. Models in an agy
model group share its weekly and 5-hour limits. Collapsed, the row shows the Gemini
group's 5-hour and weekly limits, and the Claude and GPT group's weekly limit under
Other; the Claude and GPT 5-hour limit is shown only when expanded. If agy reports
any other set of groups or limits, or one of those three is missing, each column
instead shows its most-used limit across the groups, named with its group and
"max", so the cells can come from different groups. Expanded, it shows one line per group, in agy's
order, with a bar for each limit that `agy usage --json` reports. The API names each
limit after agy's group and limit with the trailing "Remaining" dropped (for example
`Gemini Models · Weekly Limit`), and gives the group separately as `group`. Within a
group the 5-hour limit comes before the weekly one. A limit agy has not started yet
reports a placeholder reset time, and an elapsed window keeps its old one; those
bars show no reset time.

The dashboard only runs the official Antigravity CLI on the host running the
dashboard: `AGY_PATH` if set, otherwise `agy` on `PATH`. It never reads agy's login
files or calls a Google or Gemini API itself. Sign in by running `agy` on that host.
A relative `AGY_PATH` or `PATH` entry is resolved against the dashboard's working
directory. Settings shows Antigravity as detected when that resolves to an
executable file, without running it, and quota fetches run that same file.
A run that takes longer than 30 seconds is stopped. A timeout, an unreachable
service, or any other failure agy does not explain keeps the last good reading on
the row as stale; a signed-out agy or output that cannot be read clears it. A
countdown that passes while a reading is cached is hidden until the next fetch.
Each run takes a few seconds, so results are cached for 300 seconds, as for Claude.
Error messages from agy are shortened and have email addresses removed before they
reach the browser.

### Cursor usage import

ccusage does not read Cursor, so Cursor usage comes from the CSV that the xAI
dashboard exports (`personal-unified-usage-<date>.csv`). Upload it in
Settings → Usage → Import Grok usage, or post it directly:

```sh
curl -X POST -H 'Content-Type: text/csv' --data-binary @personal-unified-usage.csv \
  'http://127.0.0.1:4173/api/v1/usage/import?hostId=my-laptop'
```

- **Export CSV from Grok**, before the Import usage button, opens Grok's export in a new
  tab. It uses your browser's own grok.com sign-in; the dashboard never sees it. The
  range runs from the day of the last imported Cursor row on any machine through today,
  in UTC days, and covers at most the latest 31 days: after a longer gap, export the
  older days from the xAI dashboard. Before the first import it covers the last 30 days.
  The export URL is undocumented and may change.
- Only rows with `Product` = `cursor` are imported. `grok-build` rows are skipped
  because ccusage's Grok Build collector already counts them. Other products are
  skipped too, and the response counts every skipped row by product.
- Token columns map to input (`prompt-text-tokens`), output
  (`completion-text-tokens`), cache read (`cached-prompt-text-tokens`) and cache
  write (`cache-write-text-tokens`). `included` and `credits` rows count the same way.
- The export bills these rows at $0, so the cost shown is the API-equivalent price,
  calculated by ccusage itself (`CCUSAGE_BIN`, offline pricing). The dashboard writes
  each row as one Claude Code request in a private temporary data directory and runs
  `ccusage claude daily --instances --breakdown` on it. ccusage's own model
  catalog, your `pricingOverrides`, its config file discovery, cache-rate defaults and
  long-context tiers therefore apply exactly as they do for your other tools. Models
  ccusage cannot price are flagged as unpriced, and the import result lists them.
  Prices are applied when usage is read and cached for up to ten minutes, so adding an
  override re-prices past imports. If ccusage is missing or fails, tokens still show,
  the rows are marked unpriced, and the usage status reports the error.
- `hostId` is optional, defaults to the dashboard host, and must be a known machine:
  one with ccusage data, a connected remote agent, or earlier Cursor imports.
  The export has no machine column, so the host is whatever you pick.
- Rows are keyed by `Billing Item ID` across all machines. Importing the same or an
  overlapping file again never double counts, even if a row's time moves to another
  month. A row imported again under a different machine moves to it, and the result
  reports it as moved.
- Days follow `USAGE_TIMEZONE`, like the rest of the usage data.
- Only the billing ID, event time, model, usage type and token counts are stored,
  under `cursor-usage/` next to `USAGE_DATA_DIR`, one file per UTC month. Email and
  principal columns are dropped. Uploads are limited to 10 MB and must come from the
  dashboard's own origin.

After the first import, a Cursor usage source appears in Settings → Sources, where
you can turn it off like the others.

The usage chart, legend and Top models show Cursor usage together with ccusage's
`grok` source as one tool, Grok Build. In the same way, ccusage's `gemini` source is
shown as Antigravity. Both sources are still stored and toggled separately in
Settings → Sources.

## Remote usage

Each remote agent runs a hot collection for today and yesterday at startup and every
10 minutes. Cold history is collected one date at a time, starting with the newest stale
date, once per day or when requested by the dashboard. Cold jobs use a 30-minute timeout
and default to `--offline`.

Once a new host's usage for today and yesterday is stored, the dashboard queues one cold backfill of its
last 370 days, so its older usage is loaded and dates without usage do not show as
missing. This needs no change on the agent. It waits until the host's timezone matches
the dashboard's. Hosts that checked in before this feature existed, or that already have
stored usage, are not backfilled; use Settings → Usage → Load older usage for those, or if
the first backfill is dropped after repeated failures, or because the host did not fetch
it within 7 days (see [Commands](#commands)). Also use
it if the dashboard's log says `first backfill skipped`: it could not check whether the
host had stored usage, and does not check again. A first
backfill counts as a manual cold run: it can be reverted, is listed with the others in
`GET /api/v1/usage/cold/snapshots`, and counts toward `SNAPSHOT_MAX_MANUAL_RUNS`.

Hot jobs run online with a 2-minute timeout and no retries (`CCUSAGE_HOT_ONLINE_TIMEOUT_MS`).
If the online run fails, the job reruns with `--offline` (cached pricing) using the
10-minute hot timeout and normal retries. That covers a timeout, a non-zero exit, a kill
the agent did not send and a transient spawn error. A missing or unrunnable binary, invalid
JSON or an output-size overflow fails the job without a fallback, since offline would fail
the same way. A fallback run reports `ok` with a `warning` ("Pricing fetch failed; using cached
pricing"), which the dashboard shows on the machine as a warning, not an error. A
remote host's warning is saved with its host record, so it survives a dashboard restart,
and it changes only when a hot run is stored: an online run clears it, and an explicit
offline hot run leaves it in place. The dashboard's own hot run falls back the same way,
but keeps its warning in memory: after a dashboard restart the local warning is gone until
the startup hot run falls back again. A host where the online run is always slower than
the online timeout falls back on every run and keeps the warning; raise
`CCUSAGE_HOT_ONLINE_TIMEOUT_MS` for it. On an agent, add it to `remote.env`; rerunning
setup keeps it. A manual Refresh waits up to 4 minutes for fresh hot usage, which leaves
room for the online timeout and the fallback. A machine that already showed an error when
Refresh was clicked, and still shows it 15 seconds later, is reported as not recovered even
if its retry then succeeds from cached pricing; the next refresh or page load shows the
result.

Agents talk to the dashboard over plain HTTP(S) requests. There is no broker and no
connection held open between requests, so an agent works on the LAN and away from home
behind a reverse proxy or Cloudflare Tunnel. Every request carries
`Authorization: Bearer <REMOTE_API_TOKEN>`.

### Endpoints

`POST /api/v1/remote/ingest` takes the agent's state and, optionally, one run of usage.
A hot run goes up as one request holding both its dates. A cold run goes up in chunks of
31 dates, newest first. Each date's parsed ccusage document is passed through unchanged
under `data`:

```json
{
  "schemaVersion": 3,
  "hostId": "macbook",
  "publisherId": "1bb29fb4-f8c6-4fb8-a656-18ab4e06e7ac",
  "sequence": 42,
  "sentAt": "2026-09-13T15:30:00.000Z",
  "timezone": "Asia/Singapore",
  "ccusageVersion": "ccusage 20.0.20",
  "status": "ok",
  "error": null,
  "warning": null,
  "triggerUrl": null,
  "completed": ["5d0f6c1e-0d1f-4b55-9a39-0c7f8f1f2a10"],
  "run": {
    "category": "hot",
    "runId": "run-42",
    "generatedAt": "2026-09-13T15:30:00.000Z",
    "range": { "from": "2026-09-12", "to": "2026-09-13" },
    "days": [
      { "date": "2026-09-12", "data": { "daily": [] } },
      { "date": "2026-09-13", "data": { "daily": [] } }
    ]
  }
}
```

The response is `{ "ok": true, "commands": [...] }`. The dashboard answers only after the
run's dates are stored, so a 500 tells the agent the upload failed. `status` is one of
`online`, `ok`, `error`, or `offline`; a check-in without `run` or `status` only records
that the host is alive and picks up commands. `warning` is optional and goes with a hot
run: a string sets the host's warning and `null` clears it, but only once that upload is
recorded as the host's hot run (it carries every date of its range, none was skipped for
newer usage, and it is newer than the run already recorded). A rejected, superseded or failed upload, or one the dashboard stores without
recording, changes nothing. The one exception is an upload whose run is recorded but whose
warning cannot be saved: the dashboard answers 500 but shows the new warning at once, and
saves it with that host's next write. If the dashboard restarts before then, the old saved
warning comes back until the host's next hot run. An agent from before this field never sends it, so its
hosts never get a warning; but if a host is rolled back to such an agent after it fell
back once, its last warning stays until it runs a current agent again. Leaving it out keeps the
stored warning.

`GET /api/v1/remote/commands?hostId=<host-id>&publisherId=<publisher-id>` returns
`200 { "ok": true, "commands": [...] }`, or `204` when nothing is queued. A poll from an
agent process the host has since moved on from gets `204`.

A failed ccusage query does not replace the last successful date snapshot. The agent
reports the error as its status, and the dashboard keeps including stored data while
marking the host as unhealthy. The dashboard reports a hot run as fresh only once every
date in its `range` is stored. A completed run replaces the recorded one only when it
ends on a later date, or on the same date with a newer timestamp. A run whose range
starts after the day it ran, or after the server's current date, is never recorded. A
host has no hot-run timestamp until its first complete run.

### Commands

On-demand refreshes and cold backfills are queued per host on the dashboard, in
`.remote-hosts/<host-id>.json` inside the usage data directory. The queue is written to
disk before `POST /api/v1/usage/refresh` or `/usage/cold` returns 202. Commands go out in
ingest responses and from `GET /api/v1/remote/commands`. Each command holds `requestId`,
`category`, `from`, `to`, and `mode`.

Delivery is at least once. A delivered command is held back for a lease, then offered
again until the agent reports its `requestId` in `completed`. A command that keeps failing
is dropped after five deliveries. A request for the same range as a command that has not
gone out yet is treated as a duplicate, except that a new host's first backfill (see
[Remote usage](#remote-usage)) and a manual one never cover each other. Cold commands wait while the host's timezone does
not match the dashboard's, because its usage would be refused. A refresh or backfill for all hosts skips hosts
that have not checked in for 7 days.

| Category | Waits for its host | Lease |
| --- | --- | --- |
| hot | 15 minutes | 15 minutes |
| cold | 7 days | 45 minutes |

The same file keeps each host's last check-in, status, error, and trigger URL, so a
restarted dashboard still knows every host. A host shows as offline after a graceful
shutdown, or once it has not checked in for `REMOTE_STALE_AFTER_SECONDS`.

### Instant commands

Without help, a laptop picks up a command at its next hot run, up to 10 minutes later.
Three opt-in ways deliver it sooner. None keeps a connection open:

- **A laptop that runs the dashboard in a browser.** Set `REMOTE_TRIGGER_BIND` (for
  example `127.0.0.1:4174`) on the agent, and in the dashboard turn on Settings → Usage →
  *This device runs a remote agent* on that laptop only. After the dashboard accepts a
  refresh, the page sends `POST http://127.0.0.1:4174/trigger`, and the agent fetches its
  commands at once. Chrome asks once for permission to reach local network devices. The
  toggle is stored per device and is off by default, so other devices never see that
  prompt.
- **An always-on server on the LAN.** Set `REMOTE_TRIGGER_BIND=0.0.0.0:4174` and
  `REMOTE_TRIGGER_URL=http://<server-address>:4174/trigger`. The agent advertises the URL
  when it checks in. The URL's path must end in `/trigger` (a reverse proxy may add a
  prefix), with no credentials, query or fragment. Whenever the dashboard queues a command for that host, it calls the
  URL with the bearer token. That call has a 3-second timeout and never follows redirects.
  If the call for a usage refresh cannot connect, or a proxy in front of the agent answers with a 5xx error, the host
  is reported unreachable until it next checks in, and a
  refresh in the browser stops waiting for it after 15 seconds.
- **A server the dashboard cannot reach.** Set `REMOTE_COMMAND_POLL_INTERVAL_MS`, for
  example to `15000`, and the agent polls `GET /api/v1/remote/commands` at that interval.

A trigger carries no instructions. It only makes the agent fetch its queued commands,
at most once every 5 seconds; triggers in between lead to one more fetch when that time
is up. Loopback callers need either an `Origin` allowed for the
dashboard (the origin of `QUOTA_DASHBOARD_URL`, plus `REMOTE_TRIGGER_ALLOWED_ORIGINS`) or
the bearer token, so `curl -X POST -H "Authorization: Bearer $TOKEN"
http://127.0.0.1:4174/trigger` works for testing. Every other caller needs the bearer
token, including a request a reverse proxy forwards (one with `Forwarded`,
`X-Forwarded-For`, `X-Real-IP` or `CF-Connecting-IP`). The listener answers browser preflights with `Access-Control-Allow-Origin`,
`Access-Control-Allow-Private-Network: true`, and `Vary: Origin`.

The server's `USAGE_TIMEZONE` is authoritative. A run in another IANA timezone is rejected
with 422 and shown as the host's error. Each machine also owns distinct persisted usage
files. Sending synchronized copies of the same coding-agent data will duplicate usage.

### Install an agent

The setup script supports per-user services on Debian with systemd and on macOS with
launchd. Install Node.js 22+ and ccusage first. Keep the extracted release or repository
directory in place because the service launcher refers to its absolute path.

From a source checkout:

```sh
cd src
npm install
npm run build
./dist/remote/setup.sh
```

From an extracted remote-agent release archive installed at the durable path above:

```sh
"${HOME}/.local/share/quota-dashboard/remote-agent/setup.sh"
```

The script asks for:

- the dashboard URL and the remote API token;
- any custom headers;
- the host ID and the canonical timezone;
- whether to listen for triggers.

It writes `~/.config/quota-dashboard/remote.env` with mode `0600`, then installs and starts
`quota-dashboard-remote.service` on Debian or `local.quota-dashboard.remote` on macOS.
Rerunning it offers the current answers as defaults. On a host set up for MQTT, it keeps
the host ID and timezone, so stored usage stays under the same host, and drops the MQTT
settings. On Debian, enable user lingering separately if the agent must run while the
user is logged out:

```sh
loginctl enable-linger "$USER"
```

The agent reads these environment variables:

| Variable | Meaning |
| --- | --- |
| `QUOTA_DASHBOARD_URL` | Required. The dashboard's base URL, such as `https://quota.example.com`. |
| `REMOTE_API_TOKEN` | Required. Must match the dashboard's `REMOTE_API_TOKEN`. |
| `REMOTE_HEADER_KEY_<n>`, `REMOTE_HEADER_VALUE_<n>` | Extra headers sent on every request, as numbered name/value pairs. |
| `HOST_ID` | Defaults to the sanitized hostname. |
| `CCUSAGE_TIMEZONE` | Must match the dashboard's `USAGE_TIMEZONE`. |
| `REMOTE_HOT_INTERVAL_MS` | Hot collection interval; defaults to 600000. |
| `REMOTE_COMMAND_POLL_INTERVAL_MS` | Command polling interval; defaults to 0 (off). |
| `REMOTE_REQUEST_TIMEOUT_MS` | Per-request timeout; defaults to 60000. |
| `REMOTE_TRIGGER_BIND` | Opt-in `/trigger` listener address, as a port or `host:port`. |
| `REMOTE_TRIGGER_URL` | URL the dashboard calls to wake this agent. Needs `REMOTE_TRIGGER_BIND`. |
| `REMOTE_TRIGGER_ALLOWED_ORIGINS` | Comma-separated extra origins allowed to trigger from loopback. |
| `CCUSAGE_DAYS`, `CCUSAGE_HOT_TIMEOUT_MS`, `CCUSAGE_HOT_ONLINE_TIMEOUT_MS`, `CCUSAGE_COLD_TIMEOUT_MS`, `CCUSAGE_COLD_INTERVAL_MS`, `CCUSAGE_COLD_MODE`, `CCUSAGE_BIN`, `CCUSAGE_MAX_BUFFER`, `CCUSAGE_VERSION` | ccusage settings, as before. |
| `QUOTA_LOG_DIR` | Optional daily-log directory. |

Set `QUOTA_LOG_DIR` when running setup to keep an override in `remote.env`; setup doesn't
prompt for it. Rerunning setup keeps an existing override, and setting it to an empty
string during setup removes it.

For a dashboard behind Cloudflare Access, create a service token and add it as two
headers:

```sh
REMOTE_HEADER_KEY_1='CF-Access-Client-Id'
REMOTE_HEADER_VALUE_1='<client id>.access'
REMOTE_HEADER_KEY_2='CF-Access-Client-Secret'
REMOTE_HEADER_VALUE_2='<client secret>'
```

Header names are sent exactly as written. The agent refuses to start if a pair is
missing a half, a name is invalid or repeated, or a value contains a line break. A custom
`Authorization` header replaces the bearer token, and the agent logs a warning at startup.

The agent never follows redirects. Cloudflare Access answers an expired or wrong service
token with a 302 to its login page. That 302, a 401, or a 403 is logged as an
auth/gateway error with the status and the redirect's host, and is not retried.

When the dashboard can't be reached, the agent keeps running and logs the loss once and
the recovery once. A failed hot upload is dropped, because the next run replaces it. A
failed cold chunk is retried three times with backoff (network errors and 5xx only). After
that the job fails without acknowledging its command, so the dashboard offers it again
once the lease runs out. On a graceful shutdown the agent checks in as `offline`. The
installed launchd and systemd services restart the process if it exits.

## Logging

The server and remote agent write separate daily files named
`server-info-YYYY-MM-DD.log` and `remote-info-YYYY-MM-DD.log`. The default directory is
`~/Library/Logs/quota-dashboard` on macOS and
`~/.local/state/quota-dashboard/logs` on Linux. Both accept `QUOTA_LOG_DIR` and create
the directory automatically. Server overrides can also be set in
`~/.config/quota-dashboard/.env`.

Dates and timestamps use the process host's local timezone, not `USAGE_TIMEZONE`
or `CCUSAGE_TIMEZONE`. Retention keeps today's file and the previous six calendar
dates. Cleanup runs at startup and rollover and only removes that process's matching
daily files. Future-dated files are preserved if the host clock moves backwards.
Queued entries delayed beyond the retention window go into the current file with their
original timestamp. Existing macOS stdout/stderr files and Linux journal logging are unchanged.

Daily files trace on-demand and scheduled jobs, remote agent traffic, and HTTP
request arrival and completion. HTTP completion records also go to stdout. Correlation
IDs connect requests and jobs where the existing protocol provides them. Skipped or
deduplicated jobs are logged without changing scheduling behavior. Accepted background
refreshes continue if an HTTP client disconnects.

Routine scheduled job progress and success stay out of main logs. Errors and the
first successful hot or cold run after a failure remain visible there. Recovery is
tracked separately for hot and cold jobs and resets when the process restarts.

Logs omit credentials, HTTP query strings, request bodies, and usage contents. The agent
also redacts its bearer token and every custom header value from its log lines.
File logging is asynchronous and does not stop usage collection or HTTP handling if
the disk fails. A queue of at most 1,000 pending entries drops new info entries under
overload; stderr reports failures and dropped-entry counts. File logging retries and announces
recovery, and records lost-entry gaps in the daily file. Each message is limited to
8,192 characters, with control characters replaced to prevent forged log lines.
Shutdown allows up to two seconds to flush pending entries.

## Remote transport security

The remote endpoints exist only when `REMOTE_API_TOKEN` is set. The dashboard checks the
token in constant time. All agents share one token, so any token holder can write usage
for any host ID: treat it like a password and rotate it if a machine is lost.

Use an `https://` dashboard URL whenever requests leave the LAN. The token and usage
travel unencrypted over plain `http://`. A reverse proxy such as Cloudflare Tunnel can
terminate TLS. With Cloudflare Access in front, use a service token (see above).

The dashboard sends the same token to an agent's advertised trigger URL. Advertise one
only on a network you trust.

## Future clients

The normalized, versioned API is designed for native clients and widgets:

- `GET /api/v1/dashboard`
- `GET /api/v1/usage`
- `POST /api/v1/usage/refresh`
- `POST /api/v1/usage/cold`
- `GET /api/v1/providers`
- `GET /api/v1/quotas`
- `GET /api/v1/quotas/history`
- `POST /api/v1/quotas/:id/refresh`
- `GET /api/v1/widget-summary`
- `GET /api/v1/time`
- `PUT /api/v1/providers/:id/enabled`

Remote agents use `POST /api/v1/remote/ingest` and `GET /api/v1/remote/commands`, which
need `REMOTE_API_TOKEN` (see Remote usage).

`GET /api/v1/usage` and the dashboard expose `usage.status`, `severity`, `error`,
`sources`, `sourceLabels`, `modelFamilies`, `makerLogos`, `familyByModel`, `analyticsRefreshing`, and normalized records.
`modelFamilies` maps the lowercase word that names a family to its display `name` and `maker`.
`makerLogos` has the revision of the logo at `/icons/maker-<maker>.svg` for each company with one.
`familyByModel` has that word for each model in the records that models.dev lists. Analytics failures can make usage
partial even when quota rows and usage hosts are healthy; saved data may be stale.
`GET /api/v1/providers` exposes `usageSourceLabels` for display names and `cursorLastEventTime`,
the time of the newest imported Cursor row on any machine, or `null` when there is none or
the stored rows cannot be read. `GET /api/v1/time`
returns only `{ version, apiVersion, serverNow }`, without loading usage. `POST
/api/v1/quotas/:id/refresh` force-fetches one enabled provider's quota and returns
`{ provider, quota, serverNow }`; it returns 404 for an unknown provider and 409 for a
disabled one. Cooldowns still apply: during one, it returns the last result with a future
`cooldownUntil` instead of calling the provider (usually marked `cached: true`). An
upstream failure is still HTTP 200 with `quota.status` set to `error`. `POST
/api/v1/usage/refresh` returns 202 after scheduling hot collection. `POST
/api/v1/usage/cold` accepts JSON `from` and `to` (inclusive YYYY-MM-DD, at most
370 days), `mode` (`offline` or `online`), and optional `hostId` and `requestId`.
A blank `requestId`, or one starting with `scheduled-` or `undo:`, returns 400. The first
prefix is reserved for the remote agents' scheduled backfills (`scheduled-<YYYY-MM-DD>`),
which take no snapshot of a date that held no usage; the second for the undo runs a forced
revert saves.
Its 202 response means queued, not completed; `localAccepted: false` reports a full
local queue for an all-host request, while a targeted local request returns 429. A
request for one remote host returns 202 only once the command is in that host's queue:
404 if the host has never checked in, 429 if its queue is full, and 500 if the queue could
not be written. A refresh or all-host backfill returns 500 with `failedHosts` when a
remote host's queue could not be written, or 429 with `fullHosts` when a host's queue is
full. 500 takes priority over 429, and the body lists both kinds of host. Hosts that have
not checked in for 7 days are skipped and not listed.

A backfill's response names in `runIds`, as `{ "<hostId>": "<run ID>" }`, the run each host
that took the request writes its usage as. That is the `requestId`, or the ID of an earlier
request for the same range and mode that is still queued there (on the dashboard's own
host, also one that is running) and now covers both. An error that lists hosts has it too,
for the hosts that did take the request. A host that is in both `failedHosts` and `runIds`
saved the request as part of that run, but whether the run was reverted meanwhile could not
be read.

To retry a backfill after a 500 or 429 that lists hosts, look at `runIds`. If it is empty,
nothing was queued on any host: send the same request again. If not, send one request with
its `hostId` for each host in `failedHosts` and `fullHosts`, also one that is in `runIds`
too, and for the dashboard's own host if the body has `localAccepted: false`. Keep the
`requestId`, range and mode. Use a `requestId` again only for such a retry: a remote host
that still has work under that ID, a refresh included, keeps that work as it is, whatever
the new request asks for.

A `requestId` whose run was reverted on any of the hosts asked for, the dashboard's own
included, returns 409 with `stoppedHosts`, since that host's usage would be dropped. A host
that an unfinished revert names but has not stopped the run on yet is in `stoppingHosts`
instead: there the ID can be used again if the revert is abandoned before it gets that far.
Either way the request is refused before anything is queued on any host, so retry with a new
`requestId`. If the revert comes while the request is being queued, some hosts may have taken
it: `runIds` lists them. A host on which it cannot be read whether a run was reverted is in
`failedHosts`.

Analytics queries share pacing across hot and cold work and retry 429s with bounded
backoff. Long ranges may take many minutes; failed dates remain eligible for retry.

The widget endpoint deliberately returns a compact provider snapshot, separate from the web dashboard response.

The dashboard usage response retains its existing aggregate fields and also includes normalized `usage.records`
with a `hostId` on each record. The browser uses those records to filter totals, charts, model rankings, and
daily details immediately when usage hosts are toggled.

### Reverting a backfill

Before a backfill first writes a date, the dashboard keeps a snapshot of what the date held.
A scheduled one takes none of a date that held no usage, so that date cannot be reverted.
`GET /api/v1/usage/cold/snapshots` lists the runs that have one, newest first, as `runs`:
each with its `requestId`, `createdAt`, whether it was `scheduled`, and its `hosts`. A
host's `status` is `active`, `reverted` (a revert stopped the run there and restored every date) or
`stopped` (it stopped the run, but a date is not restored, was pruned or cannot be read, or the
run had written nothing there), and each of its `dates` has a `state`: `captured`, `restoring`,
`restored` or `abandoned`. `prunedDates` can no longer be restored. `reverts` lists the
reverts and abandons that are not finished; the dashboard retries them in the background,
except those with `stuck: true`. `unreadable` names snapshot files that could not be read,
so what they hold is missing from the lists.

`POST /api/v1/usage/cold/revert` accepts JSON `requestId` and optional `hostId`,
`skipConflicts`, `force` and `abandon`. The `requestId` is the run's ID, as `runIds` in the
backfill's response or the list above gives it. The revert puts each date the run wrote back
as it was before, on one host or, without `hostId`, on every host the dashboard knows. It
also stops the run there for good: its queued command is removed, usage it still uploads is
dropped, and its `requestId` cannot be used again. That holds for hosts where the run has
written nothing yet, and for an ID the dashboard has never seen, so check it. Only the usage
that hosts collect is reverted: hot usage snapshots, OpenRouter analytics (which a backfill on
the dashboard's own host fetches too) and Cursor imports stay as they are.

- A date that something else wrote since the run is a conflict. The first revert then changes
  no date and returns 409 with `conflicts` and `restorable`, but the run is stopped. Send it
  again with `skipConflicts: true` to restore only the other dates, or with `force: true` to
  restore the conflicting ones too.
- `force` first saves what it overwrites, as a run of its own whose ID starts with `undo:`.
  The response names these in `undoRunIds`. Revert that ID to bring the overwritten usage back,
  until the undo run is pruned under the manual limits below (30 days by default).
- A 200 response lists the dates as `restored`, `skipped` (conflicts left as they are), `busy`
  (being restored by another revert; send the request again later) and `missing` (the snapshot
  is pruned or damaged). With `retrying: true`, the dashboard tries the revert again in the
  background. `stoppedHosts` names the hosts the run is stopped on.
- A run that is still queued or running on the dashboard's own host returns 409 with
  `activeHosts` and is not stopped. Revert it once it is done, or name another `hostId`.
- A `hostId` the dashboard does not know returns 404. So does an `undo:` run that it does not
  have, or that holds no saved usage for the hosts asked for. Repeating an undo that is
  finished returns 200 again.
- On a 500, the revert may be partly done. If it is in `reverts`, the dashboard retries it.
  Sending the same request again is safe.
- `abandon: true`, sent with only the `requestId`, gives up on the run's unfinished reverts on
  every host: dates not finished stay as they are, possibly half-restored, and can be written
  again. The response lists them as `abandoned`, and as `unreadable` those that could not be
  read, which the dashboard retries. Until an abandon is finished, a revert of the run returns
  409, with the hosts the run is stopped on in `stoppedHosts`.

Snapshots are pruned whenever a new run is recorded, except for `undo:` runs. Pruning works
per host within a run, and never touches a host part that is less than 7 days old, still has a
queued or running command, or belongs to a run with an unfinished revert.

- Finished manual runs, including `undo:` runs, are pruned once the run is over 30 days old
  (`SNAPSHOT_MAX_AGE_DAYS`, must be greater than `0`), then at most 50 are kept
  (`SNAPSHOT_MAX_MANUAL_RUNS`, accepts `0`).
- Finished scheduled runs share one limit and keep at most 14 (`SNAPSHOT_MAX_SCHEDULED_RUNS`,
  accepts `0`).
- Stopped or reverted hosts keep their stop marker and any unrestored dates for 30 days after
  the revert (`SNAPSHOT_TOMBSTONE_DAYS`, must be greater than `0`); captured files of restored
  dates are deleted once that host part is finished.
- Once every host part of a run is pruned, the run keeps its records and `prunedDates` for 30
  days after the last prune or revert (`SNAPSHOT_TOMBSTONE_DAYS`), then the folder is removed.
- Refill holds older than the rolling window are removed (`CCUSAGE_DAYS` for the dashboard's
  own host, and at least 370 days for remote hosts). The server logs the total size of
  `.snapshots` after each prune.
