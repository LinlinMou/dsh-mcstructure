/**
 * Command-block block-entity helpers.
 *
 * Command blocks store their program in block_position_data entries rather
 * than in the block palette. New command blocks clone a same-file template when
 * one exists so game-version-specific fields survive, then reset the state
 * that belongs to a fresh block.
 */

import {
  ByteTag,
  CompoundTag,
  IntTag,
  ListTag,
  LongTag,
  StringTag,
  TAG,
  cloneTag,
} from './nbt.js';
import {
  ensureBlockPositionData,
  getBlockPositionData,
  getOrigin,
  blockIndex,
  getSize,
} from './document.js';
import { commandBlockKind } from './command-blocks.js';
import { McstructureError } from './errors.js';

const COMMAND_BLOCK_ENTITY_VERSION = 44;

export function findCommandBlockTemplate(doc) {
  let bpd;
  try {
    bpd = getBlockPositionData(doc);
  } catch {
    return null;
  }
  if (!bpd) return null;
  for (const { tag } of bpd.entries) {
    if (!(tag instanceof CompoundTag)) continue;
    const be = tag.get('block_entity_data');
    if (!(be instanceof CompoundTag)) continue;
    const id = be.get('id');
    if (id instanceof StringTag && id.value === 'CommandBlock') {
      return be;
    }
    if (be.get('Command') instanceof StringTag && be.get('TickDelay') !== undefined) {
      return be;
    }
  }
  return null;
}

export function defaultCommandBlockEntity() {
  const be = new CompoundTag();
  be.set('Command', new StringTag(''));
  be.set('ExecuteOnFirstTick', new ByteTag(0));
  be.set('LPCommandMode', new IntTag(0));
  be.set('LPCondionalMode', new ByteTag(0));
  be.set('LPRedstoneMode', new ByteTag(0));
  be.set('LastExecution', new LongTag(0n));
  be.set('LastOutput', new StringTag(''));
  be.set('LastOutputParams', new ListTag(TAG.END, []));
  be.set('SuccessCount', new IntTag(0));
  be.set('TickDelay', new IntTag(0));
  be.set('TrackOutput', new ByteTag(0));
  be.set('Version', new IntTag(COMMAND_BLOCK_ENTITY_VERSION));
  be.set('auto', new ByteTag(1));
  be.set('conditionMet', new ByteTag(1));
  be.set('conditionalMode', new ByteTag(0));
  be.set('id', new StringTag('CommandBlock'));
  be.set('isMovable', new ByteTag(1));
  be.set('powered', new ByteTag(0));
  be.set('x', new IntTag(0));
  be.set('y', new IntTag(0));
  be.set('z', new IntTag(0));
  return be;
}

/**
 * Create a fresh command-block block_entity_data compound for a local block
 * position. The returned tag is not attached to the document.
 */
export function createCommandBlockEntity(doc, localPos, states, kind = 'impulse') {
  const world = worldPosition(doc, localPos);
  let be;
  const template = findCommandBlockTemplate(doc);
  if (template) {
    be = cloneTag(template);
    if (!(be instanceof CompoundTag)) be = defaultCommandBlockEntity();
    // A cloned template may contain stale user data. Reset everything that
    // belongs to a newly placed command block while retaining unknown fields
    // and the file's game-version field shapes.
    be.set('Command', makeStringLike(be.get('Command'), ''));
    be.remove('CustomName');
    be.set('ExecuteOnFirstTick', makeByteLike(be.get('ExecuteOnFirstTick'), kind === 'chain' ? 0 : 1));
    be.set('LPCommandMode', makeIntLike(be.get('LPCommandMode'), 0));
    be.set('LPCondionalMode', makeByteLike(be.get('LPCondionalMode'), 0));
    be.set('LPRedstoneMode', makeByteLike(be.get('LPRedstoneMode'), 0));
    be.set('LastExecution', makeLongLike(be.get('LastExecution'), 0n));
    be.set('LastOutput', makeStringLike(be.get('LastOutput'), ''));
    be.set('LastOutputParams', new ListTag(TAG.END, []));
    be.set('SuccessCount', makeIntLike(be.get('SuccessCount'), 0));
    be.set('TickDelay', makeIntLike(be.get('TickDelay'), 0));
    be.set('TrackOutput', makeByteLike(be.get('TrackOutput'), 0));
    if (!(be.get('Version') instanceof IntTag)) be.set('Version', new IntTag(COMMAND_BLOCK_ENTITY_VERSION));
    be.set('auto', makeByteLike(be.get('auto'), 1));
    be.set('conditionMet', makeByteLike(be.get('conditionMet'), 1));
    be.set('id', makeStringLike(be.get('id'), 'CommandBlock'));
    be.set('isMovable', makeByteLike(be.get('isMovable'), 1));
    be.set('powered', makeByteLike(be.get('powered'), 0));
  } else {
    be = defaultCommandBlockEntity();
    be.get('ExecuteOnFirstTick').value = kind === 'chain' ? 0 : 1;
  }
  be.set('x', new IntTag(world[0]));
  be.set('y', new IntTag(world[1]));
  be.set('z', new IntTag(world[2]));
  syncCommandBlockConditional(be, states);
  return be;
}

function worldPosition(doc, localPos) {
  const origin = getOrigin(doc);
  return [origin[0] + localPos[0], origin[1] + localPos[1], origin[2] + localPos[2]];
}

function makeStringLike(existing, value) {
  return existing instanceof StringTag ? new StringTag(value) : new StringTag(value);
}

function makeByteLike(existing, value) {
  return existing instanceof ByteTag ? new ByteTag(value) : new ByteTag(value);
}

function makeIntLike(existing, value) {
  return existing instanceof IntTag ? new IntTag(value) : new IntTag(value);
}

function makeLongLike(existing, value) {
  return existing instanceof LongTag ? new LongTag(value) : new LongTag(value);
}

export function readConditionalBit(states) {
  if (!states || typeof states !== 'object') return null;
  const value = states.conditional_bit;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value !== 0 ? 1 : 0;
  if (value && typeof value === 'object' && typeof value.value === 'number') return value.value !== 0 ? 1 : 0;
  return null;
}

/**
 * Keep the legacy block-entity mirror of conditional_bit in sync with the
 * block state after a command-specific or generic state edit.
 */
export function syncCommandBlockConditional(be, states) {
  const conditional = readConditionalBit(states);
  if (conditional === null) return false;
  const existing = be.get('conditionalMode');
  if (existing instanceof ByteTag) {
    if (existing.value === conditional) return false;
    existing.value = conditional;
    return true;
  }
  be.set('conditionalMode', new ByteTag(conditional));
  return true;
}

export function ensureCommandBlockEntity(doc, localPos, states, kind = 'impulse') {
  const size = getSize(doc);
  if (localPos[0] < 0 || localPos[1] < 0 || localPos[2] < 0 || localPos[0] >= size[0] || localPos[1] >= size[1] || localPos[2] >= size[2]) {
    throw new McstructureError('command block position is outside the structure', 'MCSTRUCTURE_INDEX_OUT_OF_RANGE');
  }
  const bpd = ensureBlockPositionData(doc);
  const key = String(blockIndex(localPos[0], localPos[1], localPos[2], size));
  let entry = bpd.get(key);
  if (!(entry instanceof CompoundTag)) {
    entry = new CompoundTag();
    bpd.set(key, entry);
  }
  const be = createCommandBlockEntity(doc, localPos, states, kind);
  entry.set('block_entity_data', be);
  doc.markStructureDirty();
  return be;
}
