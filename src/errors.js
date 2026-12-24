/**
 * Shared error types for the mcstructure plugin.
 */

export class McstructureError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   * @param {unknown} [details]
   */
  constructor(message, code = 'MCSTRUCTURE_ERROR', details = undefined) {
    super(message);
    this.name = 'McstructureError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export class NbtError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   * @param {unknown} [details]
   */
  constructor(message, code = 'NBT_ERROR', details = undefined) {
    super(message);
    this.name = 'NbtError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export class SnbtError extends Error {
  /**
   * @param {string} message
   * @param {number} [position]
   */
  constructor(message, position = undefined) {
    super(position === undefined ? message : `${message} at character ${position}`);
    this.name = 'SnbtError';
    this.code = 'SNBT_ERROR';
    if (position !== undefined) this.position = position;
  }
}

/**
 * Format a value for user-facing diagnostics.
 * @param {unknown} value
 * @returns {string}
 */
export function describeValue(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
