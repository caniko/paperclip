# Paperclip Adapters for Hermes Agent

A [Paperclip](https://paperclip.ing) adapter package that lets you run [Hermes Agent](https://github.com/NousResearch/hermes-agent) as a managed employee in a Paperclip company.

Hermes Agent is a full-featured AI agent by [Nous Research](https://nousresearch.com) with 30+ native tools, persistent memory, session persistence, 80+ skills, MCP support, and multi-provider model access.

This package owns both built-in Hermes adapter types:

- `hermes_local` runs the local Hermes CLI as a child process. The package root exports remain compatible with the original local adapter.
- `hermes_gateway` calls an already-running Hermes API server over HTTP/SSE. Gateway entrypoints live under the `./gateway` export namespace.

Choose `hermes_local` when Paperclip and Hermes run on the same trusted host
and Paperclip should start `hermes chat` for each heartbeat. Choose
`hermes_gateway` when Hermes is already running as an API server, often on
another host, in Docker, or behind a private-network/TLS endpoint. The adapter
type keys did not change during package consolidation.

## Key Features

This adapter provides:

- **8 inference providers** — Anthropic, OpenRouter, OpenAI, Nous, OpenAI Codex, ZAI, Kimi Coding, MiniMax
- **Skills integration** — Scans both Paperclip-managed and Hermes-native skills (`~/.hermes/skills/`), with sync/list/resolve APIs
- **Structured transcript parsing** — Raw Hermes stdout is parsed into typed `TranscriptEntry` objects so Paperclip renders proper tool cards with status icons and expand/collapse
- **Rich post-processing** — Converts Hermes ASCII banners, setext headings, and `+--+` table borders into clean GFM markdown
- **Comment-driven wakes** — Agents wake to respond to issue comments, not just task assignments
- **Auto model detection** — Reads `~/.hermes/config.yaml` to pre-populate the UI with the user's configured model
- **Session codec** — Structured validation and migration of session state across heartbeats
- **Benign stderr reclassification** — MCP init messages and structured logs are reclassified so they don't appear as errors in the UI
- **Session source tagging** — Sessions are tagged as `tool` source so they don't clutter the user's interactive history
- **Filesystem checkpoints** — Optional `--checkpoints` for rollback safety
- **Thinking effort control** — Passes `--reasoning-effort` for thinking/reasoning models

### Hermes Agent Capabilities

| Feature | Claude Code | Codex | Hermes Agent |
|---------|------------|-------|-------------|
| Persistent memory | ❌ | ❌ | ✅ Remembers across sessions |
| Native tools | ~5 | ~5 | 30+ (terminal, file, web, browser, vision, git, etc.) |
| Skills system | ❌ | ❌ | ✅ 80+ loadable skills |
| Session search | ❌ | ❌ | ✅ FTS5 search over past conversations |
| Sub-agent delegation | ❌ | ❌ | ✅ Parallel sub-tasks |
| Context compression | ❌ | ❌ | ✅ Auto-compresses long conversations |
| MCP client | ❌ | ❌ | ✅ Connect to any MCP server |
| Multi-provider | Anthropic only | OpenAI only | ✅ 8 providers out of the box |

## Installation

This package ships with Paperclip core as the built-in `hermes_local` and
`hermes_gateway` adapters. No Adapter manager installation is required for
normal Paperclip use.

### Prerequisites

- [Hermes Agent](https://github.com/NousResearch/hermes-agent) installed (`pip install hermes-agent`)
- Python 3.10+
- At least one LLM API key (Anthropic, OpenRouter, or OpenAI)

## Quick Start

### 1. Optional: override the built-in for adapter development

For local adapter development, install the package from a local path in Adapter
manager, or add an entry to `~/.paperclip/adapter-plugins.json` and restart
Paperclip. The external package can override either built-in Hermes adapter
while it is enabled:

```json
[
  {
    "packageName": "@paperclipai/hermes-paperclip-adapter",
    "localPath": "/absolute/path/to/paperclip/packages/adapters/hermes",
    "type": "hermes_local",
    "installedAt": "2026-06-23T00:00:00.000Z"
  }
]
```

Use `"type": "hermes_gateway"` with the same package when testing a gateway
override.

The package root exports `createServerAdapter()` for the local server adapter,
a declarative config schema for the generic agent form, and `./ui-parser` for
local run transcript parsing. Gateway entrypoints are exported from `./gateway`,
`./gateway/server`, `./gateway/ui`, `./gateway/cli`, and `./gateway/ui-parser`.
Paperclip core imports these same package entrypoints for built-in adapter
registration.

### 2. Create a local Hermes agent in Paperclip

In the Paperclip UI or via API, create an agent with adapter type `hermes_local`:

```json
{
  "name": "Hermes Engineer",
  "adapterType": "hermes_local",
  "adapterConfig": {
    "model": "anthropic/claude-sonnet-4",
    "maxIterations": 50,
    "timeoutSec": 1800,
    "persistSession": true,
    "enabledToolsets": ["terminal", "file", "web"]
  }
}
```

This mode shells out to the local `hermes` CLI. Paperclip injects runtime
environment variables and captures stdout/stderr from the child process.

### 3. Create a Hermes gateway agent in Paperclip

Start Hermes with its API server enabled first:

```bash
API_SERVER_ENABLED=true \
API_SERVER_KEY=<generated-secret> \
hermes gateway run --replace --accept-hooks
```

Then create an agent with adapter type `hermes_gateway`:

```json
{
  "name": "Hermes Gateway Engineer",
  "adapterType": "hermes_gateway",
  "adapterConfig": {
    "apiBaseUrl": "http://127.0.0.1:8642",
    "apiKey": "<same-value-as-API_SERVER_KEY>",
    "paperclipApiUrl": "http://127.0.0.1:3100",
    "sessionKeyStrategy": "issue",
    "timeoutSec": 600
  }
}
```

If the URL you have is the default Hermes dashboard at
`http://127.0.0.1:9119` or the default chat URL at
`http://127.0.0.1:9119/chat`, Paperclip maps it to
`http://127.0.0.1:9119/api` before calling Hermes API routes. `/chat` and the
dashboard root are browser UI routes; Paperclip tests `/api/health` and starts
runs with `/api/v1/runs` after mapping them to the API base.

This mode does not start Hermes. It creates runs with `POST /v1/runs`, streams
Hermes events with SSE, polls run status as a fallback, and stops timed-out runs
with `POST /v1/runs/{run_id}/stop`.

Controller cancellation also applies to ordinary gateway runs. After admission,
the adapter retries Stop and keeps observing until a terminal parent-run receipt
is verified; child completion, mismatched run IDs, and nonterminal Stop responses
do not acknowledge cancellation. The adapter tests run in the PR workspace lane.

#### Durable run recovery and Stop

When the host supplies an execution checkpoint callback, ordinary gateway runs
require `features.runs_recovery.version = 1`, `durable_lineage_stop`, and
`ordinary_stop_admission`. The host seals the original endpoint, headers, and
create body before admission. Observation progress (successor identities and
per-run SSE cursors) is recorded separately and cannot replace that admission.

The adapter follows `superseded` parents to their approved successors. SSE
reconnects send `Last-Event-ID` for the current run; sequenced receipts reuse the
server's existing run-log deduplication. A lineage Stop is acknowledged only
after every admitted executor settles. Controller loss uses the sealed original
admission to stop and reconcile the lineage; it does not automatically continue
model work. Missing capabilities or unavailable workers retain pending ownership.

`unrecoverable` with `intervention_reason: "tool_effect_uncertain"` produces
`hermes_gateway_tool_effect_uncertain`, not successful completion or an automatic
retry. Inspect the original tool effect before deciding whether to start new work.
Rolling back requires settling pending provider admissions first, since an older
controller or worker cannot enforce these recovery contracts.

#### Maintain an existing directory

The gateway adapter supports a configured worker whose terminal backend is
`local` or `ssh`. Select a `non_git_path` project workspace and use `in_place`
workspace realization (`environment.config.workspaceRealizationMode: "in_place"`,
or **Maintain existing directory in place** in environment settings).
Configure the served Hermes profile's `terminal.cwd`
to that directory; for SSH, also configure `ssh_host`, `ssh_port`, and `ssh_user`
to match the selected environment. The worker keeps its own SSH credentials.

In-place and remote targets automatically require binding. For another selected
local workspace, set `adapterConfig.bindWorkspace: true`. The adapter derives
`execution_context` from the core-resolved target, checks authenticated
`GET /v1/capabilities` for version 1 support, and then submits the precondition
to `/v1/runs`. A missing capability or mismatched worker fails explicitly. The
gateway does not copy a workspace or provision a sandbox.

The endpoint (including `/p/<profile>`), environment, directory, and SSH identity
scope the conversation. Changing them starts a different conversation; returning
to the same target can resume its conversation. A payload template cannot replace
the execution context, session identity, prior response, conversation history, or
hosted-room routing of a bound run. Keys and host-key material stay out of the
request and session fingerprint.

`local` describes the worker's terminal backend. Deploy the worker on the host
that owns the selected local directory. Paperclip does not discover a gateway's
host from its URL. Each company must use an appropriately authorized worker
credential/profile and operating-system identity. A path match is not filesystem
confinement or an exclusive lock; existing local/SSH concurrency is preserved.

Hermes `terminal.ssh_hermes_home` can keep synchronized worker state separate from
the remote account's personal Hermes installation. It does not change the login
`HOME`; configure separate worker home/cache/temp/build paths and permissions in
the service or SSH execution environment. Newly created files belong to the
executing Unix user. An ACL alone does not give a service account the target
user's file ownership.

Before granting access to a real home or live application data, qualify the
deployment's cancellation, restart, and descendant-process lifetime on a
disposable directory. The binding protocol itself provides initial-target
agreement, not proof of complete worker teardown.

For opt-in exclusivity across controllers, configure the environment's
`filesystemOwnership: { authority, principal, roots }` and enroll the fixed
worker with the host-local Hermes authority. Paperclip persists encrypted recovery
intent before reservation and holds the immutable grant through descendants and
cleanup. Waiting runs announce that no agent work has started. Controller-side
provisioners, worktrees, runtime services and instruction-bundle staging are
incompatible with this protected mode. See
[`doc/filesystem-workspaces.md`](../../../doc/filesystem-workspaces.md) for the
configuration, isolation, recovery and qualification contract.

After controller loss, supervised runs use their original encrypted checkpoint
to stop the original idempotent admission. Recovery does not use the agent's
current gateway configuration or start a replacement provider. A pending provider
or workspace receipt retains the run, task, environment lease and agent slot.
Verified settlement permits cancellation or interrupted-run reconciliation.
An already dispatched gateway run without a durable checkpoint remains held as
`remote_owner_unverified`; ordinary cancellation returns `409` until its remote
owner can be verified. Graceful shutdown joins registered Stop and suppresses
successor dispatch while the existing owner settles.

### Run-isolated managed MCP

Controller-delivered MCP credentials require an explicit instance-operator
`PAPERCLIP_RUNTIME_MCP_ADMISSION` policy and a matching Hermes `runtime_mcp`
endpoint/host policy. The controller policy is nonsecret JSON; it is never read
from agent configuration or a run's payload template:

```json
{
  "version": 1,
  "servers": {
    "paperclip-runtime-tools": {
      "url": "https://paperclip.example/api/mcp/runtime-tools",
      "gatewayUrl": "https://hermes.example",
      "serverHostId": "controller-host",
      "executionHostIds": ["selected-environment-id"]
    }
  }
}
```

List each exact connection ID and endpoint assembled by the controller, including
assigned gateways and project tools when present. `executionHostIds` contains
the selected Paperclip environment IDs. Different execution/server host identities
require authorization in both policies. Missing or mismatched policy blocks
dispatch before credentials are sent to the worker. No wildcard or arbitrary
agent-supplied endpoint is admitted.

`gatewayUrl` approves the exact HTTPS (or loopback HTTP) gateway recipient, not
just its reported host label. Repointing the agent at another gateway is rejected
before any network request. Managed delivery also requires `bindWorkspace` and
`waitForJobs`, a selected workspace, and the controller's durable execution
checkpoint. Lost admission acknowledgements and cancellation retain that ownership
until the provider reports terminal parent-run and managed-tool settlement.

Hermes must advertise authenticated version-1 `runs_managed_mcp` with
`mode: "run_isolated"` on the admitted server host. Each invocation uses a fresh
conversation, even after an A/B/A agent sequence. Credential files, profiles, and
shared session history are not used for delivery; run tokens are redacted from
adapter logs. Qualify the actual worker connector and teardown before rollout.

### Recovery receipt compatibility

Owned admissions require `runs_recovery.admission_binding: 1` in addition to
durable lineage Stop. The authenticated `/v1/runs/stop` endpoint binds the
reserved root to SHA-256 digests of the original idempotency key and HTTP body.
The private checkpoint retains the original request. Recovery verifies those
digests and every known lineage member from the separately persisted progress.
An older worker without this capability refuses owned dispatch before admission.

Poll and SSE observations remain scoped to their original run endpoint across
successor transitions and pending host callbacks. Identical sequenced replays are
deduplicated; changed payloads and host receipt conflicts request Stop and retain
ownership until valid lineage settlement. Complete wire-payload digests are
persisted separately from redacted display content.

### Compatibility with the old gateway package

`@paperclipai/adapter-hermes-gateway` remains as a deprecated compatibility shim
for one release. It re-exports the gateway entrypoints from
`@paperclipai/hermes-paperclip-adapter/gateway` and preserves the legacy exports
for existing plugin installs. New installs and built-in Paperclip registrations
should use `@paperclipai/hermes-paperclip-adapter`; the adapter type remains
`hermes_gateway`.

### Runtime API guidance

Hermes receives Paperclip runtime identity through environment variables:

- `PAPERCLIP_API_URL`
- `PAPERCLIP_API_KEY`
- `PAPERCLIP_RUN_ID`

Prompts should reference those variables directly. Command output may redact
secret values, so do not copy printed tokens into comments or config. Use
`Authorization: Bearer $PAPERCLIP_API_KEY` on Paperclip API requests and
`X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID` on mutating issue requests. For
multiline comments or status updates, preserve newlines with a heredoc plus
`jq --arg`.

### Hermes-originated Paperclip tasks

The package includes a Hermes skill/helper for the reverse direction: a user
starts in Hermes and asks Hermes to create or update Paperclip work. This is not
the same as Paperclip waking Hermes through `hermes_local` or `hermes_gateway`.

Configure Paperclip access in Hermes env/profile secrets, not prompt text:

```bash
PAPERCLIP_API_URL=http://127.0.0.1:3100/api
PAPERCLIP_BRIDGE_API_KEY=<task-bridge-scoped-agent-api-key>
```

Optional env values:

- `PAPERCLIP_COMPANY_ID`
- `PAPERCLIP_AGENT_ID`
- `PAPERCLIP_RUN_ID`

The bundled `paperclip-task-bridge` skill provides deterministic helper
commands:

```bash
node ./paperclip-task.mjs list-assigned
node ./paperclip-task.mjs create-task --parent-id "<approved-parent-issue-id>" --title "Investigate checkout failures" --description "Capture failing request and root cause."
node ./paperclip-task.mjs comment --issue PAP-123 --body "Found the failing request path."
node ./paperclip-task.mjs update-status --issue PAP-123 --status in_review --comment "Ready for review."
```

The helper reads credentials from environment variables and prints only JSON
summaries. It supports `create-task`, `comment`, `update-status`, and
`list-assigned`.

Create the bridge key with `scope.kind = "task_bridge"` plus a `parentIssueId`
or `projectId` boundary. Do not use a normal claimed agent API key for
internet-facing Hermes chat/webhook task-bridge operations.

### 4. Assign work

Create issues in Paperclip and assign them to your Hermes agent. On each heartbeat, Hermes will:

1. Receive the task instructions
2. Use its full tool suite to complete the work
3. Report results back to Paperclip
4. Persist session state for continuity

## Configuration Reference

### Core

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `model` | string | `anthropic/claude-sonnet-4` | Model in `provider/model` format |
| `provider` | string | *(auto-detected)* | API provider: `auto`, `openrouter`, `nous`, `openai-codex`, `zai`, `kimi-coding`, `minimax`, `minimax-cn` |
| `timeoutSec` | number | `1800` | Execution timeout in seconds |
| `graceSec` | number | `10` | Grace period before SIGKILL |

### Tools

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `toolsets` | string | *(all)* | Comma-separated toolsets to enable (e.g. `"terminal,file,web"`) |

Available toolsets: `terminal`, `file`, `web`, `browser`, `code_execution`, `vision`, `mcp`, `creative`, `productivity`

### Session & Workspace

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `cwd` | string | *(assigned task workspace)* | Absolute working directory override. Without an override, use Paperclip's resolved task workspace. |
| `persistSession` | boolean | `true` | Resume sessions across heartbeats |
| `worktreeMode` | boolean | `false` | Git worktree isolation |
| `checkpoints` | boolean | `false` | Enable filesystem checkpoints for rollback |

### Advanced

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `hermesCommand` | string | `hermes` | Custom CLI binary path |
| `verbose` | boolean | `false` | Enable verbose output |
| `quiet` | boolean | `true` | Quiet mode (clean output, no banner/spinner) |
| `extraArgs` | string[] | `[]` | Additional CLI arguments |
| `env` | object | `{}` | Extra environment variables |
| `promptTemplate` | string | *(built-in)* | Custom prompt template |
| `paperclipApiUrl` | string | `http://127.0.0.1:3100/api` | Paperclip API base URL |

### Prompt Template Variables

Use `{{variable}}` syntax in `promptTemplate`:

| Variable | Description |
|----------|-------------|
| `{{agentId}}` | Paperclip agent ID |
| `{{agentName}}` | Agent display name |
| `{{companyId}}` | Company ID |
| `{{companyName}}` | Company name |
| `{{runId}}` | Current heartbeat run ID |
| `{{taskId}}` | Assigned task/issue ID |
| `{{taskTitle}}` | Task title |
| `{{taskBody}}` | Task instructions |
| `{{projectName}}` | Project name |
| `{{paperclipApiUrl}}` | Paperclip API base URL |
| `{{commentId}}` | Comment ID (when woken by a comment) |
| `{{wakeReason}}` | Reason this run was triggered |

Conditional sections:

- `{{#taskId}}...{{/taskId}}` — included only when a task is assigned
- `{{#noTask}}...{{/noTask}}` — included only when no task (heartbeat check)
- `{{#commentId}}...{{/commentId}}` — included only when woken by a comment

## Architecture

```
Paperclip                          Hermes Agent
┌──────────────────┐               ┌──────────────────┐
│  Heartbeat       │               │                  │
│  Scheduler       │───execute()──▶│  hermes chat -q  │
│                  │               │                  │
│  Issue System    │               │  30+ Tools       │
│  Comment Wakes   │◀──results─────│  Memory System   │
│                  │               │  Session DB      │
│  Cost Tracking   │               │  Skills          │
│                  │               │  MCP Client      │
│  Skill Sync      │◀──snapshot────│  ~/.hermes/skills│
│  Org Chart       │               │                  │
└──────────────────┘               └──────────────────┘
```

The adapter spawns Hermes Agent's CLI in single-query mode (`-q`). Hermes
processes the task using its full tool suite, then exits. The adapter:

1. **Captures** stdout/stderr and parses token usage, session IDs, and cost
2. **Parses** raw output into structured `TranscriptEntry` objects (tool cards with status icons)
3. **Post-processes** Hermes ASCII formatting (banners, setext headings, table borders) into clean GFM markdown
4. **Reclassifies** benign stderr (MCP init, structured logs) so they don't show as errors
5. **Tags** sessions as `tool` source to keep them separate from interactive usage
6. **Reports** results back to Paperclip with cost, usage, and session state

Session persistence works via Hermes's `--resume` flag — each run picks
up where the last one left off, maintaining conversation context,
memories, and tool state across heartbeats. The `sessionCodec` validates
and migrates session state between runs.

### Managed instructions and resumed turns

The local adapter reads `instructionsFilePath` on every run. It sends that
bundle, its relative-reference base directory, and the standard Paperclip API
guidance through Hermes's native `HERMES_EPHEMERAL_SYSTEM_PROMPT` overlay.
Hermes applies this overlay at each model request, including after context
compression. It does not append the overlay to saved user turns. This requires
a Hermes CLI that supports the [documented environment hook](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/reference/environment-variables.md).

Fresh sessions, resumed sessions, and session resets all receive the current
bundle. Edits take effect on the next run; removing the bundle removes it from
the next overlay. The server's session compatibility and conversation generation
checks still control session reuse. A missing or failed resume remains a failed
run and requires an explicit session reset; it does not automatically restart
work. The next fresh run receives the complete current instruction overlay.

The `-q` user turn contains current runtime identity, task/wake context, handoff
content, and the rendered custom `promptTemplate`, if configured. Custom templates
run on every normal wake. `quiet` changes CLI display only. Disabling persistence
uses full fresh-session context even if old session parameters are supplied.

An explicit `HERMES_EPHEMERAL_SYSTEM_PROMPT` in `env` is preserved before the
Paperclip overlay. Hermes gives this environment hook precedence over its profile's
configured personality/system prompt. Put required additional profile guidance in
that explicit environment value or in the managed bundle. Paperclip does not write
Hermes profile files or modify the parent process environment. Existing copies in
old user turns remain in history until Hermes compresses them or the session resets.

Run the credential-free capture-process regression tests with:

```sh
pnpm --filter @paperclipai/hermes-paperclip-adapter test -- src/server/execute.instructions.test.ts
```

These tests verify actual child-process arguments and environment, not provider
billing, model behavior, or measured token savings.

### Skills Integration

The adapter scans two skill sources and merges them:

- **Paperclip-managed skills** — bundled with the adapter, togglable from the UI
- **Hermes-native skills** — from `~/.hermes/skills/`, read-only, always loaded

The `listSkills` / `syncSkills` APIs expose a unified snapshot so the
Paperclip UI can display both managed and native skills in one view.

## Development

```bash
git clone https://github.com/paperclipai/paperclip
cd paperclip/packages/adapters/hermes
pnpm install
pnpm build
```

## License

MIT — see [LICENSE](LICENSE)

## Links

- [Hermes Agent](https://github.com/NousResearch/hermes-agent) — The AI agent this adapter runs
- [Paperclip](https://github.com/paperclipai/paperclip) — The orchestration platform
- [Nous Research](https://nousresearch.com) — The team behind Hermes
- [Paperclip Docs](https://docs.paperclip.ing) — Paperclip documentation
