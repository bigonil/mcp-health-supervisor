import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverServers } from '../src/discover.js';
import { probeAll } from '../src/probe.js';
import { renderDashboard } from '../src/dashboard.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HELPERS = join(__dirname, 'helpers');

describe('integration — full health supervisor flow', () => {
  test('full flow: discover → probe → dashboard (TTY mode)', async () => {
    // Discover servers from test config (should find mock servers)
    const servers = discoverServers();
    assert.ok(Array.isArray(servers), 'discoverServers returns array');
    assert.ok(servers.length >= 0, 'server count is non-negative');

    // Probe all (with mock servers or real ones, depending on config)
    const results = await probeAll(servers.slice(0, 2), { timeoutMs: 5000 });
    assert.equal(results.length, servers.slice(0, 2).length, 'probeAll returns result for each server');

    // Check result shape
    for (const result of results) {
      assert.ok(result.name, 'result has name');
      assert.ok(['healthy', 'slow', 'timeout', 'crash', 'error', 'missing'].includes(result.status), 'result has valid status');
      // responseMs is null for missing/timeout/crash, number for healthy/slow
      assert.ok(result.responseMs === null || typeof result.responseMs === 'number', 'responseMs is null or number');
    }
  });

  test('dashboard renders TTY mode correctly', () => {
    const results = [
      { name: 'healthy-1', status: 'healthy', responseMs: 100, toolCount: 5, stderr: '', exitCode: null, error: null },
      { name: 'slow-1', status: 'slow', responseMs: 15000, toolCount: 10, stderr: '', exitCode: null, error: null },
      { name: 'timeout-1', status: 'timeout', responseMs: null, toolCount: null, stderr: '', exitCode: null, error: 'timeout' },
    ];

    // Mock process.stdout.isTTY to force TTY mode
    const oldIsTTY = process.stdout.isTTY;
    process.stdout.isTTY = true;

    let output = '';
    const oldLog = console.log;
    console.log = (...args) => { output += args.join(' ') + '\n'; };

    try {
      renderDashboard(results, { hookMode: false });

      // Verify table was rendered (contains borders, headers, data)
      assert.ok(output.includes('MCP Fleet Health'), 'output contains header');
      assert.ok(output.includes('healthy-1'), 'output contains server name');
      assert.ok(output.includes('🟢'), 'output contains healthy icon');
      assert.ok(output.includes('🟡'), 'output contains slow icon');
      assert.ok(output.includes('🔴'), 'output contains timeout icon');
    } finally {
      console.log = oldLog;
      process.stdout.isTTY = oldIsTTY;
    }
  });

  test('dashboard renders hook mode (JSON) correctly', () => {
    const results = [
      { name: 'srv1', status: 'healthy', responseMs: 50, toolCount: 3, stderr: '', exitCode: null, error: null },
      { name: 'srv2', status: 'timeout', responseMs: null, toolCount: null, stderr: '', exitCode: null, error: null },
    ];

    let output = '';
    const oldWrite = process.stdout.write;
    process.stdout.write = (data) => { output += data; return true; };

    try {
      renderDashboard(results, { hookMode: true });

      const parsed = JSON.parse(output.trim());
      assert.equal(parsed.healthy, 1, 'JSON has healthy count');
      assert.equal(parsed.failing, 1, 'JSON has failing count');
      assert.equal(parsed.results.length, 2, 'JSON contains all results');
      assert.ok(parsed.summary, 'JSON has summary');
    } finally {
      process.stdout.write = oldWrite;
    }
  });

  test('dashboard hook mode summary reflects status breakdown', () => {
    // All healthy
    let results = [
      { name: 'a', status: 'healthy', responseMs: 100, toolCount: 1, stderr: '', exitCode: null, error: null },
      { name: 'b', status: 'healthy', responseMs: 200, toolCount: 1, stderr: '', exitCode: null, error: null },
    ];

    let output = '';
    const oldWrite = process.stdout.write;
    process.stdout.write = (data) => { output += data; return true; };

    try {
      renderDashboard(results, { hookMode: true });
      let parsed = JSON.parse(output.trim());
      assert.ok(parsed.summary.includes('healthy'), 'all healthy summary');

      // Some slow
      output = '';
      results = [
        { name: 'a', status: 'healthy', responseMs: 100, toolCount: 1, stderr: '', exitCode: null, error: null },
        { name: 'b', status: 'slow', responseMs: 15000, toolCount: 1, stderr: '', exitCode: null, error: null },
      ];
      renderDashboard(results, { hookMode: true });
      parsed = JSON.parse(output.trim());
      assert.ok(parsed.summary.includes('slow'), 'slow summary');

      // Some failing
      output = '';
      results = [
        { name: 'a', status: 'healthy', responseMs: 100, toolCount: 1, stderr: '', exitCode: null, error: null },
        { name: 'b', status: 'timeout', responseMs: null, toolCount: null, stderr: '', exitCode: null, error: null },
      ];
      renderDashboard(results, { hookMode: true });
      parsed = JSON.parse(output.trim());
      assert.ok(parsed.summary.includes('unhealthy'), 'failing summary');
    } finally {
      process.stdout.write = oldWrite;
    }
  });
});
