# MCP Health Supervisor — Design Spec
**Date:** 2026-04-12  
**Status:** Approved  

---

## Overview

A Node.js tool that enumerates every MCP server in the Claude Code configuration, probes each one with a real MCP protocol handshake, renders a terminal dashboard of fleet health, and spawns `claude -p` repair subagents for any server that fails. Runs both as a standalone CLI and as a Claude Code `PostSessionStart` hook.

**Out of scope:** `azure-finops-mcp-server` (excluded by user).

---

## Repo Layout

```
~/mcp-health-supervisor/
├── health.js              # CLI + hook entry point
├── src/
│   ├── discover.js        # Enumerate MCP servers from all config sources
│   ├── probe.js           # MCP handshake probe with timeout
│   ├── dashboard.js       # Terminal table (chalk) or JSON (hook mode)
│   └── repair.js          # Spawn claude -p repair subagents
├── tests/
│   ├── discover.test.js   # Config merging, dedup
│   └── probe.test.js      # healthy/timeout/crash + shell=True regression
├── reports/               # .gitignored — repair subagent output
├── docs/superpowers/specs/
│   └── 2026-04-12-mcp-health-supervisor-design.md
└── package.json
```

---

## Component Design

### 1. `src/discover.js` — Server Enumeration

Reads MCP server definitions from four sources, merges them, and deduplicates by server name. Later sources override earlier ones on conflict.

**Sources (in priority order):**
1. `~/.claude/settings.json` → `.mcpServers`
2. `~/.claude/.mcp.json` → `.mcpServers`
3. All `~/.claude/plugins/cache/**/.mcp.json` files (glob)
4. `<cwd>/.mcp.json` → `.mcpServers` (project-local, if present)

**Output:** Array of `ServerDef` objects:
```js
{
  name: string,          // e.g. "azure-devops"
  type: "stdio" | "http",
  command?: string,      // stdio only
  args?: string[],       // stdio only
  url?: string,          // http only
  headers?: object,      // http only
  env?: object,          // merged with process.env for spawn
  source: string         // which config file this came from
}
```

Servers whose `command` binary does not exist on disk are flagged `status: "missing"` without attempting a probe.

---

### 2. `src/probe.js` — MCP Handshake Probe

Probes a single server. All probes run in parallel via `Promise.allSettled` in the entry point.

**Stdio flow:**
1. Spawn the process using `@modelcontextprotocol/sdk` `StdioClientTransport` (handles Windows named-pipe framing, no `shell:true`)
2. Call `client.connect()` — sends `initialize`
3. Call `client.listTools()` — sends `tools/list`
4. Record response time and tool count
5. Kill the process and disconnect

**HTTP flow:**
- Use `@modelcontextprotocol/sdk` `SSEClientTransport` (MCP HTTP servers use SSE, not raw POST). Connect, send `initialize`, measure round-trip.

**Hard timeout:** 30 seconds (via `Promise.race` against a timeout promise). Process is force-killed on timeout.

**Result shape:**
```js
{
  name: string,
  status: "healthy" | "slow" | "timeout" | "crash" | "error" | "missing",
  responseMs: number | null,
  toolCount: number | null,
  stderr: string,
  exitCode: number | null,
  error: string | null      // JSON-RPC error message if status === "error"
}
```

**Status thresholds:**
| Threshold | Status |
|---|---|
| Response < 10 000 ms | `healthy` |
| Response 10 000–30 000 ms | `slow` |
| No response within 30 000 ms | `timeout` |
| Process exits before responding | `crash` |
| JSON-RPC error in response | `error` |
| Binary not found on disk | `missing` |

---

### 3. `src/dashboard.js` — Fleet Status Rendering

Auto-detects output mode via `process.stdout.isTTY`:

**TTY mode (CLI):** Color table with `chalk`:
```
╔══════════════════════════════════════════════════════════════╗
║            MCP Fleet Health  —  2026-04-12 09:14            ║
╠════════════════╦══════════╦══════════╦════════╦═════════════╣
║ Server         ║ Status   ║ Resp(ms) ║ Tools  ║ Notes       ║
╠════════════════╬══════════╬══════════╬════════╬═════════════╣
║ plugin:azure   ║ 🔴 TIMEOUT║  >30000  ║   —    ║ IMDS hang   ║
║ azure:ctx7     ║ 🟢 OK    ║    820   ║   2    ║             ║
║ ctx7:ctx7      ║ 🔴 CRASH ║   —      ║   —    ║ orphaned    ║
║ plugin:github  ║ 🟢 OK    ║    310   ║  18    ║ HTTP        ║
║ azure-devops   ║ 🟡 SLOW  ║  12400   ║  45    ║             ║
║ azure-cost     ║ 🟢 OK    ║   3200   ║  12    ║             ║
║ seq-thinking   ║ 🟢 OK    ║   1100   ║   1    ║             ║
╚════════════════╩══════════╩══════════╩════════╩═════════════╝

2 servers need repair → spawning subagents...
```

