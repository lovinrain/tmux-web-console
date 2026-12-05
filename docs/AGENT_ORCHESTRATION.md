# Agent orchestration with Muxdeck

Muxdeck can host one tmux session per agent, display those sessions as nested
branches and groups in saved workspaces, and expose their launch and control
operations to a CLI or an external orchestrator. Use tmux for the visible
terminal and session lifetime. Use the agent's structured protocol or explicit
reports for task completion and communication that needs acknowledgement.

The existing workspace UI already supports the hierarchy; automation does not
need a separate agent-only kind of session. A session running a shell, an
interactive coding agent, or a structured-protocol runner can be organized in
the same workspace. Muxdeck does not supply a task scheduler, dependency graph,
agent mailbox, leader-election system, or agent permission sandbox. A controller
such as Multica owns those decisions.

## Session control outages

A request refused by the mutation lock returns HTTP 503 with
`code: "session_control_busy"` and `Retry-After: 5`. Pause scheduled sends
and apply bounded exponential backoff with jitter to read probes. Once health
recovers, inspect the target identity and current pane before making a new write
decision. A timed-out input may already have reached tmux.

Collect the following read-only evidence in a private directory and share the
path and UTC incident time with the service owner.

```bash
umask 077
MUXDECK_INCIDENT_DIR="$(mktemp -d)"
muxdeckctl --timeout 4 api GET /api/health >"$MUXDECK_INCIDENT_DIR/health.json" 2>"$MUXDECK_INCIDENT_DIR/health.err"
muxdeckctl --timeout 4 api GET /api/session-control/diagnostics >"$MUXDECK_INCIDENT_DIR/tasks.json"
journalctl -u muxdeck.service --since '-15 minutes' >"$MUXDECK_INCIDENT_DIR/journal.txt"
```

The service logs the lock owner and stack after five seconds and logs requests
still waiting for response headers after ten seconds. An open event stream or
WebSocket stops counting toward the request threshold after its handshake.
Follow the owner's recovery policy. On la, decision 964 delegates outage restarts
to the external watchdog. Continue through the identity-fenced Muxdeck tools
when control recovers.

### External systemd watchdog

The optional `deploy/muxdeck-watchdog.{service,timer}` units run independently
of the web process. The la unit reads the existing private control-token file
and probes the authenticated health and inventory endpoints over loopback. Three
consecutive failed probes against the same PID and process start time trigger a
bounded capture. The watchdog checks the tmux socket, service cgroup and
`KillMode=process` using the deployment checker, then probes once more before
restarting only `muxdeck.service`. Credential and route errors page the owner
as configuration problems.

Install the watchdog and `scripts/check_deployment.py` together under
`/usr/local/libexec/muxdeck-watchdog/`. The unit reads an owner-provided HTTPS
ntfy topic URL from the root-only `/etc/muxdeck-watchdog/ntfy-url` file. Validate
both units and trial them against a disposable service and tmux socket before
enabling production. The audit log, notices, restart ledger, and per-PID
captures are private under `/var/lib/muxdeck-watchdog/`.

The `deploy/muxdeck-control-diagnostics.conf` drop-in gives Muxdeck a private
systemd runtime directory for the task socket and Python stack dumps. The
watchdog uses a pidfd to request a dump after matching the published PID, boot
ID and process start time. Its capture includes the task and worker queues when
the socket responds. The timeout also covers builds that still use the basic
`/proc` and journal capture.

Two restart attempts fit in any rolling hour. A further confirmed failure
captures evidence, sends one cap notice, and suspends the watchdog pending
owner review. Disable the production timer with
`systemctl disable --now muxdeck-watchdog.timer`. Keep the incident capture and
restart ledger when reviewing or rearming a suspended watchdog.

Production Muxdeck reserves separate capacity for browser authentication,
bearer verification and login. An overloaded or expired verification returns
HTTP 503. Native transcripts, submitted messages and saved scrollback run in
supervised subprocesses. Restarting a stuck worker keeps the live SQLite
stores in place. Refresh a timed-out write's outcome before making another
write decision.

## The hierarchy and its meaning

