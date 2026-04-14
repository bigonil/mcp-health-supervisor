import chalk from 'chalk';

// Status codes and their meanings
export const STATUS_CODES = ['healthy', 'slow', 'timeout', 'crash', 'error', 'missing'];

// Human-readable icons with colors
export const STATUS_ICON = {
  healthy: chalk.green('🟢 OK     '),
  slow:    chalk.yellow('🟡 SLOW   '),
  timeout: chalk.red('🔴 TIMEOUT'),
  crash:   chalk.red('🔴 CRASH  '),
  error:   chalk.red('🔴 ERROR  '),
  missing: chalk.gray('⚫ MISSING'),
};

// Chalk color function for each status
export const STATUS_COLOR = {
  healthy: chalk.green,
  slow:    chalk.yellow,
  timeout: chalk.red,
  crash:   chalk.red,
  error:   chalk.red,
  missing: chalk.gray,
};

// Status categories for filtering
export const FAILING_STATUSES = ['timeout', 'crash', 'error', 'missing'];
export const SLOW_STATUSES = ['slow'];
export const HEALTHY_STATUSES = ['healthy'];

/**
 * Check if a status indicates a failure that needs repair
 * @param {string} status
 * @returns {boolean}
 */
export function isFailingStatus(status) {
  return FAILING_STATUSES.includes(status);
}

/**
 * Get display name for a status
 * @param {string} status
 * @returns {string}
 */
export function getStatusDisplay(status) {
  return STATUS_ICON[status] ?? status;
}
