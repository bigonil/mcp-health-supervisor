import { spawn } from 'node:child_process';

/**
 * Probe a single MCP server with a real initialize + tools/list handshake.
 *
 * Uses spawn() with shell:false (explicit Windows fix — shell:true with a list
 * arg breaks on Windows by stringifying the array into cmd.exe's command line).
 *
 * @param {object} serverDef
 * @param {object} [options]
 * @param {number} [options.timeoutMs=30000]
 * @returns {Promise<object>} ProbeResult
 */
export function probe(serverDef, { timeoutMs = 30000 } = {}) {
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

  if (serverDef.type === 'http') {
    return probeHttp(serverDef, { timeoutMs });
  }

  return new Promise((resolve) => {
    const start = Date.now();
    const stderrChunks = [];
    let responded = false;

    // KEY: shell: false prevents cmd.exe wrapping on Windows
    const child = spawn(serverDef.command, serverDef.args, {
      env: { ...process.env, ...serverDef.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    child.stderr.on('data', d => stderrChunks.push(d.toString()));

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
      stdoutBuffer = lines.pop();

      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }

        if (!initDone && msg.id === 1 && msg.result) {
          initDone = true;
          child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n'
          );
          child.stdin.write(
            JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', params: {}, id: 2 }) + '\n'
          );
        } else if (msg.id === 2) {
          if (!responded) {
            responded = true;
            clearTimeout(timer);
            const responseMs = Date.now() - start;
            const toolCount = msg.result?.tools?.length ?? 0;
            const status = msg.error
              ? 'error'
              : responseMs < 10000 ? 'healthy' : 'slow';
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

async function probeHttp(serverDef, { timeoutMs }) {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(serverDef.url, {
      method: 'GET',
      headers: { Accept: 'text/event-stream', ...serverDef.headers },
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

    res.body?.cancel();
    return {
      name: serverDef.name,
      status: responseMs < 10000 ? 'healthy' : 'slow',
      responseMs, toolCount: null, stderr: '', exitCode: null, error: null,
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      name: serverDef.name,
      status: err.name === 'AbortError' ? 'timeout' : 'error',
      responseMs: null, toolCount: null, stderr: '', exitCode: null,
      error: err.message,
    };
  }
}

/**
 * Probe all servers in parallel.
 * @param {object[]} serverDefs
 * @param {object} [options]
 * @returns {Promise<object[]>}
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
