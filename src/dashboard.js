import chalk from 'chalk';

const STATUS_ICON = {
  healthy: chalk.green('🟢 OK     '),
  slow:    chalk.yellow('🟡 SLOW   '),
  timeout: chalk.red('🔴 TIMEOUT'),
  crash:   chalk.red('🔴 CRASH  '),
  error:   chalk.red('🔴 ERROR  '),
  missing: chalk.gray('⚫ MISSING'),
};

const STATUS_COLOR = {
  healthy: chalk.green,
  slow:    chalk.yellow,
  timeout: chalk.red,
  crash:   chalk.red,
  error:   chalk.red,
  missing: chalk.gray,
};

/**
 * Render the MCP fleet health dashboard.
 *
 * In TTY mode: colored table to stdout.
 * In hook mode (--hook flag or non-TTY): single JSON line to stdout.
 *
 * @param {ProbeResult[]} results
 * @param {object} [options]
 * @param {boolean} [options.hookMode=false]  Emit JSON instead of table
 */
export function renderDashboard(results, { hookMode = false } = {}) {
  const failing = results.filter(r =>
    ['timeout', 'crash', 'error', 'missing'].includes(r.status)
  );
  const slow = results.filter(r => r.status === 'slow');
  const healthy = results.filter(r => r.status === 'healthy');

  if (hookMode || !process.stdout.isTTY) {
    const summary = failing.length > 0
      ? `${failing.length} MCP server(s) unhealthy — repair subagents spawned`
      : slow.length > 0
        ? `All MCP servers responding — ${slow.length} slow`
        : 'All MCP servers healthy';

    process.stdout.write(JSON.stringify({
      healthy: healthy.length,
      slow: slow.length,
      failing: failing.length,
      results,
      summary,
    }) + '\n');
    return;
  }

  // TTY: colored table
  const now = new Date().toISOString().replace('T', ' ').slice(0, 16);
  const cols = {
    name:   Math.max(16, ...results.map(r => r.name.length + 2)),
    status: 10,
    resp:   10,
    tools:  8,
    notes:  20,
  };

  const pad = (s, n) => String(s ?? '—').padEnd(n).slice(0, n);
  const border = '═'.repeat(cols.name + cols.status + cols.resp + cols.tools + cols.notes + 14);

  console.log(chalk.bold(`\n╔${border}╗`));
  console.log(chalk.bold(`║  MCP Fleet Health — ${now}${' '.repeat(border.length - 24 - now.length)}║`));
  console.log(chalk.bold(`╠${'═'.repeat(cols.name + 2)}╦${'═'.repeat(cols.status + 2)}╦${'═'.repeat(cols.resp + 2)}╦${'═'.repeat(cols.tools + 2)}╦${'═'.repeat(cols.notes + 2)}╣`));
  console.log(chalk.bold(
    `║ ${pad('Server', cols.name)}║ ${pad('Status', cols.status)}║ ${pad('Resp(ms)', cols.resp)}║ ${pad('Tools', cols.tools)}║ ${pad('Notes', cols.notes)}║`
  ));
  console.log(chalk.bold(`╠${'═'.repeat(cols.name + 2)}╬${'═'.repeat(cols.status + 2)}╬${'═'.repeat(cols.resp + 2)}╬${'═'.repeat(cols.tools + 2)}╬${'═'.repeat(cols.notes + 2)}╣`));

  for (const r of results) {
    const color = STATUS_COLOR[r.status] ?? chalk.white;
    const respStr = r.responseMs != null ? String(r.responseMs) : (r.status === 'timeout' ? '>30000' : '—');
    const notes = r.error ? r.error.slice(0, cols.notes) : '';
    console.log(
      `║ ${color(pad(r.name, cols.name))}` +
      `║ ${color(pad(STATUS_ICON[r.status]?.replace(/\x1B\[[0-9;]*m/g, '') ?? r.status, cols.status))}` +
      `║ ${color(pad(respStr, cols.resp))}` +
      `║ ${color(pad(r.toolCount, cols.tools))}` +
      `║ ${color(pad(notes, cols.notes))}║`
    );
  }

  console.log(chalk.bold(`╚${'═'.repeat(cols.name + 2)}╩${'═'.repeat(cols.status + 2)}╩${'═'.repeat(cols.resp + 2)}╩${'═'.repeat(cols.tools + 2)}╩${'═'.repeat(cols.notes + 2)}╝`));

  if (failing.length > 0) {
    console.log(chalk.red(`\n${failing.length} server(s) need repair → spawning subagents...\n`));
  } else if (slow.length > 0) {
    console.log(chalk.yellow(`\n${slow.length} server(s) responding slowly.\n`));
  } else {
    console.log(chalk.green('\nAll servers healthy.\n'));
  }
}