**Non-TTY / hook mode (`--hook` flag):** Emits a single JSON line to stdout:
```json
{
  "healthy": 4, "slow": 1, "failing": 2,
  "results": [...],
  "summary": "2 MCP servers unhealthy — repair subagents spawned"
}
```
Claude parses this and surfaces the summary in the conversation.

---

### 4. `src/repair.js` — Repair Subagent Dispatch

For each server with status `timeout`, `crash`, `error`, or `missing`, spawns a `claude -p` subprocess with a structured repair brief. Subagents run in background (non-blocking) when in hook mode; sequentially with live output in CLI mode.

**Brief template:**
```
You are fixing a broken MCP server on Windows.

Server: <name>
Command: <command> <args>
Failure: <status> — <details>
Source config: <source file>

Root cause checklist (investigate in this order):
1. subprocess shell=True with list args (Python servers) — breaks on Windows
2. IMDS probe to 169.254.169.254 on startup (causes timeout outside Azure)
3. .sh scripts called without shell on Windows (need .cmd equivalent)
4. TLS cert chain missing NODE_EXTRA_CA_CERTS or corporate CA
5. Windows path separators in hardcoded paths

Fix instructions:
- Implement the minimal fix
- If fix is env-var only (e.g. NO_PROXY, DOTNET_SKIP_FIRST_TIME_EXPERIENCE),
  apply it to the server's env block in ~/.claude/settings.json
- If fix requires code change in a user-owned repo, edit the code,
  write a regression test, push a branch, open a PR via `gh pr create`
- Write a repair report to reports/repair-<name>.md

User-owned repos (PR allowed):
- azure-devops-mcp-server → C:\Users\luca.bigoni\azure-devops-mcp-server
- azure-cost-mgmt → C:\Users\luca.bigoni\azure-cost-management-mcp

All other servers: fix via settings.json env vars only, no PR.
```

**Repair report** written to `reports/repair-<name>.md` (gitignored):
- Root cause identified
- Fix applied (diff or settings change)
- PR URL if opened
- Regression test path

---

### 5. `health.js` — Entry Point

```
Usage:
  node health.js           # CLI mode: color dashboard, blocking repair
  node health.js --hook    # Hook mode: JSON output, background repair
  node health.js --probe-only  # Skip repair, just show dashboard
  node health.js --server <name>  # Probe a single server
```

Flow:
1. `discover.js` → array of `ServerDef`
2. `probe.js` on all in parallel → array of `ProbeResult`
3. `dashboard.js` → render
4. If any failing and not `--probe-only` → `repair.js` → spawn subagents

---

### 6. Claude Code Hook Integration

Added to `~/.claude/settings.json`:
```json
"hooks": {
  "SessionStart": [{
    "hooks": [{
      "type": "command",
      "command": "node C:\\Users\\luca.bigoni\\mcp-health-supervisor\\health.js --hook"
    }]
  }]
}
```

Hook output (JSON) is surfaced by Claude as a session-start status message. Repair subagents run in background and do not block session startup.

---

## Tests

**`tests/discover.test.js`**
- Merges configs from all four sources correctly
- Later source overrides earlier on name collision
- Handles missing/empty config files gracefully
- Flags servers with non-existent binary as `missing`

**`tests/probe.test.js`**
- Spawns an in-process mock MCP server that responds immediately → asserts `healthy`
- Spawns a mock that never responds → asserts `timeout` after 30s (uses fake timers)
- Spawns a mock that exits immediately → asserts `crash`
- **Regression: Windows shell=True** — asserts that `StdioClientTransport` never passes `shell: true` to `spawn`, documenting the exact failure mode in `azure-finops`

Test runner: `node:test` (built-in, no extra deps). Run with `node --test`.

---

## Known Issues to Fix (Repair Subagent Targets)

| Server | Root Cause | Fix Strategy |
|---|---|---|
| `plugin:azure` | azmcp.exe probes IMDS 169.254.169.254 on startup | Add `NO_PROXY=169.254.169.254`, `DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1` to server env in settings.json |
| `plugin:context7:context7` | Orphaned plugin cache entry | Disable `context7@claude-plugins-official` in `enabledPlugins` in settings.json |

---

## Dependencies

```json
{
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.0.0",
    "chalk": "^5.0.0"
  }
}
```

No test dependencies — uses `node:test` built-in.
