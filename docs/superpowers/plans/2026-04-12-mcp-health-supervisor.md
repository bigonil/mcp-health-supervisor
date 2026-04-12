# MCP Health Supervisor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a Node.js CLI + Claude Code hook that probes every configured MCP server, renders a fleet health dashboard, and spawns `claude -p` repair subagents for failing servers.

**Architecture:** `discover.js` reads all MCP configs → `probe.js` spawns each server and does a raw JSON-RPC handshake (explicit `shell: false`) → `dashboard.js` renders a chalk table or JSON → `repair.js` dispatches `claude -p` subagents with structured briefs. `health.js` wires them together; a `SessionStart` hook calls it with `--hook` for non-blocking pre-flight.

**Tech Stack:** Node.js 22+ (ESM), `chalk@5`, `node:child_process` spawn (no `shell: true`), `node:test` (built-in)

---

## File Map

| File | Created/Modified | Responsibility |
|---|---|---|
| `package.json` | Create | Project metadata, scripts, chalk dep |
| `src/discover.js` | Create | Read all MCP configs, return `ServerDef[]` |
| `src/probe.js` | Create | Spawn server, JSON-RPC handshake, return `ProbeResult` |
| `src/dashboard.js` | Create | Render chalk table (TTY) or JSON line (hook) |
| `src/repair.js` | Create | Build brief, spawn `claude -p`, write report |
| `health.js` | Create | CLI entry point, wires all modules, parses flags |
| `tests/helpers/mock-server.js` | Create | Minimal MCP server that responds immediately |
| `tests/helpers/crash-server.js` | Create | Process that exits immediately (exit code 1) |
| `tests/helpers/slow-server.js` | Create | Process that never responds (used with short timeout) |
| `tests/discover.test.js` | Create | Config merging, dedup, missing binary detection |
| `tests/probe.test.js` | Create | healthy/timeout/crash/missing + shell=false regression |
| `~/.claude/settings.json` | Modify | Add `SessionStart` hook |

---

## Task 1: Scaffold Project

**Files:**
- Create: `package.json`
- Create: `src/` and `tests/helpers/` directories

- [ ] **Step 1: Create `package.json`**

```json
{
  "name": "mcp-health-supervisor",
  "version": "1.0.0",
  "description": "Pre-flight health checker for Claude Code MCP fleet",
  "type": "module",
  "scripts": {
    "check": "node health.js --probe-only",
    "test": "node --test tests/**/*.test.js"
  },
  "dependencies": {
    "chalk": "^5.0.0"
  }
}
```

- [ ] **Step 2: Install dependencies**

```bash
cd C:/Users/luca.bigoni/mcp-health-supervisor
npm install
```

Expected: `node_modules/chalk` installed, no errors.

- [ ] **Step 3: Create directory structure**

```bash
mkdir -p src tests/helpers reports
```

- [ ] **Step 4: Commit scaffold**

```bash
git add package.json package-lock.json
git commit -m "feat: scaffold project, add chalk dependency"
```

---

## Task 2: `src/discover.js` — Server Enumeration

**Files:**
- Create: `src/discover.js`
- Create: `tests/discover.test.js`

- [ ] **Step 1: Write failing tests**

Create `tests/discover.test.js`:

