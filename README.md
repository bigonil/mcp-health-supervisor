# MCP Health Supervisor

A Node.js pre-flight health checker for Claude Code MCP server fleets. Enumerates all configured MCP servers, probes each with real MCP protocol handshakes, renders a fleet health dashboard, and spawns `claude -p` repair subagents for any failing servers.

**Runs as both:**
- **Standalone CLI:** `node health.js` — color dashboard + blocking repairs
- **Claude Code SessionStart hook:** Pre-flight check on every session start

---

## Quick Start

### Installation

```bash
cd ~/mcp-health-supervisor
npm install
```

### Usage

#### CLI Mode: Full Health Check with Repairs

```bash
node health.js
```

Probes all MCP servers, renders a colored dashboard, and spawns repair subagents for any failures. Exits with code 1 if any servers are failing.

#### Probe-Only Mode: Dashboard Without Repairs

```bash
node health.js --probe-only
```

Shows the health dashboard but skips repair subagent dispatch (useful for monitoring).

#### Single Server Probe

```bash
node health.js --server azure-devops
```

Probe only the named server.

#### Hook Mode: SessionStart Integration (Non-blocking)

```bash
node health.js --hook
```

Emits single JSON line to stdout, spawns repair subagents in background. Used by `SessionStart` hook in `~/.claude/settings.json`.

---

## Architecture

```
Health Supervisor Flow
├── discover.js     — Enumerate MCP servers from all config sources
├── probe.js        — Spawn each server, do JSON-RPC initialize + tools/list
├── dashboard.js    — Render colored table (TTY) or JSON output (hook)
└── repair.js       — Spawn claude -p subagents with root-cause briefs
```

### Config Sources (Priority Order)

Servers are enumerated from 4 sources; later sources override earlier ones:

1. **`~/.claude/settings.json`** → `.mcpServers`
2. **`~/.claude/.mcp.json`** → `.mcpServers`
3. **`~/.claude/plugins/cache/**/.mcp.json`** (plugin cache, wrapped format only)
4. **`<cwd>/.mcp.json`** → `.mcpServers` (project-local, if present)

### Probe Behavior

Each server is probed with a real MCP protocol handshake:

1. **Stdio servers:** Spawn the process, send `initialize`, then `tools/list`, capture response time
2. **HTTP servers:** Use `fetch` with SSE `Accept` header, measure round-trip
3. **Missing binaries:** Short-circuit without spawning (detected at discover time)

**Status codes:**

| Status | Threshold | Meaning |
|--------|-----------|---------|
| `🟢 healthy` | < 10 000 ms | Server responded quickly |
| `🟡 slow` | 10 000–30 000 ms | Server responded but slow |
| `🔴 timeout` | ≥ 30 000 ms | No response within 30s |
| `🔴 crash` | Process exits early | Server process exited before responding |
| `🔴 error` | JSON-RPC error | Server returned a JSON-RPC error |
| `⚫ missing` | Command not found | Binary does not exist on disk |

### Repair Workflow

For each failing server, a repair subagent is spawned with a structured brief containing:

- **Root cause checklist:**
  1. Python subprocess with `shell=True` + list args (Windows-specific issue)
  2. IMDS probe to 169.254.169.254 (timeout outside Azure)
  3. `.sh` scripts called without shell on Windows
  4. TLS cert chain / corporate proxy issues
  5. Windows path separator issues

- **Fix instructions:**
  - If env-var only → edit `~/.claude/settings.json`
  - If code change needed → open PR (user-owned repos only)
  - Write repair report to `reports/repair-<name>.md`

**User-owned repos (PR allowed):**
- `azure-devops` → `C:\Users\luca.bigoni\azure-devops-mcp-server`
- `azure-cost-mgmt` → `C:\Users\luca.bigoni\azure-cost-management-mcp`

---

## Dashboard Examples

### TTY Mode (CLI)

