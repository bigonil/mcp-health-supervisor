import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { FAILING_STATUSES } from './constants.js';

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
  const failing = results.filter(r => FAILING_STATUSES.includes(r.status));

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