| Orchestrator concept | Muxdeck representation | Consequence |
| --- | --- | --- |
| Project or large epic | Saved workspace | Stable workspace ID, shared browser navigation and persistent organization. |
| Epic, phase, or agent squad | Workspace tab group | Named, colored, collapsible set of contiguous tabs; groups do not launch or stop processes. |
| Leader and delegated subtasks | Workspace `parents` mapping | Child tabs nest under a parent session; the relationship is local to that workspace. |
| One running agent | Native tmux session | Independent session and pane identity, current directory and process lifetime. |
| An execution attempt | Controller run ID plus launch `requestId` | Keep a distinct attempt ID; a reused session name is not a persistent process identity. |

For example, a project workspace may contain a `Payments` group with a
`payments-leader` session, nested `payments-api` and `payments-tests` sessions,
and a further `payments-migration-review` child under `payments-api`. Another
workspace can show the same live session with a different parent. Neither
nesting nor group membership changes Unix process parentage or permissions.

Saved workspaces preserve ended session references. Removing a tab or deleting
a workspace changes navigation; terminating a tmux session changes the live
process. Keep those operations distinct in the controller's cleanup policy.
Removing a parent promotes surviving children to the nearest surviving
ancestor. A native rename made through Muxdeck migrates its saved references;
renaming directly through tmux does not migrate name-keyed Muxdeck metadata.

Each workspace supports up to 256 tabs and 16 groups. A group must have
contiguous, disjoint membership. Parent links must refer to tabs in the same
workspace and must be acyclic. Discover current limits and enums from
`GET /api/capabilities` instead of embedding these limits in an adapter.

## Which communication channel to use

Reading a pane and sending keys is useful for interactive supervision. It is
insufficient as the only protocol for a reliable autonomous controller.

| Channel | Suitable use | What success means |
| --- | --- | --- |
| Pane capture | Human-readable progress, prompt inspection, debugging | A bounded snapshot of what tmux retained; it may contain partial, redrawn or repeated text. |
| Literal pane input and named keys | Initial prompts and deliberate steering of an interactive agent | tmux accepted input for the fenced pane. It does not acknowledge an agent turn. |
| Terminal WebSocket | Browser-style interaction and live terminal rendering | Bytes were delivered to a PTY attachment; terminal size and rendering rules still apply. |
| `muxdeckctl exec` | A provider's JSONL, JSON-RPC, ACP, or other stdio protocol | The controller receives the provider's actual stdout and stderr and its process exit status. |
| Callback messages | Durable completion reports and requests for human review | Muxdeck persisted a self-reported message, deduplicated by request ID when supplied. |

Terminal output has no general message boundary, task ID, acceptance receipt or
completion receipt. Alternate-screen applications redraw or erase output.
Scrollback is bounded; a snapshot is not an append-only event log. Prompts can
accept pasted text without executing it, and an Enter key can have different
meanings in a shell, agent editor or approval dialog. A terminal's idle
appearance is not proof that the task completed successfully.

Muxdeck's `agentState` is a conservative observation of terminal-visible
signals. Use it to prioritize attention, not to release a dependency or declare
a run successful. Session, workspace and callback SSE streams send current
snapshots and can coalesce changes; they are not a replayable per-token or
per-transition execution log. Reconnect by reading the latest snapshot.

An orchestrator that needs acknowledged agent-to-agent messages should retain
its own durable queue with message IDs, recipient/run identity, acceptance and
completion receipts, retry policy, and cancellation state. Deliver messages
through a provider's structured protocol or a cooperating agent tool. Keep
artifacts and authoritative results outside terminal text. Muxdeck's callback
inbox is useful for human review but is not that bidirectional mailbox.

## Installing and authenticating the CLI

Installing the Python package also installs `muxdeckctl`:

```bash
.venv/bin/python -m pip install -e .
source .venv/bin/activate
muxdeckctl --help
```

The CLI talks to the running service. It does not select a second tmux server or
edit the workspace JSON files directly. Its default base URL is the local
Muxdeck installation; set `MUXDECK_URL` or use `--url` when it differs. Read a
dedicated control credential from `MUXDECK_CONTROL_TOKEN_FILE` or `--token-file`:

