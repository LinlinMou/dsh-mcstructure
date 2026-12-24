/**
 * Shared helpers for Bedrock command blocks.
 *
 * Bedrock's impulse command block identifier is `minecraft:command_block`;
 * repeating and chain command blocks have their own identifiers.
 */

import { IntTag, ShortTag, TAG } from './nbt.js';

export const COMMAND_BLOCK_KINDS = Object.freeze({
  impulse: 'minecraft:command_block',
  repeating: 'minecraft:repeating_command_block',
  chain: 'minecraft:chain_command_block',
});

const NAME_TO_KIND = new Map([
  ['minecraft:command_block', 'impulse'],
  ['command_block', 'impulse'],
  ['minecraft:impulse_command_block', 'impulse'],
  ['minecraft:repeating_command_block', 'repeating'],
  ['repeating_command_block', 'repeating'],
  ['minecraft:chain_command_block', 'chain'],
  ['chain_command_block', 'chain'],
]);

export function commandBlockKind(name) {
  if (typeof name !== 'string') return null;
  return NAME_TO_KIND.get(name.trim()) ?? null;
}

export function isCommandBlockName(name) {
  return commandBlockKind(name) !== null;
}

export function commandBlockName(kind) {
  const name = COMMAND_BLOCK_KINDS[kind];
  if (!name) throw new Error(`unknown command block kind ${JSON.stringify(kind)}`);
  return name;
}

export const FACING_DIRECTIONS = Object.freeze({
  down: 0,
  up: 1,
  north: 2,
  south: 3,
  west: 4,
  east: 5,
});

export const FACING_NAMES = Object.freeze(['down', 'up', 'north', 'south', 'west', 'east']);

export const FACING_VECTORS = Object.freeze({
  0: [0, -1, 0],
  1: [0, 1, 0],
  2: [0, 0, -1],
  3: [0, 0, 1],
  4: [-1, 0, 0],
  5: [1, 0, 0],
});

export function parseFacing(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 5) return value;
  if (typeof value === 'string') {
    const key = value.trim().toLowerCase();
    if (Object.hasOwn(FACING_DIRECTIONS, key)) return FACING_DIRECTIONS[key];
    if (/^[0-5]$/.test(key)) return Number(key);
  }
  return null;
}

export function facingName(value) {
  if (!Number.isInteger(value) || value < 0 || value > 5) return null;
  return FACING_NAMES[value];
}

export function facingVector(value) {
  if (!Number.isInteger(value) || value < 0 || value > 5) return null;
  return FACING_VECTORS[value];
}

export function commandBlockDefaultStates(kind = 'impulse') {
  // Facing up is the most useful neutral default and matches the common
  // vertical Bedrock command-chain layout. Callers can override it explicitly.
  return {
    conditional_bit: 0,
    facing_direction: 1,
  };
}

/**
 * Legacy command-block data value: facing_direction + 8 * conditional_bit.
 * Returns null when either state is unavailable or out of range.
 */
export function commandBlockLegacyValue(states) {
  if (!states || typeof states !== 'object') return null;
  const facing = stateToNumber(states.facing_direction);
  const conditional = stateToNumber(states.conditional_bit);
  if (facing === null || facing < 0 || facing > 5) return null;
  if (conditional === null) return null;
  return facing + (conditional !== 0 ? 8 : 0);
}

function stateToNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof IntTag || value instanceof ShortTag) return value.value;
  if (value && typeof value === 'object' && typeof value.value === 'number' && value.type !== undefined) {
    return value.value;
  }
  return null;
}

export function commandStateTagType(stateName, fallback = TAG.INT) {
  if (stateName === 'conditional_bit' || stateName === 'facing_direction') return fallback;
  return fallback;
}
