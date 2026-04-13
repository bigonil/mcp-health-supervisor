import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverServers } from '../src/discover.js';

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
        mcpServers: { 'my-server': { command: 'node', args: ['server.js'] } }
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
      '.mcp.json': { mcpServers: { 'devops': { command: 'node', args: ['devops.js'] } } }
    });
    const servers = await discoverServers({ claudeDir, workDir: tmpdir() });
    const found = servers.find(s => s.name === 'devops');
    assert.ok(found);
    assert.equal(found.source, '.mcp.json');
    rmSync(claudeDir, { recursive: true });
  });

  test('.mcp.json overrides settings.json for same server name', async () => {
    const claudeDir = makeTempClaudeDir({
      'settings.json': { mcpServers: { 'srv': { command: 'old-cmd', args: [] } } },
      '.mcp.json': { mcpServers: { 'srv': { command: 'new-cmd', args: [] } } }
    });
    const servers = await discoverServers({ claudeDir, workDir: tmpdir() });
    const found = servers.find(s => s.name === 'srv');
    assert.equal(found.command, 'new-cmd');
    rmSync(claudeDir, { recursive: true });
  });

  test('reads servers from plugin cache .mcp.json files', async () => {
    const claudeDir = makeTempClaudeDir({
      'plugins/cache/my-plugin/server/1.0.0/.mcp.json': {
        mcpServers: { 'plugin-server': { command: 'npx', args: ['-y', 'some-mcp'] } }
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
    const claudeDir = makeTempClaudeDir({});
    const servers = await discoverServers({ claudeDir, workDir: tmpdir() });
    assert.equal(servers.length, 0);
    rmSync(claudeDir, { recursive: true });
  });

  test('detects missing binary — marks server as missing', async () => {
    const claudeDir = makeTempClaudeDir({
      'settings.json': {
        mcpServers: { 'ghost': { command: '/nonexistent/path/server.exe', args: [] } }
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

  test('detects HTTP server by url field without type or command', async () => {
    const claudeDir = makeTempClaudeDir({
      'settings.json': {
        mcpServers: {
          'url-only': { url: 'https://example.com/mcp' }
        }
      }
    });
    const servers = await discoverServers({ claudeDir, workDir: tmpdir() });
    const found = servers.find(s => s.name === 'url-only');
    assert.ok(found);
    assert.equal(found.type, 'http');
    assert.equal(found.url, 'https://example.com/mcp');
    rmSync(claudeDir, { recursive: true });
  });
});
