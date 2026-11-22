import { spawn } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { existsSync } from 'node:fs';

const IS_WINDOWS = process.platform === 'win32';

/**
 * Resolve a bare command name to a concrete executable on Windows.
 *
 * Windows cannot exec a batch shim (npx.cmd, npm.cmd, tsx.cmd) via spawn() with
 * shell:false — CreateProcess only runs real executables, so the call fails with
 * ENOENT even though the shim is on PATH. We therefore walk PATH ourselves and
 * return the first match, preferring a true .exe.
 *
 * A .cmd/.bat shim is run as `cmd.exe /d /s /c "<shim>" <args>` with shell:false,
 * NOT via spawn's shell:true. shell:true concatenates the arg array without
 * escaping, so a server arg containing & or | would be interpreted by cmd.exe.
 *
 * @param {string} command
 * @returns {{ command: string, useShell: boolean }}
 */
export function resolveCommand(command) {
  if (!IS_WINDOWS) return { command, useShell: false };

  // Already an explicit path — let spawn deal with it, but a shim still needs cmd.exe.
  if (command.includes('/') || command.includes('\\')) {
    return { command, useShell: /\.(cmd|bat)$/i.test(command) };
  }

  if (/\.exe$/i.test(command)) return { command, useShell: false };

  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  // .exe first: a real executable never needs a shell.
  for (const ext of ['.exe', '.cmd', '.bat']) {
    for (const dir of dirs) {
      const candidate = join(dir, command + ext);
      if (existsSync(candidate)) {
        return { command: candidate, useShell: ext !== '.exe' };
      }
    }
  }

  return { command, useShell: false };
}

/**
 * Quote one argument for a cmd.exe command line.
 *
 * With `cmd /d /s /c "<line>"` cmd.exe strips the outer quotes and passes the
 * rest through verbatim, so each argument only needs standard CreateProcess
 * quoting. Caret-escaping cmd metacharacters here would be wrong: the carets
 * are not consumed inside a quoted argument, so they would reach the server as
 * literal characters, and escaping the wrapping quotes themselves produced the
 * `"""C:\Program` parse failure that made every npx-based server time out.
 *
 * @param {string} arg
 * @returns {string}
 */
function quoteForCmd(arg) {
  const s = String(arg);
  // Double any backslashes that precede a quote (or end the string), then
  // escape the embedded quotes — the CreateProcess rules cmd.exe also follows.
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * Build the (file, args) pair to hand to spawn() with shell:false.
 *
 * For a .cmd/.bat shim we invoke cmd.exe explicitly and pass a single verbatim
 * command string, so no unescaped arg ever reaches the shell.
 *
 * @param {string} command
 * @param {string[]} argv
 * @returns {{ file: string, args: string[] }}
 */
export function buildSpawnArgs(command, argv = []) {
  const { command: resolved, useShell } = resolveCommand(command);
  if (!useShell) return { file: resolved, args: argv };

  const line = [resolved, ...argv].map(quoteForCmd).join(' ');
  const comspec = process.env.ComSpec || 'cmd.exe';
  // /d skips AutoRun, /s makes cmd treat the whole tail as one quoted command.
  return { file: comspec, args: ['/d', '/s', '/c', `"${line}"`] };
}

/**
 * Terminate a probed server and everything it spawned.
 *
 * On Windows `child.kill()` only terminates the direct child. A server launched
 * through a shim leaves a cmd.exe -> npx-cli.js -> server chain, and those
 * grandchildren inherit this process's stderr handle: once the hook has exited
 * they keep writing to it, which Claude Code reports as a SessionStart hook
 * failure even though the hook itself exited 0. taskkill /T kills the tree.
 *
 * @param {import('node:child_process').ChildProcess} child
 */
function killTree(child) {
  const pid = child.pid;
  if (!IS_WINDOWS || !pid) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    return;
  }
  try {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      detached: false,
    }).on('error', () => {
      try { child.kill(); } catch { /* already gone */ }
    });
  } catch {
    try { child.kill(); } catch { /* already gone */ }
  }
}

/**
 * Probe a single MCP server with a real initialize + tools/list handshake.
 *
 * Windows note: we never pass the raw arg list to cmd.exe (that stringifies the
 * array and breaks quoting). Instead resolveCommand() finds the real executable,
 * and only a batch shim is routed through a shell.
 *
 * @param {object} serverDef
 * @param {object} [options]
 * @param {number} [options.timeoutMs=30000]
 * @returns {Promise<object>} ProbeResult
 */
export function probe(serverDef, { timeoutMs = 30000 } = {}) {
  if (serverDef.unconfigured) {
    return Promise.resolve({
      name: serverDef.name,
      status: 'unconfigured',
      responseMs: null,
      toolCount: null,
      stderr: '',
      exitCode: null,
      error: `Unset environment variable(s): ${serverDef.missingVars.join(', ')}`,
    });
  }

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

    // Resolve batch shims (npx.cmd etc.) so CreateProcess can actually run them.
    const { file, args } = buildSpawnArgs(serverDef.command, serverDef.args);
    const child = spawn(file, args, {
      env: { ...process.env, ...serverDef.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsVerbatimArguments: file.toLowerCase().endsWith('cmd.exe'),
      windowsHide: true,
    });

    child.stderr.on('data', d => stderrChunks.push(d.toString()));

    const timer = setTimeout(() => {
      if (!responded) {
        responded = true;
        killTree(child);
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
            killTree(child);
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