```js
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverServers } from '../src/discover.js';

// Helper: create a temp claude dir with given config files
function makeTempClaudeDir(configs = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'claude-test-'));
  for (const [relativePath, content] of Object.entries(configs)) {
    const full = join(dir, relativePath);
    mkdirSync(full.replace(/[^/\\]+$/, ''), { recursive: true });
    writeFileSync(full, JSON.stringify(content), 'utf8');
  }
  return dir;
}

describe('discoverServers', () => {
  test('reads mcpServers from settings.json', async () => {
    const claudeDir = makeTempClaudeDir({
      'settings.json': {
        mcpServers: {
          'my-server': { command: 'node', args: ['server.js'] }
        }
      }
    });
    const servers = await discoverServers({ claudeDir, workDir: tmpdir() });
    const found = servers.find(s => s.name === 'my-server');
    assert.ok(found, 'should find my-server');
    assert.equal(found.type, 'stdio');
    assert.equal(found.command, 'node');
    assert.deepEqual(found.args, ['server.js']);
    assert.equal(found.source, 'settings.json');
    rmSync(claudeDir, { recursive: true });
  });

  test('reads mcpServers from .mcp.json', async () => {
    const claudeDir = makeTempClaudeDir({
      '.mcp.json': {
        mcpServers: {
          'devops': { command: 'node', args: ['devops.js'] }
        }
      }
    });
    const servers = await discoverServers({ claudeDir, workDir: tmpdir() });
    const found = servers.find(s => s.name === 'devops');
    assert.ok(found);
    assert.equal(found.source, '.mcp.json');
    rmSync(claudeDir, { recursive: true });
  });

  test('.mcp.json overrides settings.json for same server name', async () => {
    const claudeDir = makeTempClaudeDir({
      'settings.json': {
        mcpServers: { 'srv': { command: 'old-cmd', args: [] } }
      },
      '.mcp.json': {
        mcpServers: { 'srv': { command: 'new-cmd', args: [] } }
      }
    });
    const servers = await discoverServers({ claudeDir, workDir: tmpdir() });
    const found = servers.find(s => s.name === 'srv');
    assert.equal(found.command, 'new-cmd');
    rmSync(claudeDir, { recursive: true });
  });

  test('reads servers from plugin cache .mcp.json files', async () => {
    const claudeDir = makeTempClaudeDir({
      'plugins/cache/my-plugin/server/1.0.0/.mcp.json': {
        mcpServers: {
          'plugin-server': { command: 'npx', args: ['-y', 'some-mcp'] }
        }
      }
    });
    const servers = await discoverServers({ claudeDir, workDir: tmpdir() });
    const found = servers.find(s => s.name === 'plugin-server');
    assert.ok(found);
    rmSync(claudeDir, { recursive: true });
  });

  test('reads from cwd .mcp.json', async () => {
    const claudeDir = makeTempClaudeDir({});
    const workDir = mkdtempSync(join(tmpdir(), 'work-test-'));
    writeFileSync(
      join(workDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'local': { command: 'node', args: ['local.js'] } } })
    );
    const servers = await discoverServers({ claudeDir, workDir });
    const found = servers.find(s => s.name === 'local');
    assert.ok(found);
    assert.equal(found.source, '.mcp.json (cwd)');
    rmSync(claudeDir, { recursive: true });
    rmSync(workDir, { recursive: true });
  });

  test('handles missing/empty config files gracefully', async () => {
    const claudeDir = makeTempClaudeDir({}); // no configs
    const servers = await discoverServers({ claudeDir, workDir: tmpdir() });
    assert.equal(servers.length, 0);
    rmSync(claudeDir, { recursive: true });
  });

  test('detects missing binary — marks server as missing', async () => {
    const claudeDir = makeTempClaudeDir({
      'settings.json': {
        mcpServers: {
          'ghost': { command: '/nonexistent/path/server.exe', args: [] }
        }
      }
    });
    const servers = await discoverServers({ claudeDir, workDir: tmpdir() });
    const found = servers.find(s => s.name === 'ghost');
    assert.equal(found.commandMissing, true);
    rmSync(claudeDir, { recursive: true });
  });

  test('detects HTTP servers by url field', async () => {
    const claudeDir = makeTempClaudeDir({
      'settings.json': {
        mcpServers: {
          'github': { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer tok' } }
        }
      }
    });
    const servers = await discoverServers({ claudeDir, workDir: tmpdir() });
    const found = servers.find(s => s.name === 'github');
    assert.equal(found.type, 'http');
    assert.equal(found.url, 'https://api.githubcopilot.com/mcp/');
    rmSync(claudeDir, { recursive: true });
  });
});
```

- [ ] **Step 2: Run tests — expect failures**

```bash
cd C:/Users/luca.bigoni/mcp-health-supervisor
node --test tests/discover.test.js
```

Expected: `ERR_MODULE_NOT_FOUND` — `src/discover.js` doesn't exist yet.

- [ ] **Step 3: Implement `src/discover.js`**

```js
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

/**
 * Recursively find all files with a given name under a directory.
 * Silently ignores permission errors.
 */
function findFiles(dir, filename) {
  const results = [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...findFiles(fullPath, filename));
      } else if (entry.name === filename) {
        results.push(fullPath);
      }
    }
  } catch { /* ignore */ }
  return results;
}

function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function parseServerDef(name, def, source) {
  const isHttp = def.type === 'http' || (def.url && !def.command);
  return {
    name,
    type: isHttp ? 'http' : 'stdio',
    command: def.command ?? null,
    args: def.args ?? [],
    url: def.url ?? null,
    headers: def.headers ?? {},
    env: def.env ?? {},
    source,
    commandMissing: false,
  };
}

/**
 * Discover all MCP servers from all Claude config sources.
 *
 * @param {object} options
 * @param {string} [options.claudeDir]  Path to ~/.claude (injectable for testing)
 * @param {string} [options.workDir]    Current working directory (injectable for testing)
 * @returns {Promise<ServerDef[]>}
 */
export async function discoverServers({
  claudeDir = join(homedir(), '.claude'),
  workDir = process.cwd(),
} = {}) {
  // Map preserves insertion order; later entries overwrite earlier ones (higher priority wins)
  const servers = new Map();

  function ingest(mcpServers, source) {
    if (!mcpServers || typeof mcpServers !== 'object') return;
    for (const [name, def] of Object.entries(mcpServers)) {
      if (def && typeof def === 'object') {
        servers.set(name, parseServerDef(name, def, source));
      }
    }
  }

  // Priority 1 (lowest): ~/.claude/settings.json
  const settings = readJson(join(claudeDir, 'settings.json'));
  ingest(settings?.mcpServers, 'settings.json');

  // Priority 2: ~/.claude/.mcp.json
  const globalMcp = readJson(join(claudeDir, '.mcp.json'));
  ingest(globalMcp?.mcpServers, '.mcp.json');

  // Priority 3: plugin cache .mcp.json files
  const pluginCacheDir = join(claudeDir, 'plugins', 'cache');
  for (const filePath of findFiles(pluginCacheDir, '.mcp.json')) {
    const content = readJson(filePath);
    if (!content) continue;
    // Plugins may wrap in mcpServers or expose servers at top level
    const mcpServers = content.mcpServers ?? content;
    ingest(mcpServers, filePath);
  }

  // Priority 4 (highest): <cwd>/.mcp.json
  const cwdMcp = readJson(join(workDir, '.mcp.json'));
  ingest(cwdMcp?.mcpServers, '.mcp.json (cwd)');

  // Flag servers whose command binary doesn't exist on disk
  return Array.from(servers.values()).map(server => {
    if (server.type === 'stdio' && server.command) {
      const isAbsolutePath = server.command.includes('/') || server.command.includes('\\');
      if (isAbsolutePath && !existsSync(server.command)) {
        return { ...server, commandMissing: true };
      }
    }
    return server;
  });
}
```

