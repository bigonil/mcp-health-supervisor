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
  const results = await probeAll(serverDefs, {
    timeoutMs: HOOK_MODE ? 20000 : 30000,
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

  // Exit with non-zero code if any servers are failing
  const anyFailing = results.some(r => FAILING_STATUSES.includes(r.status));
  process.exit(anyFailing ? 1 : 0);
}

main().catch(err => {
  console.error('mcp-health-supervisor error:', err.message);
  process.exit(1);
});
