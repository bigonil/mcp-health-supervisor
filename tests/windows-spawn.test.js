import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveCommand } from '../src/probe.js';
import { discoverServers } from '../src/discover.js';
import { probe } from '../src/probe.js';

const IS_WINDOWS = process.platform === 'win32';

// Regression: spawn('npx', args, {shell:false}) fails with ENOENT on Windows
// because npx is a .cmd batch shim, not an executable.
test('resolveCommand routes a Windows batch shim through a shell', { skip: !IS_WINDOWS }, () => {
  const { command, useShell } = resolveCommand('npx');
  assert.match(command, /npx\.(cmd|bat|exe)$/i, 'should resolve to a concrete shim path');
  if (/\.cmd$/i.test(command)) {
    assert.equal(useShell, true, '.cmd must run via cmd.exe');
  }
});

test('resolveCommand leaves a real .exe alone', { skip: !IS_WINDOWS }, () => {
  const { useShell } = resolveCommand('node');
  assert.equal(useShell, false, 'node.exe needs no shell');
});

// Regression: probing an npx-based server reported "spawn npx ENOENT" (status
// 'missing'), which triggered a pointless repair agent.
test('probing an npx server no longer reports ENOENT', { skip: !IS_WINDOWS }, async () => {
  const res = await probe(
    { name: 'npx-probe', type: 'stdio', command: 'npx', args: ['-y', '--version'], env: {}, missingVars: [] },
    { timeoutMs: 8000 }
  );
  assert.ok(!/ENOENT/.test(res.error ?? ''), `unexpected ENOENT: ${res.error}`);
});

// Regression: "${SOURCEGRAPH_ENDPOINT}/.api/mcp" was probed literally, producing
// "Failed to parse URL from ${SOURCEGRAPH_ENDPOINT}/.api/mcp".
test('unset ${VAR} marks a server unconfigured instead of probing it', async () => {
  delete process.env.__CCAUDIT_ABSENT__;
  const res = await probe(
    {
      name: 'needs-var', type: 'http',
      url: '', headers: {}, env: {},
      unconfigured: true, missingVars: ['__CCAUDIT_ABSENT__'],
    },
    { timeoutMs: 1000 }
  );
  assert.equal(res.status, 'unconfigured');
  assert.match(res.error, /__CCAUDIT_ABSENT__/);
});

test('discoverServers expands set variables', () => {
  process.env.__CCAUDIT_PRESENT__ = 'https://example.test';
  const servers = discoverServers();
  assert.ok(Array.isArray(servers));
  for (const s of servers) {
    assert.ok(Array.isArray(s.missingVars), `${s.name} should carry missingVars`);
    if (!s.unconfigured && s.url) {
      assert.ok(!s.url.includes('${'), `${s.name} url still has a placeholder: ${s.url}`);
    }
  }
});

// Regression: stale plugin-cache dirs (temp_git_*, old versions, vendored
// .github sub-plugins) were each probed as a separate copy of the same server.
test('plugin cache is deduplicated to one entry per server name', () => {
  const servers = discoverServers();
  const names = servers.map(s => s.name);
  assert.equal(new Set(names).size, names.length, `duplicate server names: ${names}`);
  for (const s of servers) {
    assert.ok(!/temp_git_/.test(s.source), `stale temp_git source leaked: ${s.source}`);
  }
});

// Security: shell:true with an args array concatenates without escaping, so a
// server arg containing cmd.exe metacharacters could execute arbitrary commands.
//
// Containment comes from quoting each argument, not from caret-escaping it:
// inside a quoted argument cmd.exe treats &, |, > and friends as literal text,
// while a caret would NOT be consumed and would reach the server as a stray
// character (and caret-escaping the wrapping quotes corrupted every path
// containing a space, e.g. "C:\Program Files\nodejs\npx.cmd").
test('batch shims are invoked via cmd.exe with quoted args', { skip: !IS_WINDOWS }, async () => {
  const { buildSpawnArgs } = await import('../src/probe.js');
  const { file, args } = buildSpawnArgs('npx', ['-y', 'a & calc.exe']);
  assert.match(file.toLowerCase(), /cmd\.exe$/);
  assert.equal(args[0], '/d');
  assert.equal(args[2], '/c');
  const line = args[3];
  // The metacharacter must sit inside a quoted run, never bare.
  assert.ok(line.includes('"a & calc.exe"'), `arg not quoted as one token: ${line}`);
  // A path with a space must survive intact — the regression that made every
  // npx-based server report a false timeout.
  assert.ok(!line.includes('^'), `caret escaping corrupts real paths: ${line}`);
});

// The property that actually matters: an injected command must not run.
test('a metacharacter in an arg cannot break out and execute', { skip: !IS_WINDOWS }, async () => {
  const { buildSpawnArgs } = await import('../src/probe.js');
  const { spawn } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');

  const dir = mkdtempSync(join(tmpdir(), 'cmdsafe-'));
  const shim = join(dir, 'echoargs.cmd');
  const marker = join(dir, 'BREAKOUT.txt');
  writeFileSync(shim, '@echo off\r\necho ARGS:[%*]\r\n', 'ascii');

  const { file, args } = buildSpawnArgs(shim, ['-y', `a & echo x > "${marker}"`]);
  await new Promise(resolve => {
    const child = spawn(file, args, {
      windowsVerbatimArguments: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.on('exit', resolve);
    child.on('error', resolve);
  });

  assert.ok(!existsSync(marker), 'injected command executed — quoting failed to contain it');
});

test('a real .exe is spawned directly, not through cmd.exe', { skip: !IS_WINDOWS }, async () => {
  const { buildSpawnArgs } = await import('../src/probe.js');
  const { file, args } = buildSpawnArgs('node', ['--version']);
  assert.ok(!file.toLowerCase().endsWith('cmd.exe'), 'should bypass the shell');
  assert.deepEqual(args, ['--version'], 'args must pass through untouched');
});

// Regression: child.kill() on Windows terminates only the direct child, so a
// server behind a shim left a cmd.exe -> npx-cli.js -> server chain alive. Those
// orphans inherit the hook's stderr handle and write to it after the hook has
// exited, which Claude Code surfaces as a SessionStart hook failure even though
// the hook exited 0. probe() must leave no descendants behind.
test('probe leaves no orphaned descendants after a timeout', { skip: !IS_WINDOWS }, async () => {
  const { probe } = await import('../src/probe.js');
  const { execFileSync } = await import('node:child_process');

  const countNodeCmd = () => {
    const out = execFileSync('powershell', [
      '-NoProfile', '-Command',
      "(Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='cmd.exe'\").Count",
    ], { encoding: 'utf8' });
    return parseInt(out.trim(), 10);
  };

  const before = countNodeCmd();
  // A shim that never speaks MCP, so the probe must time out and clean up.
  await probe(
    { name: 'never-responds', command: 'npx', args: ['-y', 'prisma@7.10.1', '--version'] },
    { timeoutMs: 4000 },
  );
  // Give taskkill /T a moment to reap the tree.
  await new Promise(r => setTimeout(r, 4000));

  const after = countNodeCmd();
  assert.ok(
    after <= before + 1,
    `orphaned processes survived the probe: ${before} -> ${after}`,
  );
});
