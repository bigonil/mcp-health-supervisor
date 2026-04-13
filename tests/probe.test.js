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
      commandMissing: false,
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
      commandMissing: false,
    }, { timeoutMs: 5000 });

    assert.equal(result.status, 'crash');
    assert.equal(result.exitCode, 1);
    assert.ok(result.stderr.includes('intentional crash'));
  });

  test('timeout: server never responds', async () => {
    const result = await probe({
      name: 'slow',
      type: 'stdio',
      command: 'node',
      args: [join(HELPERS, 'slow-server.js')],
      env: {},
      commandMissing: false,
    }, { timeoutMs: 200 });

    assert.equal(result.status, 'timeout');
    assert.equal(result.responseMs, null);
    assert.equal(result.toolCount, null);
  });

  test('missing: commandMissing flag short-circuits probe', async () => {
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

  test('regression: spawn is called without shell:true — args are passed correctly', async () => {
    // If shell:true were used on Windows, args would be mangled and we would get crash/timeout.
    // A healthy result proves spawn received the args array correctly.
    const result = await probe({
      name: 'arg-check',
      type: 'stdio',
      command: 'node',
      args: [join(HELPERS, 'mock-server.js')],
      env: {},
      commandMissing: false,
    }, { timeoutMs: 5000 });
    assert.equal(result.status, 'healthy');
  });
});

describe('probeAll — runs probes in parallel', () => {
  test('returns a result for every server def', async () => {
    const defs = [
      { name: 'a', type: 'stdio', command: 'node', args: [join(HELPERS, 'mock-server.js')], env: {}, commandMissing: false },
      { name: 'b', type: 'stdio', command: 'node', args: [join(HELPERS, 'mock-server.js')], env: {}, commandMissing: false },
    ];
    const results = await probeAll(defs, { timeoutMs: 5000 });
    assert.equal(results.length, 2);
    assert.ok(results.every(r => r.status === 'healthy'));
  });
});