```bash
umask 077
export MUXDECK_URL=http://127.0.0.1:7683/mux
export MUXDECK_CONTROL_TOKEN_FILE="$HOME/.config/muxdeck/control-token"
muxdeckctl capabilities
muxdeckctl sessions list
muxdeckctl workspaces list
```

Control tokens are configured on the service with
`MUXDECK_CONTROL_TOKEN_FILE`. They permit automation's session, terminal,
workspace and callback operations, not general filesystem or account access.
Here terminal operations mean the guarded capture/input APIs; WebSocket
attachments keep the usual browser/server authentication.
They are still powerful shell-control credentials: a holder can launch a
program with the service user's Unix privileges. They do not restrict one
agent to one workspace. Give subordinate agents the narrow callback credential
when all they need is posting reports, and keep the control token with the
trusted controller.

`MUXDECK_CALLBACK_TOKEN_FILE` is a separate credential. It cannot launch agents
or write to panes. Neither token bypasses Host or Origin checks. Invalid
supplied bearer credentials fail even when another authentication method would
otherwise succeed. Keep credential files outside the checkout, mode `0600`,
and their directory mode `0700`; never put the token value in CLI arguments,
transcripts or source files. See the [deployment runbook](../AGENT_DEPLOYMENT_GUIDE.md)
for provisioning. Use loopback HTTP or HTTPS for remote API access. Do not expose
an unauthenticated console to provide automation access.

Except for transparent `exec`, commands emit JSON to stdout and diagnostics to
stderr. They return a nonzero status for HTTP errors and do not automatically
retry mutations. `muxdeckctl api METHOD /api/... --json @request.json` exposes
the documented JSON API for operations without a dedicated CLI command.

## Scratchpad posting

Use the trusted control credential to read and manage the Common/global,
saved-workspace, or live-session notebook. `scratchpad` is an alias for `notes`:

```bash
muxdeckctl notes post --scope global --text 'xxxx'
muxdeckctl notes post --scope workspace --text 'xxxx'
muxdeckctl notes post --scope session --text 'xxxx'
muxdeckctl notes post --scope workspace --workspace WORKSPACE_ID --file report.md
muxdeckctl notes post --scope session --session worker-a --stdin < report.md
muxdeckctl notes get --scope global
```

For session/workspace scope, omitted targets use `TMUX_PANE` and the configured
loopback server's inventory. The current workspace is the most recently active
saved workspace containing that session, preferring one where it is the active
tab. Outside tmux, with ambiguous linked sessions, or with a remote server,
provide `--session`, `--workspace`, or an explicit server `--pane`. Workspace
scope requires a saved workspace. Explicit workspace targets are IDs.

Every command accepts the same scope/target flags. Use an explicit workspace or
session when working across multiple targets. Page IDs are stable; page names
may repeat. Text sources are `--text`, UTF-8 `--file` (`-` means stdin), or
`--stdin`.

| Command | Behavior and extra arguments |
| --- | --- |
| `notes get` | Full notebook and revision; `--page-id ID` reads only one page. |
| `notes pages` | Page metadata with `--offset 0 --limit 50`; `nextOffset` continues pagination. Optional `--revision REV` detects a changed listing. |
| `notes post` (alias `append`) | Append text to the first page, or `--page-id ID`; optional `--revision REV`. |
| `notes update` (alias `set`) | `--page-id ID` plus a text source replaces only that page's text. |
| `notes add-page` | `--name NAME`, optional text source, `--page-id NEW_ID`, and `--after-page-id ID`. |
| `notes rename-page` | `--page-id ID --name NAME`. |
| `notes clear` | `--page-id ID` clears one page, or `--all-pages` clears every page's text while keeping IDs/names/order. |
| `notes delete-page` | `--page-id ID`; deleting the last page is rejected. |
| `notes reorder` | `--page-ids FIRST SECOND ...` must include every existing ID exactly once. |
| `notes replace` | `--json @notebook.json` overrides the entire notebook with `{ "pages": [{ "id", "name", "content" }] }`. Literal JSON or `-` for stdin also works. |

All mutations except append require `--revision REV` from the last read or
successful write. `--revision @snapshot.json` reads the `revision` field from a
saved response. Keep each response in a new file to avoid truncating an input
snapshot through shell redirection:

