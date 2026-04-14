import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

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
 * Discover all configured MCP servers from four sources, with later sources overriding earlier.
 *
 * Sources (in priority order, lowest to highest):
 * 1. ~/.claude/settings.json → .mcpServers
 * 2. ~/.claude/.mcp.json → .mcpServers
 * 3. ~/.claude/plugins/cache/**‌/.mcp.json (plugin cache, wrapped format only)
 * 4. <cwd>/.mcp.json → .mcpServers (project-local)
 *
 * @param {object} [options]
 * @param {string} [options.claudeDir] Claude config directory (default: ~/.claude)
 * @param {string} [options.workDir] Working directory for project-local .mcp.json (default: cwd)
 * @returns {ServerDef[]} Array of server definitions with commandMissing flag for missing binaries
 */
export function discoverServers({
  claudeDir = join(homedir(), '.claude'),
  workDir = process.cwd(),
} = {}) {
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
  // Only the { mcpServers: {...} } wrapper format is supported (same as all other sources).
  const pluginCacheDir = join(claudeDir, 'plugins', 'cache');
  for (const filePath of findFiles(pluginCacheDir, '.mcp.json')) {
    const content = readJson(filePath);
    if (!content) continue;
    ingest(content.mcpServers, filePath);
  }

  // Priority 4 (highest): <cwd>/.mcp.json
  const cwdMcp = readJson(join(workDir, '.mcp.json'));
  ingest(cwdMcp?.mcpServers, '.mcp.json (cwd)');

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