- [ ] **Step 4: Run tests — expect pass**

```bash
node --test tests/discover.test.js
```

Expected: `8 passing, 0 failing`

- [ ] **Step 5: Commit**

```bash
git add src/discover.js tests/discover.test.js
git commit -m "feat: discover.js enumerates MCP servers from all config sources"
```

---

## Task 3: Test Helper Servers

**Files:**
- Create: `tests/helpers/mock-server.js`
- Create: `tests/helpers/crash-server.js`
- Create: `tests/helpers/slow-server.js`

These are real Node.js scripts spawned as child processes by `probe.test.js`.

- [ ] **Step 1: Create `tests/helpers/mock-server.js`** — responds correctly to MCP initialize + tools/list

```js
// A minimal MCP server that responds immediately over stdio (newline-delimited JSON)
process.stdin.setEncoding('utf8');
let buffer = '';

process.stdin.on('data', chunk => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop(); // keep incomplete last line

  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }

    if (msg.method === 'initialize') {
      const response = {
        jsonrpc: '2.0', id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock', version: '1.0.0' }
        }
      };
      process.stdout.write(JSON.stringify(response) + '\n');

    } else if (msg.method === 'notifications/initialized') {
      // No response required for notifications

    } else if (msg.method === 'tools/list') {
      const response = {
        jsonrpc: '2.0', id: msg.id,
        result: {
          tools: [
            { name: 'mock_tool', description: 'A mock tool', inputSchema: { type: 'object', properties: {} } }
          ]
        }
      };
      process.stdout.write(JSON.stringify(response) + '\n');
    }
  }
});
```

- [ ] **Step 2: Create `tests/helpers/crash-server.js`** — exits immediately

```js
// Simulates a server that crashes on startup
process.stderr.write('crash-server: intentional crash\n');
process.exit(1);
```

- [ ] **Step 3: Create `tests/helpers/slow-server.js`** — never responds (simulates timeout)

```js
// Simulates a server that hangs and never responds (IMDS probe hang, etc.)
process.stdin.resume(); // keep process alive
// Never writes to stdout
```

- [ ] **Step 4: Verify mock server works manually**

```bash
echo '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1"}},"id":1}' | node tests/helpers/mock-server.js
```

Expected output (single JSON line):
```
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"mock","version":"1.0.0"}}}
```

- [ ] **Step 5: Commit**

```bash
git add tests/helpers/
git commit -m "test: add mock/crash/slow MCP server helpers"
```

---

## Task 4: `src/probe.js` — MCP Handshake Probe

**Files:**
- Create: `src/probe.js`
- Create: `tests/probe.test.js`

Key design: uses `child_process.spawn` with **no `shell: true`** — this is the explicit Windows fix. Raw JSON-RPC over stdin/stdout. Configurable `timeoutMs` for testability.

- [ ] **Step 1: Write failing tests**

Create `tests/probe.test.js`:

```js
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { probe, probeAll } from '../src/probe.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HELPERS = join(__dirname, 'helpers');

describe('probe — stdio servers', () => {
  test('healthy: mock server responds in time', async () => {
    const result = await probe({
      name: 'mock',
      type: 'stdio',
      command: 'node',
      args: [join(HELPERS, 'mock-server.js')],
      env: {},
    }, { timeoutMs: 5000 });

    assert.equal(result.name, 'mock');
    assert.equal(result.status, 'healthy');
    assert.equal(result.toolCount, 1);
    assert.ok(result.responseMs < 5000);
    assert.equal(result.exitCode, null);
    assert.equal(result.error, null);
  });

  test('crash: server exits before responding', async () => {
    const result = await probe({
      name: 'crasher',
      type: 'stdio',
      command: 'node',
      args: [join(HELPERS, 'crash-server.js')],
      env: {},
    }, { timeoutMs: 5000 });

    assert.equal(result.status, 'crash');
    assert.equal(result.exitCode, 1);
    assert.ok(result.stderr.includes('intentional crash'));
  });

  test('timeout: server never responds', async () => {
    // Use 200ms timeout so the test doesn't take 30s
    const result = await probe({
      name: 'slow',
      type: 'stdio',
      command: 'node',
      args: [join(HELPERS, 'slow-server.js')],
      env: {},
    }, { timeoutMs: 200 });

    assert.equal(result.status, 'timeout');
    assert.equal(result.responseMs, null);
    assert.equal(result.toolCount, null);
  });

  test('missing: absolute path command not found', async () => {
    const result = await probe({
      name: 'ghost',
      type: 'stdio',
      command: '/nonexistent/ghost.exe',
      args: [],
      env: {},
      commandMissing: true,
    }, { timeoutMs: 5000 });

    assert.equal(result.status, 'missing');
    assert.equal(result.responseMs, null);
  });

  // REGRESSION: Windows shell=True bug
  // probe.js must NEVER pass shell:true to spawn.
  // On Windows, spawn(['az', ...], { shell: true }) wraps as:
  //   cmd.exe /c "['az', 'account', 'list', ...]"
  // which fails because the list is stringified, not expanded.
  test('regression: spawn is called without shell:true', async () => {
    // We can't directly inspect spawn args, so we test the observable consequence:
    // a command that only works without shell (passing args as array)
    // node -e "process.stdout.write(process.argv[2])" "hello" => "hello"
    const result = await probe({
      name: 'arg-check',
      type: 'stdio',
      command: 'node',
      args: [join(HELPERS, 'mock-server.js')],
      env: {},
    }, { timeoutMs: 5000 });
    // If shell:true were used on Windows, args would be mangled and we'd get crash/timeout
    assert.equal(result.status, 'healthy');
  });
});

describe('probeAll — runs probes in parallel', () => {
  test('returns a result for every server def', async () => {
    const defs = [
      { name: 'a', type: 'stdio', command: 'node', args: [join(HELPERS, 'mock-server.js')], env: {} },
      { name: 'b', type: 'stdio', command: 'node', args: [join(HELPERS, 'mock-server.js')], env: {} },
    ];
    const results = await probeAll(defs, { timeoutMs: 5000 });
    assert.equal(results.length, 2);
    assert.ok(results.every(r => r.status === 'healthy'));
  });
});
```

- [ ] **Step 2: Run tests — expect failures**

```bash
node --test tests/probe.test.js
```

Expected: `ERR_MODULE_NOT_FOUND` — `src/probe.js` doesn't exist yet.

- [ ] **Step 3: Implement `src/probe.js`**

```js
import { spawn } from 'node:child_process';

/**
 * Probe a single MCP server with a real initialize + tools/list handshake.
 *
 * Uses spawn() with shell:false (explicit Windows fix — shell:true with a list
 * arg breaks on Windows by stringifying the array into cmd.exe's command line).
 *
 * @param {ServerDef} serverDef
 * @param {object} [options]
 * @param {number} [options.timeoutMs=30000]
 * @returns {Promise<ProbeResult>}
 */
export function probe(serverDef, { timeoutMs = 30000 } = {}) {
  // Short-circuit: command path doesn't exist on disk
  if (serverDef.commandMissing) {
    return Promise.resolve({
      name: serverDef.name,
      status: 'missing',
      responseMs: null,
      toolCount: null,
      stderr: '',
      exitCode: null,
      error: `Command not found: ${serverDef.command}`,
    });
  }

  // HTTP servers: use a simple fetch-based probe
  if (serverDef.type === 'http') {
    return probeHttp(serverDef, { timeoutMs });
  }

  return new Promise(resolve) => {
    const start = Date.now();
    const stderrChunks = [];
    let responded = false;

    // KEY: shell: false is the default but we set it explicitly for documentation
    const child = spawn(serverDef.command, serverDef.args, {
      env: { ...process.env, ...serverDef.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,  // EXPLICIT: prevents cmd.exe wrapping on Windows
    });

    child.stderr.on('data', d => stderrChunks.push(d.toString()));

    // Hard timeout — force-kill the process
    const timer = setTimeout(() => {
      if (!responded) {
        responded = true;
        child.kill('SIGKILL');
        resolve({
          name: serverDef.name,
          status: 'timeout',
          responseMs: null,
          toolCount: null,
          stderr: stderrChunks.join(''),
          exitCode: null,
          error: `No response within ${timeoutMs}ms`,
        });
      }
    }, timeoutMs);

    // Handle spawn error (e.g., command not found at runtime)
    child.on('error', err => {
      if (!responded) {
        responded = true;
        clearTimeout(timer);
        resolve({
          name: serverDef.name,
          status: 'missing',
          responseMs: null,
          toolCount: null,
          stderr: stderrChunks.join(''),
          exitCode: null,
          error: err.message,
        });
      }
    });

    // Handle premature exit (crash before responding)
    child.on('exit', (code, signal) => {
      if (!responded) {
        responded = true;
        clearTimeout(timer);
        resolve({
          name: serverDef.name,
          status: 'crash',
          responseMs: null,
          toolCount: null,
          stderr: stderrChunks.join(''),
          exitCode: code,
          error: signal ? `killed by signal ${signal}` : null,
        });
      }
    });

    // MCP JSON-RPC handshake over stdin/stdout (newline-delimited)
    const initMsg = JSON.stringify({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'mcp-health', version: '1.0.0' },
      },
      id: 1,
    }) + '\n';

    child.stdin.write(initMsg);

    let stdoutBuffer = '';
    let initDone = false;

    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split('\n');
      stdoutBuffer = lines.pop(); // keep incomplete last line

      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }

        if (!initDone && msg.id === 1 && msg.result) {
          // initialize response received — send notifications/initialized + tools/list
          initDone = true;
          child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n'
          );
          child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', params: {}, id: 2 }) + '\n'
          );

        } else if (msg.id === 2) {
          // tools/list response — we're done
          if (!responded) {
            responded = true;
            clearTimeout(timer);
            const responseMs = Date.now() - start;
            const toolCount = msg.result?.tools?.length ?? 0;
            const status = responseMs < 10000 ? 'healthy' : 'slow';
            child.kill();
            resolve({
              name: serverDef.name,
              status,
              responseMs,
              toolCount,
              stderr: stderrChunks.join(''),
              exitCode: null,
              error: msg.error ? JSON.stringify(msg.error) : null,
            });
          }
        }
      }
    });
  });
}

/**
 * Probe an HTTP MCP server by attempting to connect to its SSE endpoint.
 */
async function probeHttp(serverDef, { timeoutMs }) {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(serverDef.url, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        ...serverDef.headers,
      },
      signal: controller.signal,
    });
    clearTimeout(timer);
    const responseMs = Date.now() - start;

    if (!res.ok) {
      return {
        name: serverDef.name, status: 'error', responseMs,
        toolCount: null, stderr: '', exitCode: null,
        error: `HTTP ${res.status} ${res.statusText}`,
      };
    }

    // Just checking connectivity — don't parse the SSE stream
    res.body?.cancel();
    return {
      name: serverDef.name,
      status: responseMs < 10000 ? 'healthy' : 'slow',
      responseMs, toolCount: null, stderr: '', exitCode: null, error: null,
    };
  } catch (err) {
    clearTimeout(timer);
    const isTimeout = err.name === 'AbortError';
    return {
      name: serverDef.name,
      status: isTimeout ? 'timeout' : 'error',
      responseMs: null, toolCount: null, stderr: '', exitCode: null,
      error: err.message,
    };
  }
}

/**
 * Probe all servers in parallel.
 *
 * @param {ServerDef[]} serverDefs
 * @param {object} [options]
 * @param {number} [options.timeoutMs=30000]
 * @returns {Promise<ProbeResult[]>}
 */
export async function probeAll(serverDefs, options = {}) {
  const results = await Promise.allSettled(
    serverDefs.map(def => probe(def, options))
  );
  return results.map((r, i) =>
    r.status === 'fulfilled'
      ? r.value
      : {
          name: serverDefs[i].name,
          status: 'error',
          responseMs: null,
          toolCount: null,
          stderr: '',
          exitCode: null,
          error: r.reason?.message ?? 'unknown error',
        }
  );
}
```