```
╔══════════════════════════════════════════════════════════════════════════╗
║          MCP Fleet Health — 2026-04-14 09:15                            ║
╠════════════════════╦══════════╦══════════╦════════╦═════════════════════╣
║ Server             ║ Status   ║ Resp(ms) ║ Tools  ║ Notes               ║
╠════════════════════╬══════════╬══════════╬════════╬═════════════════════╣
║ azure-docker       ║ 🟢 OK    ║    125   ║   —    ║                     ║
║ azure-devops       ║ 🟢 OK    ║    649   ║   34   ║                     ║
║ azure             ║ ⚫ MISSING║    —     ║   —    ║ spawn npx ENOENT    ║
║ context7          ║ ⚫ MISSING║    —     ║   —    ║ spawn npx ENOENT    ║
╚════════════════════╩══════════╩══════════╩════════╩═════════════════════╝

2 server(s) need repair → spawning subagents...
```

### Hook Mode (JSON)

```json
{
  "healthy": 2,
  "slow": 0,
  "failing": 2,
  "results": [
    { "name": "azure-docker", "status": "healthy", "responseMs": 125, "toolCount": null, ... },
    { "name": "azure", "status": "missing", "responseMs": null, "toolCount": null, ... }
  ],
  "summary": "2 MCP server(s) unhealthy — repair subagents spawned"
}
```

---

## Hook Integration

The MCP Health Supervisor is installed as a `SessionStart` hook in `~/.claude/settings.json`:

```json
"hooks": {
  "SessionStart": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "node C:\\Users\\luca.bigoni\\mcp-health-supervisor\\health.js --hook"
        }
      ]
    }
  ]
}
```

**What happens:** Every time Claude Code starts a new session, the health supervisor runs in hook mode:
1. Discovers all configured servers
2. Probes each in parallel (20s timeout)
3. Emits JSON summary (non-blocking)
4. Spawns repair subagents in background for any failures
5. Does NOT block session startup

---

## Testing

### Run All Tests

```bash
npm test
# or: node --test tests/**/*.test.js
```

**Test Coverage: 19/19 tests passing ✅**

**Unit & Integration Tests:**
- **discover.test.js** (9 tests)
  - Config source merging (settings.json, .mcp.json, plugin cache, cwd)
  - Source priority & override behavior
  - Missing binary detection
  - HTTP server detection (by type, by url)

- **probe.test.js** (6 tests)
  - Healthy server (responds within timeout)
  - Slow server (responds 10–30s)
  - Timeout server (no response)
  - Crash server (exits before responding)
  - Missing server (binary not found)
  - **Regression test:** Verifies `shell: false` (Windows compatibility)

- **integration.test.js** (4 tests)
  - Full discover → probe → dashboard flow
  - TTY mode rendering (colored table with icons)
  - Hook mode (JSON output)
  - Status summary accuracy

**Test Helpers:**
- `tests/helpers/mock-server.js` — Responds to initialize + tools/list immediately
- `tests/helpers/crash-server.js` — Exits immediately (exit code 1)
- `tests/helpers/slow-server.js` — Never responds (used with short timeout)

---

## Troubleshooting

### "Probe timeout after 30 seconds"

**Causes:**
1. Server binary doesn't exist → fix by updating settings.json `mcpServers`
2. Server hangs on startup (e.g., IMDS probe) → add `NO_PROXY=169.254.169.254` to env
3. Server is slow or network is slow → normal for first-time startup

**Fix:**
- Run `node health.js --server <name>` to probe one at a time
- Check server logs: `C:\Users\luca.bigoni\<repo>\*.log`
- Add debugging to server startup

### "Error: spawn <command> ENOENT"

**Cause:** Binary not found (e.g., `npx` not in PATH)

**Fix:**
- Verify PATH includes Node.js bin directory: `echo $PATH`
- Or specify absolute path in settings.json `mcpServers[<server>].command`

### "JSON-RPC error: method not found"

**Cause:** Server doesn't support `tools/list` or `initialize` methods