```bash
muxdeckctl notes get --scope workspace --workspace WORKSPACE_ID > before.json
muxdeckctl notes update --scope workspace --workspace WORKSPACE_ID --page-id main \
  --file revised.md --revision @before.json > after.json
muxdeckctl notes add-page --scope workspace --workspace WORKSPACE_ID --name Results \
  --file results.md --revision @after.json > with-results.json
```

A `409` requires a fresh read and a decision about the newer text; the CLI never
silently fetches a newer revision to force a stale edit through. No writes retry
automatically. After uncertain delivery, read before deciding whether to write
again. Clearing notebook text leaves captures/images to their separate actions.
Callback-only credentials do not allow notes. Reload browser pages after the
upgrade to use revision-aware saves; the editor retains conflicting drafts and
offers **Reload latest** with confirmation before discarding unsaved changes.

The routes are `/api/common-note`, `/api/workspaces/{workspaceId}/note`, and
`/api/sessions/{session}/note`, plus their `/pages` and `/pages/{pageId}` resources.
See [the full API contract](API.md#notes-and-notebooks).

## Session tickets, PRs, and documents

Run `muxdeckctl work-links context` inside a running agent's tmux pane to discover
its native Jira/GitHub/Google Docs links, configuration, access instructions, and
API operations. Agents supply document titles, retained notes, and observed status
through the authenticated API. Each provider and status refresh can be enabled
programmatically. Muxdeck does not fetch providers or schedule those reads.
See [Work links](WORK_LINKS.md) for enterprise access guidance and examples.

## Launching interactive agents

Session creation supports three explicit modes:

| Mode | Behavior |
| --- | --- |
| `default` | Existing tmux default-shell/default-command behavior, preserving browser and old API callers. |
| `shell` | Explicit shell session that bypasses tmux's configured default command. |
| `command` | Launch the supplied argument vector as a command, without interpreting it as a shell script. |

Use an absolute working directory and an explicit argument vector. Shell
expansion, pipelines and redirection require deliberately launching a shell
such as `/bin/sh -c`; ordinary argument values stay literal. An environment
overlay is applied per launch. Keep secrets out of environment values submitted
in a JSON request when they can instead be read by the provider from its
existing private credential files. The service and tmux environment remain the
execution context; this is not an isolated container.

Create a project workspace and leader first; retain the returned `workspace.id`
as `WORKSPACE_ID` in the following commands:

```bash
muxdeckctl workspaces create 'Payments project'
muxdeckctl sessions launch \
  --mode command --name payments-leader \
  --cwd /srv/projects/payments --workspace WORKSPACE_ID \
  --request-id payments-leader-attempt-1 \
  -- codex
muxdeckctl workspaces group create WORKSPACE_ID Payments payments-leader \
  --id payments --color cyan
```

Launch a delegated child in the leader's group and save its receipt privately:

```bash
muxdeckctl sessions launch \
  --mode command --name payments-api \
  --cwd /srv/projects/payments \
  --workspace WORKSPACE_ID --parent payments-leader --group payments \
  --request-id payments-api-attempt-1 \
  -- codex > payments-api.launch.json
```

Use `--group GROUP_ID` to place the new tab in an existing workspace group.
Create the workspace, parent and group first, or create the grouping after the
first session. Nested children inherit their parent's group; an explicit group
must match the parent's group. `--remain` retains the pane after the command
exits so its output and real exit status can be inspected. `--no-remain` lets tmux remove
the finished pane, which can also remove a single-pane session. Retain the
launch receipt and the controller's attempt ID rather than relying on the
session name.

The REST launch operation is `POST /api/sessions`:

```json
{
  "name": "payments-api",
  "directory": "/srv/projects/payments",
  "launchMode": "command",
  "command": ["codex"],
  "environment": {"PROJECT_TASK_ID": "PAY-42"},
  "remainOnExit": true,
  "requestId": "payments-api-attempt-1"
}
```

Launch and workspace placement are separate commits. Creating a tmux process
cannot be atomically committed with persistent workspace state. A placement
conflict must not trigger another launch: retain the created-session receipt,
fetch the current workspace and add/nest that existing session. The CLI reports
a placement failure with exit status `1` and a JSON object containing
`partialSuccess: true`, `created: <receipt>` and `placement: "failed"`, so it can
be recovered. Invalid parent/group configuration is checked before launching,
but concurrent workspace edits can still cause a conflict after creation.

Existing sessions can also be added, nested and promoted without relaunch:

```bash
muxdeckctl workspaces add WORKSPACE_ID payments-tests
muxdeckctl workspaces parent WORKSPACE_ID payments-tests payments-leader
muxdeckctl workspaces group add WORKSPACE_ID payments payments-tests
muxdeckctl workspaces parent WORKSPACE_ID payments-tests --detach
muxdeckctl workspaces move WORKSPACE_ID payments-tests up
muxdeckctl workspaces move WORKSPACE_ID payments-tests down
muxdeckctl workspaces order WORKSPACE_ID payments-leader payments-tests payments-review
muxdeckctl workspaces sort WORKSPACE_ID payments-leader --prefix R,L,P --separators
```

`workspaces order` supplies every direct child of the parent in the desired
order. `workspaces sort` stably groups children by saved title prefixes, such as
`R · Work`, `L · Watch`, and `P · Done`. Each child carries its descendants.
Use `-` as the parent to order top-level branches. Both commands fetch
`sessionRevision` and `updatedAt` and send one version-fenced write. Prefix
sorting supports `--delimiter` and can add missing block boundaries with
`--separators`. The response reports `changed`, and sorting includes the
computed child `order`.

### Safe retries and launch uncertainty

Use a stable `requestId` for one launch attempt (1-128 ASCII letters, digits,
underscores or hyphens). The CLI generates an ID when omitted and includes it
in its receipt/error; pass an explicit ID when it must survive controller
restart. Completed identical retries return the saved receipt; reusing an ID
with different launch inputs returns
`409`. Request fingerprints and receipts are stored in a private
`launch-requests.sqlite3` database. The store does not save command argument
vectors or environment overlays as plaintext request bodies.

Request IDs are retained indefinitely, including failed and uncertain attempts;
there is no automatic expiry or pruning. The store permits 100,000 retained
IDs and refuses new IDs with `503` after that lifetime cap. Budget this for
long-lived controllers and preserve the database when retiring an installation.
Do not delete it as capacity cleanup while retries of earlier attempts remain
possible; that would remove their duplicate-launch fences.

The service reserves the ID before creating the tmux session. If it crashes
between reservation, tmux creation and receipt persistence, the request remains
uncertain and a retry returns `409` rather than launching a possible duplicate.
Inspect the inventory and controller evidence before starting a new attempt.
Preserve this database across deployment and rollback; deleting it loses the
duplicate-launch fence. Without a request ID, creation has the original
non-idempotent behavior.

This prevents blind relaunch on a lost response; it does not promise exactly-once
agent execution. A receipt can refer to a session that has ended since it was
created. External side effects and successful task completion belong to the
provider/controller protocol. Do not generate a new request ID merely because
a timeout occurred.

## Observing, steering and stopping a session

```bash
muxdeckctl sessions get payments-api
muxdeckctl sessions capture payments-api
muxdeckctl sessions input payments-api 'Please inspect the failing test first.'
muxdeckctl sessions input payments-api --stdin --allow-multiline --submit < task-prompt.txt
muxdeckctl sessions keys payments-api Enter
muxdeckctl sessions wait payments-api --timeout 300
```

Input is literal and appends an Enter key only when `--submit` is present.
Multiline text is refused by default; `--allow-multiline` explicitly permits
line breaks. Those embedded newlines still reach the receiving program: a shell
or an application without bracketed-paste handling can execute or submit each
line even without `--submit`. tmux brackets a paste only when the receiver
requests that mode;
Muxdeck cannot turn an arbitrary terminal into a reliable message boundary.
Named keys are a separate operation. Choose the operation for the agent's input UI;
multiline prompts need its verified paste/submit behavior. Use the structured
stdio route for unattended protocol messages. Do not mix two controllers
or simultaneous human typing without an explicit ownership policy.

The CLI fetches the current pane identity before pane-scoped commands. For a
specific execution attempt, pass the saved launch identity explicitly using
`--identity @payments-api.launch.json`; discovering by name alone can select a
later replacement that happens to reuse the name. The identity includes native
session ID, session
creation time, tmux server start time/PID, pane ID and pane PID. REST capture
and input require these fields. A `409` asks the controller to reconcile the
changed identity; substituting new values and resending uncertain input can
send the same prompt twice. Pane PID fences pane respawn as well as session and
server replacement.

```bash
muxdeckctl sessions capture payments-api --identity @payments-api.launch.json
muxdeckctl sessions input payments-api --identity @payments-api.launch.json \
  --stdin --allow-multiline --submit < task-prompt.txt
```

`wait` reports the tmux command's actual exit status when a retained pane is
dead (capped at 255 for the CLI exit code). A timeout returns `124` and does not
cancel the program. An interactive agent may keep running after completing a
turn, so its process exit is different from task
completion. For deliberate cancellation use:

```bash
muxdeckctl sessions cancel payments-api --policy interrupt
```

Interrupt delivery can be ignored, intercepted or handled as an application
action; it is not proof that a process stopped. A controller may deliberately
select termination when its operator policy authorizes ending the entire
identified session. Do not implement cancellation by killing the tmux server.

## Transparent stdio programs in tmux

A provider launched with `muxdeckctl exec` runs through a local bridge in its
tmux session. Its real stdin, stdout and stderr travel over a private Unix
socket to the invoking controller. Output is also mirrored into the pane for
Muxdeck observation. The command does not replace provider stdout with a JSON
launch receipt:

```bash
muxdeckctl exec \
  --cwd /srv/projects/payments \
  --workspace WORKSPACE_ID --parent payments-leader \
  -- /absolute/path/to/provider PROVIDER_ARGUMENTS
```

This mode preserves structured stdio exchange, EOF and process exit status
without trying to reconstruct a protocol from rendered terminal output. The
visible pane is a best-effort readable UTF-8 mirror, with terminal control bytes
replaced and display output dropped if the mirror blocks. The controller's
stdout/stderr stay byte-exact; the pane is not the source of protocol bytes.
Ordinary browser typing or `/input` text in this monitor pane is not forwarded
to the provider's stdin. Steer it through the owning controller's protocol
(for example, Multica's supported supplemental messages), preserving the
provider's framing and request IDs. Bounded flow
control keeps a provider that stops reading stdin from blocking cancellation,
and output backpressure is applied to the controller protocol.
The bridge forwards cancellation to the owned provider process group and stops
it if the controlling connection disappears. Unlike an ordinary detached interactive
launch, `exec` therefore remains owned by the invoking process. Browser
disconnect does not cancel it; controller disconnect does.

On Linux the runner adopts and tracks provider descendants so cancellation can
also clean up children that create their own sessions/process groups. This is
bounded process cleanup, not a cgroup containment boundary. A controller killed
with SIGKILL closes the socket and lets the runner perform cleanup; a runner
killed with uncatchable SIGKILL cannot guarantee cleanup of every detached
descendant. Providers that deliberately escape ownership need an external
container/cgroup policy if that guarantee is required.
After the main provider exits, the runner drains buffered output and cleans up
remaining descendants instead of waiting indefinitely for inherited pipe
descriptors. Later output from detached descendants is outside the completed run.

```mermaid
flowchart LR
  O[External controller] -->|Authenticated launch and placement| A[Muxdeck API]
  A --> T[tmux session / bridge runner]
  O <-->|Private Unix socket: original provider stdio| T
  T <-->|Binary pipes| P[Provider process]
  T -->|Readable output mirror| B[Muxdeck browser terminal]
```

The bridge requires the CLI and Muxdeck service to run on the same host and
with the same effective Unix UID, because the runner must access the private
socket. Peer-user checks protect the private socket. The caller's full
environment, current directory and original argument vector are transferred
through that socket, rather than included in the HTTP launch request or tmux
command line. Workspace placement succeeds before the bridge launches the
provider. Remote HTTP launch and terminal control remain possible, but `exec` is
not a remote stdio tunnel. Providers see pipes rather than a TTY; use ordinary
`sessions launch --mode command` for interactive TUI agents. This implementation
does not make a provider protocol interchangeable with another provider's
protocol.
The runner replaces inherited `TMUX` and `TMUX_PANE` with its new session's
values. The caller's interpreter, installed runner and private socket paths
must be visible in the service's local filesystem namespace; a container or
chroot with inaccessible caller paths is not a supported transparent bridge.

The bridge requires Unix `waitid`/`WNOWAIT` support to retain safe process
identity during cleanup. On Linux, subreaper setup must succeed before a
provider is launched; environments that block that facility fail closed rather
than silently weakening ownership. Lightweight version/help probes do not need
the bridge or API and still delegate directly.

## A Multica custom runtime wrapper

Inspection of Multica's current source shows that its daemon owns provider
stdio and lifecycle. Claude uses streaming JSON input/output and keeps stdin
open for control responses and supported task supplements. Codex uses its
app-server protocol. Other backends include ACP and provider-specific streams.
Replacing these with pane capture and `send-keys` would lose their framing,
errors, result messages and cancellation behavior.

Multica already supports workspace custom runtime profiles: `runtime_type`
selects the compatible backend, `command_name` selects an executable, and
`fixed_args` prefixes its argument vector. A provider-specific executable
wrapper can route that backend's unchanged argument vector through
`muxdeckctl exec`.

For example, install an executable named `muxdeck-claude` on the daemon host.
Replace the absolute CLI/provider paths and workspace ID with the installation's
values:

```sh
#!/bin/sh
if [ "$#" -eq 1 ]; then
  case "$1" in
    --version|-V|--help|-h)
      exec /absolute/path/to/claude "$@"
      ;;
  esac
fi
exec /absolute/path/to/muxdeck/.venv/bin/muxdeckctl \
  --url http://127.0.0.1:7683/mux \
  --token-file /absolute/private/path/control-token \
  exec --workspace MUXDECK_WORKSPACE_ID \
  -- /absolute/path/to/claude "$@"
```

The wrapper forwards each original argument without reparsing it, inherits the
daemon's working directory and environment (apart from the new tmux identity
variables), and does not print anything of its
own to provider stdout. Do not use a bare `muxdeckctl sessions launch` wrapper:
Multica would receive a launch receipt instead of provider protocol output and
the wrapper would exit before the run completed.

Version/help probes are deliberately passed straight through so discovery does
not leave a tmux session for each probe. `muxdeckctl exec` itself also delegates
a sole `--version`, `-V`, `--help` or `-h` argument directly without API access.
Check the chosen backend's additional
model/auth probes and add exact pass-through cases as needed. Do not broadly
bypass every unfamiliar argument: execution commands also contain flags. Keep
the real provider path distinct from the wrapper to avoid recursive launch.

Create a Multica profile using its own authenticated CLI:

```bash
multica runtime profile create \
  --runtime-type claude \
  --command-name muxdeck-claude \
  --display-name 'Claude in Muxdeck'
multica runtime profile set-path PROFILE_ID \
  --path /absolute/path/to/muxdeck-claude
```

Select that custom runtime for the agent; a command wrapper does not change its
protocol family. In the inspected Multica checkout, create/update have no
`--fixed-arg` flag. Configure `fixed_args` through its UI/API when needed, or
keep the fixed Muxdeck arguments inside the provider-specific wrapper. The
Multica API collection is
`/api/workspaces/{multicaWorkspaceId}/runtime-profiles`; an example create body
is:

```json
{
  "display_name": "Claude in Muxdeck",
  "runtime_type": "claude",
  "command_name": "muxdeck-claude",
  "fixed_args": [],
  "enabled": true
}
```

Muxdeck workspace IDs and Multica workspace IDs belong to different services.
Map them explicitly. A wrapper can choose the appropriate Muxdeck workspace
from controller configuration; task/epic nesting requires a mapping to the
controller's parent session and group as well. Do not guess that mapping from
provider output. Static wrapper placement demonstrates the transport; an
adapter can use the same CLI/API with its own run/task metadata.

Deployment evidence should retain the original private snapshot from
`scripts/check_deployment.py`. Its pane comparison is strict by default; after
reviewing independent user activity, `verify --allow-added-panes` permits added
session/pane identity pairs and `--allow-command-changes` permits foreground
command changes.
Both still reject missing, moved or respawned original panes and changed dead
flags; tmux-server, service and authentication checks remain strict. The report's
`checks.paneComparison` records counts and pane/command differences for valid
identity rows, including rejected comparisons. Review that evidence instead of
replacing the baseline to hide changes. Documentation/tooling updates need neither a frontend build
nor a service restart.

The bridge is tested with synthetic protocol programs and isolated tmux
sessions. The actual Multica daemon, authenticated provider runs, provider
discovery variants and account-specific permissions require an integration
smoke test on the intended host before treating this profile as production
validated. No Multica source change is required for the wrapper shape shown
here; a supported native integration could improve automatic task mapping.

## Concurrent placement and reports

Use granular workspace session/group endpoints for adds and removals.
`POST /api/workspaces/{workspaceId}/sessions/move` moves one sibling branch
up or down without replacing the whole list; `muxdeckctl workspaces move`
supplies both version checks and does not retry mutations. See
[Workspace sessions](API.md#workspace-sessions) for boundaries and request fields. For
whole-workspace `PATCH`, include both `sessionRevision` and
`expectedUpdatedAt` from the most recent snapshot. `sessionRevision` fences
native renames and transfers across all workspaces;
`expectedUpdatedAt` fences concurrent edits of the specific workspace. On
`409`, fetch, reconcile the intended edit and retry. Updating only the version
on an old replacement array can erase another controller's work.

Copy/move transfers commit workspace membership and placement together. To
move a complete nested branch, include the descendants; a single-session
transfer moves only that tab. `destinationParent` explicitly nests the branch
under an existing destination tab, or `null` promotes it to the top level.
Validation precedes source removal. This atomic workspace transfer does not
move the processes to another tmux server or filesystem checkout.

An agent can post a report using a private JSON file and either a callback-only
credential with the callback helper or the controller credential:

```json
{
  "message": "PAY-42 attempt 1: implementation ready; focused tests passed.",
  "sessionName": "payments-api",
  "agentType": "codex",
  "cwd": "/srv/projects/payments",
  "requestId": "pay-42-attempt-1-report"
}
```

```bash
muxdeckctl api POST /api/callback-messages --json @report.json
muxdeckctl api GET '/api/callback-messages?status=all&after=0&limit=100'
```

For durable agent reports use `/api/callback-messages` or the
[callback helper](AGENT_CALLBACKS.md). Include a stable request ID for one
report and retain the controller run ID in its message. Identical retries are
deduplicated across service restart; a different body with the same ID is a
conflict. Reading does not review a message, and review preserves its history.
Reported session/agent metadata is self-reported: a callback is not proof that
the current pane ran the reported task, nor proof that tests passed. The
controller should verify artifacts and test results before accepting completion.

For the full route and identity contracts, see the [HTTP API reference](API.md).
For preserving live sessions, launch-request state and private credentials
during upgrades, follow the [deployment runbook](../AGENT_DEPLOYMENT_GUIDE.md).

## Multica source inspected

The integration analysis used Multica commit
`e31da86c90794b5c488279a3ead13ac2f31ac269`. The relevant contracts are its
[runtime-profile representation](https://github.com/multica-ai/multica/blob/e31da86c90794b5c488279a3ead13ac2f31ac269/server/internal/daemon/client.go#L1105),
[profile CLI and deliberate omission of `--fixed-arg`](https://github.com/multica-ai/multica/blob/e31da86c90794b5c488279a3ead13ac2f31ac269/server/cmd/multica/cmd_runtime_profile.go#L81),
[profile API creation](https://github.com/multica-ai/multica/blob/e31da86c90794b5c488279a3ead13ac2f31ac269/server/internal/handler/runtime_profile.go#L120),
and its [Claude](https://github.com/multica-ai/multica/blob/e31da86c90794b5c488279a3ead13ac2f31ac269/server/pkg/agent/claude.go)
and [Codex](https://github.com/multica-ai/multica/blob/e31da86c90794b5c488279a3ead13ac2f31ac269/server/pkg/agent/codex.go)
provider backends. Recheck these contracts when upgrading either project.