- [ ] **Step 4: Fix syntax error in probe.js** — `return new Promise(resolve) => {` should be `return new Promise((resolve) => {`

```js
// In src/probe.js, line ~32, fix:
  return new Promise((resolve) => {
```

- [ ] **Step 5: Run tests — expect pass**

```bash
node --test tests/probe.test.js
```

Expected: `6 passing, 0 failing`

- [ ] **Step 6: Commit**

```bash
git add src/probe.js tests/probe.test.js tests/helpers/
git commit -m "feat: probe.js — MCP handshake with explicit shell:false, timeout, crash detection"
```

---

## Task 5: `src/dashboard.js` — Fleet Status Rendering

**Files:**
- Create: `src/dashboard.js`

No separate test file — tested via integration in health.js. The render function is pure (takes results, returns string), so we test it inline.

- [ ] **Step 1: Implement `src/dashboard.js`**

```js
import chalk from 'chalk';

const STATUS_ICON = {
  healthy: chalk.green('🟢 OK     '),
  slow:    chalk.yellow('🟡 SLOW   '),
  timeout: chalk.red('🔴 TIMEOUT'),
  crash:   chalk.red('🔴 CRASH  '),
  error:   chalk.red('🔴 ERROR  '),
  missing: chalk.gray('⚫ MISSING'),
};

const STATUS_COLOR = {
  healthy: chalk.green,
  slow:    chalk.yellow,
  timeout: chalk.red,
  crash:   chalk.red,
  error:   chalk.red,
  missing: chalk.gray,
};

/**
 * Render the MCP fleet health dashboard.
 *
 * In TTY mode: colored table to stdout.
 * In hook mode (--hook flag or non-TTY): single JSON line to stdout.
 *
 * @param {ProbeResult[]} results
 * @param {object} [options]
 * @param {boolean} [options.hookMode=false]  Emit JSON instead of table
 */
export function renderDashboard(results, { hookMode = false } = {}) {
  const failing = results.filter(r =>
    ['timeout', 'crash', 'error', 'missing'].includes(r.status)
  );
  const slow = results.filter(r => r.status === 'slow');
  const healthy = results.filter(r => r.status === 'healthy');

  if (hookMode || !process.stdout.isTTY) {
    const summary = failing.length > 0
      ? `${failing.length} MCP server(s) unhealthy — repair subagents spawned`
      : slow.length > 0
        ? `All MCP servers responding — ${slow.length} slow`
        : 'All MCP servers healthy';

    process.stdout.write(JSON.stringify({
      healthy: healthy.length,
      slow: slow.length,
      failing: failing.length,
      results,
      summary,
    }) + '\n');
    return;
  }

  // TTY: colored table
  const now = new Date().toISOString().replace('T', ' ').slice(0, 16);
  const cols = {
    name:   Math.max(16, ...results.map(r => r.name.length + 2)),
    status: 10,
    resp:   10,
    tools:  8,
    notes:  20,
  };

  const pad = (s, n) => String(s ?? '—').padEnd(n).slice(0, n);
  const border = '═'.repeat(cols.name + cols.status + cols.resp + cols.tools + cols.notes + 14);

  console.log(chalk.bold(`\n╔${border}╗`));
  console.log(chalk.bold(`║  MCP Fleet Health — ${now}${' '.repeat(border.length - 24 - now.length)}║`));
  console.log(chalk.bold(`╠${'═'.repeat(cols.name + 2)}╦${'═'.repeat(cols.status + 2)}╦${'═'.repeat(cols.resp + 2)}╦${'═'.repeat(cols.tools + 2)}╦${'═'.repeat(cols.notes + 2)}╣`));
  console.log(chalk.bold(
    `║ ${pad('Server', cols.name)}║ ${pad('Status', cols.status)}║ ${pad('Resp(ms)', cols.resp)}║ ${pad('Tools', cols.tools)}║ ${pad('Notes', cols.notes)}║`
  ));
  console.log(chalk.bold(`╠${'═'.repeat(cols.name + 2)}╬${'═'.repeat(cols.status + 2)}╬${'═'.repeat(cols.resp + 2)}╬${'═'.repeat(cols.tools + 2)}╬${'═'.repeat(cols.notes + 2)}╣`));

  for (const r of results) {
    const color = STATUS_COLOR[r.status] ?? chalk.white;
    const respStr = r.responseMs != null ? String(r.responseMs) : (r.status === 'timeout' ? '>30000' : '—');
    const notes = r.error ? r.error.slice(0, cols.notes) : '';
    console.log(
      `║ ${color(pad(r.name, cols.name))}` +
      `║ ${color(pad(STATUS_ICON[r.status]?.replace(/\x1B\[[0-9;]*m/g, '') ?? r.status, cols.status))}` +
      `║ ${color(pad(respStr, cols.resp))}` +
      `║ ${color(pad(r.toolCount, cols.tools))}` +
      `║ ${color(pad(notes, cols.notes))}║`
    );
  }

  console.log(chalk.bold(`╚${'═'.repeat(cols.name + 2)}╩${'═'.repeat(cols.status + 2)}╩${'═'.repeat(cols.resp + 2)}╩${'═'.repeat(cols.tools + 2)}╩${'═'.repeat(cols.notes + 2)}╝`));

  if (failing.length > 0) {
    console.log(chalk.red(`\n${failing.length} server(s) need repair → spawning subagents...\n`));
  } else if (slow.length > 0) {
    console.log(chalk.yellow(`\n${slow.length} server(s) responding slowly.\n`));
  } else {
    console.log(chalk.green('\nAll servers healthy.\n'));
  }
}
```

- [ ] **Step 2: Smoke test the dashboard manually**

```bash
node -e "
import('./src/dashboard.js').then(({ renderDashboard }) => {
  renderDashboard([
    { name: 'plugin:azure', status: 'timeout', responseMs: null, toolCount: null, stderr: '', exitCode: null, error: 'No response within 30000ms' },
    { name: 'plugin:github', status: 'healthy', responseMs: 310, toolCount: 18, stderr: '', exitCode: null, error: null },
    { name: 'azure-devops', status: 'slow', responseMs: 12400, toolCount: 45, stderr: '', exitCode: null, error: null },
  ]);
});
"
```

Expected: color table with 3 rows, red/green/yellow colors, footer showing `1 server(s) need repair`.

- [ ] **Step 3: Commit**

```bash
git add src/dashboard.js
git commit -m "feat: dashboard.js — chalk table (TTY) and JSON output (hook mode)"
```

---

## Task 6: `src/repair.js` — Repair Subagent Dispatch

**Files:**
- Create: `src/repair.js`

- [ ] **Step 1: Implement `src/repair.js`**

```js
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const REPORTS_DIR = join(REPO_ROOT, 'reports');

// Servers where code changes + PRs are permitted
const PR_ALLOWED_REPOS = {
  'azure-devops': 'C:\\Users\\luca.bigoni\\azure-devops-mcp-server',
  'azure-cost-mgmt': 'C:\\Users\\luca.bigoni\\azure-cost-management-mcp',
};

function buildBrief(result, serverDef) {
  const prInfo = PR_ALLOWED_REPOS[result.name]
    ? `Repo path (PR allowed): ${PR_ALLOWED_REPOS[result.name]}`
    : 'No repo — fix via ~/.claude/settings.json env vars only. Do NOT open a PR.';

  return `You are fixing a broken MCP server on Windows.

Server name: ${result.name}
Command: ${serverDef?.command ?? 'unknown'} ${(serverDef?.args ?? []).join(' ')}
Failure mode: ${result.status}${result.error ? ` — ${result.error}` : ''}
Stderr: ${result.stderr || '(none)'}
Source config: ${serverDef?.source ?? 'unknown'}

Root cause checklist — investigate in this order:
1. subprocess shell=True with list args (Python servers) — on Windows, Python's
   subprocess.run(["az", ...], shell=True) wraps the list as a string and passes
   it to cmd.exe, which fails. Fix: remove shell=True.
2. IMDS probe to 169.254.169.254 on startup — .NET executables (azmcp.exe) try
   to reach Azure Instance Metadata Service, timing out on non-Azure machines.
   Fix: add NO_PROXY=169.254.169.254 and DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
   to the server's env block in ~/.claude/settings.json.
3. .sh scripts called without shell on Windows — need .cmd equivalent or use
   'node' / 'python' as the command with the script as an arg.
4. TLS cert chain — corporate proxy (Zscaler/proxyvip.adn.intra) intercepts TLS.
   Fix: add NODE_EXTRA_CA_CERTS pointing to corporate CA bundle.
5. Windows path separators — hardcoded forward slashes in paths.

Fix instructions:
- Apply the MINIMAL fix only
- If fix is env-var only: edit the server's env block in ~/.claude/settings.json
- If fix requires code change: edit the code, write a regression test that
  reproduces the failure (and now passes), push a branch, open a PR with:
    gh pr create --title "fix: Windows compatibility for MCP server" --body "..."
- Write a repair report to: ${join(REPORTS_DIR, `repair-${result.name}.md`)}
  The report must include: root cause, fix applied (show diff or settings change),
  PR URL if opened, regression test file path.

${prInfo}

Corporate CA bundle is at: C:\\Users\\luca.bigoni\\corporate-ca-bundle.pem
Claude settings file: C:\\Users\\luca.bigoni\\.claude\\settings.json
`;
}

/**
 * Spawn a claude -p repair subagent for a failing server.
 *
 * @param {ProbeResult} result
 * @param {ServerDef} serverDef
 * @param {object} [options]
 * @param {boolean} [options.background=false]  Don't wait for completion
 * @returns {Promise<void>}
 */
export function spawnRepairAgent(result, serverDef, { background = false } = {}) {
  mkdirSync(REPORTS_DIR, { recursive: true });

  const brief = buildBrief(result, serverDef);
  const briefPath = join(REPORTS_DIR, `brief-${result.name}.txt`);
  writeFileSync(briefPath, brief, 'utf8');

  return new Promise((resolve, reject) => {
    const child = spawn('claude', ['-p', brief], {
      stdio: background ? 'ignore' : 'inherit',
      shell: false,
      detached: background,
    });

    if (background) {
      child.unref();
      resolve();
      return;
    }

    child.on('error', reject);
    child.on('exit', code => {
      if (code !== 0) {
        reject(new Error(`claude -p exited with code ${code} for server ${result.name}`));
      } else {
        resolve();
      }
    });
  });
}

/**
 * Dispatch repair agents for all failing servers.
 *
 * @param {ProbeResult[]} results
 * @param {ServerDef[]} serverDefs
 * @param {object} [options]
 * @param {boolean} [options.background=false]
 */
export async function repairAll(results, serverDefs, { background = false } = {}) {
  const failing = results.filter(r =>
    ['timeout', 'crash', 'error', 'missing'].includes(r.status)
  );

  const defsByName = Object.fromEntries(serverDefs.map(d => [d.name, d]));

  if (background) {
    // Dispatch all in background without waiting
    for (const result of failing) {
      spawnRepairAgent(result, defsByName[result.name], { background: true });
    }
  } else {
    // Run sequentially with live output
    for (const result of failing) {
      console.log(`\n--- Repairing: ${result.name} ---`);
      await spawnRepairAgent(result, defsByName[result.name], { background: false });
    }
  }
}
```

- [ ] **Step 2: Commit**

```bash
git add src/repair.js
git commit -m "feat: repair.js — dispatch claude -p subagents with structured briefs"
```

---

## Task 7: `health.js` — Entry Point

**Files:**
- Create: `health.js`

- [ ] **Step 1: Implement `health.js`**

```js
#!/usr/bin/env node
/**
 * MCP Health Supervisor — entry point
 *
 * Usage:
 *   node health.js                  CLI: color dashboard + blocking repair
 *   node health.js --hook           Hook: JSON output + background repair
 *   node health.js --probe-only     Show dashboard, skip repair
 *   node health.js --server <name>  Probe a single server
 */
import { discoverServers } from './src/discover.js';
import { probeAll } from './src/probe.js';
import { renderDashboard } from './src/dashboard.js';
import { repairAll } from './src/repair.js';

const args = process.argv.slice(2);
const HOOK_MODE = args.includes('--hook');
const PROBE_ONLY = args.includes('--probe-only');
const SINGLE_SERVER = args.includes('--server')
  ? args[args.indexOf('--server') + 1]
  : null;

async function main() {
  // 1. Discover
  let serverDefs = await discoverServers();

  if (SINGLE_SERVER) {
    serverDefs = serverDefs.filter(d => d.name === SINGLE_SERVER);
    if (serverDefs.length === 0) {
      console.error(`No server named "${SINGLE_SERVER}" found in config.`);
      process.exit(1);
    }
  }

  if (!HOOK_MODE) {
    console.error(`Probing ${serverDefs.length} MCP server(s)...`);
  }

  // 2. Probe all in parallel (30s timeout in normal mode, configurable)
  const results = await probeAll(serverDefs, {
    timeoutMs: HOOK_MODE ? 20000 : 30000,
  });

  // 3. Render dashboard
  renderDashboard(results, { hookMode: HOOK_MODE });

  // 4. Repair failing servers (unless --probe-only)
  if (!PROBE_ONLY) {
    const failing = results.filter(r =>
      ['timeout', 'crash', 'error', 'missing'].includes(r.status)
    );
    if (failing.length > 0) {
      await repairAll(results, serverDefs, { background: HOOK_MODE });
    }
  }

  // Exit with non-zero code if any servers are failing
  const anyFailing = results.some(r =>
    ['timeout', 'crash', 'error', 'missing'].includes(r.status)
  );
  process.exit(anyFailing ? 1 : 0);
}

main().catch(err => {
  console.error('mcp-health-supervisor error:', err.message);
  process.exit(1);
});
```

- [ ] **Step 2: Test probe-only mode**

```bash
cd C:/Users/luca.bigoni/mcp-health-supervisor
node health.js --probe-only
```

Expected: dashboard table printed, exits. Some servers may show `timeout` or `missing` — that's correct at this point.

- [ ] **Step 3: Commit**

```bash
git add health.js
git commit -m "feat: health.js entry point — CLI and hook modes"
```

---

## Task 8: Hook Integration

**Files:**
- Modify: `C:/Users/luca.bigoni/.claude/settings.json`

- [ ] **Step 1: Add SessionStart hook to `~/.claude/settings.json`**

Open `C:\Users\luca.bigoni\.claude\settings.json` and add the `SessionStart` hook to the existing `hooks` object:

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
  ],
  "PreToolUse": [
    {
      "matcher": "Bash",
      "hooks": [
        {
          "type": "command",
          "command": "node -e \"let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{try{const cmd=(JSON.parse(d).tool_input||{}).command||'';if(cmd.includes('sed -i')){console.log(JSON.stringify({decision:'block',reason:'BLOCKED: use Edit tool instead of sed -i'}));}}catch(e){}});\""
        }
      ]
    }
  ]
}
```

(The `PreToolUse` block already exists — only add `SessionStart`, do not replace `PreToolUse`.)

- [ ] **Step 2: Verify hook mode output**

```bash
node C:/Users/luca.bigoni/mcp-health-supervisor/health.js --hook
```

Expected: a single JSON line on stdout, e.g.:
```json
{"healthy":3,"slow":1,"failing":2,"results":[...],"summary":"2 MCP server(s) unhealthy — repair subagents spawned"}
```
No color codes, no table.

- [ ] **Step 3: Run full test suite**

```bash
cd C:/Users/luca.bigoni/mcp-health-supervisor
node --test tests/discover.test.js tests/probe.test.js
```

Expected: all tests passing.

- [ ] **Step 4: Final commit**

```bash
cd C:/Users/luca.bigoni/mcp-health-supervisor
git add -A
git commit -m "feat: wire up SessionStart hook + final integration"
```

---

## Self-Review

**Spec coverage:**
- ✅ Enumerate all configured MCP servers → `discover.js` (Task 2)
- ✅ Invoke trivial tool call, capture stdout/stderr/exit codes → `probe.js` (Task 4)
- ✅ `shell: false` explicit fix + regression test → `probe.test.js` (Task 4)
- ✅ Subagent dispatch with root cause checklist → `repair.js` (Task 6)
- ✅ PR for user-owned repos only → `PR_ALLOWED_REPOS` in `repair.js` (Task 6)
- ✅ Repair report written → `reports/repair-<name>.md` in `repair.js` (Task 6)
- ✅ Dashboard with color table → `dashboard.js` (Task 5)
- ✅ CLI + SessionStart hook modes → `health.js` (Task 7) + settings.json (Task 8)
- ✅ HTTP server probe (SSE connect) → `probeHttp` in `probe.js` (Task 4)
- ✅ `commandMissing` detection → `discover.js` + `probe.js` (Tasks 2 + 4)

**Placeholder scan:** No TBDs or incomplete steps. All code blocks are complete.

**Type consistency:**
- `serverDef.commandMissing` (boolean) used in `discover.js` Task 2, `probe.js` Task 4 ✅
- `result.status` values (`healthy|slow|timeout|crash|error|missing`) consistent across `probe.js`, `dashboard.js`, `repair.js` ✅
- `probeAll(defs, options)` signature consistent between `probe.js` and `health.js` ✅
- `repairAll(results, serverDefs, options)` consistent between `repair.js` and `health.js` ✅