**Fix:**
- Check server MCP implementation (should follow spec at https://spec.modelcontextprotocol.io)
- Verify server version is compatible

### "Windows shell error with Python servers"

**Cause:** Python subprocess called with `shell=True` + list args, which fails on Windows

**Fix (in server code):**
```python
# WRONG (fails on Windows):
subprocess.run(["az", "account", "list"], shell=True)

# CORRECT (works everywhere):
subprocess.run(["az", "account", "list"], shell=False)
```

### "Corporate proxy TLS error"

**Cause:** Zscaler or proxyvip intercepts TLS

**Fix:**
Add corporate CA bundle to server env in `~/.claude/settings.json`:
```json
"mcpServers": {
  "my-server": {
    "command": "node",
    "args": [...],
    "env": {
      "NODE_EXTRA_CA_CERTS": "C:\\Users\\luca.bigoni\\corporate-ca-bundle.pem"
    }
  }
}
```

---

## Project Layout

```
mcp-health-supervisor/
├── health.js              # CLI entry point
├── src/
│   ├── discover.js        # Enumerate servers from all config sources
│   ├── probe.js           # MCP handshake probe with timeout
│   ├── dashboard.js       # Terminal table (chalk) or JSON output
│   ├── repair.js          # Dispatch claude -p repair subagents
│   └── constants.js       # Shared status constants and helpers
├── tests/
│   ├── discover.test.js   # Config merging, dedup, HTTP detection (9 tests)
│   ├── probe.test.js      # Healthy/timeout/crash, shell=false regression (6 tests)
│   ├── integration.test.js # Full flow, TTY/hook rendering (4 tests)
│   └── helpers/
│       ├── mock-server.js
│       ├── crash-server.js
│       └── slow-server.js
├── reports/               # Repair reports (gitignored)
├── package.json
├── README.md
└── .gitignore
```

**Test Coverage: 19/19 passing ✅**

---

## Code Quality & Improvements

### Status Constants (DRY Principle)

Status icons, colors, and filter lists are centralized in `src/constants.js`:
```js
export const STATUS_ICON = { healthy, slow, timeout, crash, error, missing };
export const STATUS_COLOR = { /* color functions */ };
export const FAILING_STATUSES = ['timeout', 'crash', 'error', 'missing'];
export const SLOW_STATUSES = ['slow'];
export const HEALTHY_STATUSES = ['healthy'];
```

Imported by `dashboard.js`, `health.js`, and `repair.js` to eliminate duplication and ensure consistency.

### Clear Error Messages

When using `--server <name>` with an invalid name, the tool lists available servers:
```
Error: Server "nonexistent" not found.
Available servers: azure-docker, azure-devops-docker, azure-devops, azure, context7
```

### Documentation

Comprehensive JSDoc for public functions (`discoverServers`, `probe`, `probeAll`, `renderDashboard`, `repairAll`).

---

## Key Design Decisions

### Explicit `shell: false`

Spawns are **always** done with `shell: false`. This is a critical Windows fix: `spawn(['az', ...], { shell: true })` wraps the array as a string in cmd.exe, which fails. Documented and tested as regression.

### Parallel Probing with Timeout

All servers are probed in parallel using `Promise.allSettled` with a hard 30s timeout per probe. Timeouts are enforced with `setTimeout` + `process.kill()`, ensuring no hanging processes.

### Config Source Priority

Later config sources override earlier ones (last-writer-wins). This lets project-local `.mcp.json` override global settings, and plugin cache overrides both.

### HTTP Server Support

HTTP servers (identified by `url` field or `type: "http"`) are probed via `fetch` with SSE `Accept` header. They don't get a tool count (HTTP MCP doesn't expose that).

### Repair Brief Generation

Each repair subagent gets a structured brief with root-cause checklist, commands, and repo info. Subagent runs in foreground (CLI) or background (hook mode).

---

## Dependencies

- **`chalk@5.x`** — Terminal colors
- **Node.js 22+** — Built-in modules only (no other deps)

---

## License

MIT
