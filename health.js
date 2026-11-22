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
import { FAILING_STATUSES } from './src/constants.js';

const args = process.argv.slice(2);
const HOOK_MODE = args.includes('--hook');
const PROBE_ONLY = args.includes('--probe-only');
const SINGLE_SERVER = args.includes('--server')
  ? args[args.indexOf('--server') + 1]
  : null;

async function main() {
  // 1. Discover
  let serverDefs = discoverServers();

  if (SINGLE_SERVER) {
    serverDefs = serverDefs.filter(d => d.name === SINGLE_SERVER);
    if (serverDefs.length === 0) {
      const available = discoverServers().map(s => s.name).join(', ');
      console.error(`Error: Server "${SINGLE_SERVER}" not found.`);
      console.error(`Available servers: ${available || '(none configured)'}`);
      process.exit(1);
    }
  }

  if (!HOOK_MODE) {
    console.error(`Probing ${serverDefs.length} MCP server(s)...`);
  }

  // 2. Probe all in parallel (30s timeout in normal mode, configurable)
  // Azure-auth servers need ~27s for their first token round-trip, so a 20s
  // hook budget reported them as false timeouts. Overridable for slow links.
  // In hook mode the probe must finish inside the SessionStart budget, so it
  // uses a tighter default than the interactive CLI (which can afford to wait
  // out a slow Azure token round-trip).
  const envTimeout = parseInt(process.env.MCP_HEALTH_TIMEOUT_MS ?? '', 10);
  const results = await probeAll(serverDefs, {
    timeoutMs: Number.isInteger(envTimeout) && envTimeout > 0
      ? envTimeout
      : HOOK_MODE ? 20000 : 45000,
  });

  // 3. Render dashboard
  renderDashboard(results, { hookMode: HOOK_MODE });

  // 4. Repair failing servers (unless --probe-only)
  if (!PROBE_ONLY) {
    const failing = results.filter(r => FAILING_STATUSES.includes(r.status));
    if (failing.length > 0) {
      await repairAll(results, serverDefs, { background: HOOK_MODE });
    }
  }

  // Unhealthy MCP servers are a finding, not a failure of this probe. As a
  // SessionStart hook a non-zero exit is surfaced to the user as a hook error,
  // so hook mode always reports success and lets the JSON payload carry the
  // status. The CLI keeps a meaningful exit code for scripting.
  const anyFailing = results.some(r => FAILING_STATUSES.includes(r.status));

  // In hook mode stderr is inherited from Claude Code. Anything written to it
  // after we exit is reported as a SessionStart hook failure, so detach from
  // the inherited handle before exiting and swallow late writes from any
  // straggling child that outlived its tree-kill.
  if (HOOK_MODE) {
    process.stderr.write = () => true;
  }
  process.exit(HOOK_MODE ? 0 : anyFailing ? 1 : 0);
}

main().catch(err => {
  // In hook mode the error goes to stdout as part of the JSON-ish payload:
  // stderr is Claude Code's inherited handle and any write there is surfaced
  // as a hook failure, which would hide the real message behind a generic one.
  const msg = `mcp-health-supervisor error: ${err.message}`;
  if (HOOK_MODE) console.log(JSON.stringify({ error: msg }));
  else console.error(msg);
  // Same reasoning: never fail the session start, even on an internal error.
  process.exit(HOOK_MODE ? 0 : 1);
});
