import { deflateSync } from 'node:zlib';
import {
  ByteArrayTag,
  IntArrayTag,
  NbtFile,
  TAG,
  encodeNbt,
  makeCompound,
  makeInt,
  makeList,
} from '../src/nbt.js';

/**
 * Build a minimal empty structure. The fixture has two all-void layers and an
 * empty palette, which is valid in both format versions and gives tests a
 * deterministic base for block/command/entity edits.
 */
export function makeEmptyStructure({
  version = 1,
  size = [3, 4, 1],
  origin = [0, 64, 0],
  compressed = false,
} = {}) {
  if (version !== 1 && version !== 2) throw new Error('fixture version must be 1 or 2');
  if (compressed && version !== 2) throw new Error('compressed fixtures are v2 only');
  const volume = size[0] * size[1] * size[2];
  const layer = () => version === 1
    ? makeList(TAG.INT, Array.from({ length: volume }, () => makeInt(-1)))
    : new IntArrayTag(new Array(volume).fill(-1));
  const palette = makeCompound([
    ['block_palette', makeList(TAG.COMPOUND, [])],
    ['block_position_data', makeCompound()],
  ]);
  const structure = makeCompound([
    ['block_indices', version === 1
      ? makeList(TAG.LIST, [layer(), layer()])
      : makeList(TAG.INT_ARRAY, [layer(), layer()])],
    ['entities', makeList(TAG.COMPOUND, [])],
    ['palette', makeCompound([['default', palette]])],
  ]);

  if (compressed) {
    const inner = encodeNbt(new NbtFile(TAG.COMPOUND, '', structure));
    const payload = deflateSync(inner);
    const outer = makeCompound([
      ['compression', makeInt(1)],
      ['format_version', makeInt(2)],
      ['size', makeList(TAG.INT, size.map(makeInt))],
      ['structure', new ByteArrayTag(payload)],
      ['structure_world_origin', makeList(TAG.INT, origin.map(makeInt))],
    ]);
    return encodeNbt(new NbtFile(TAG.COMPOUND, '', outer));
  }

  const root = makeCompound([
    ['format_version', makeInt(version)],
    ['size', makeList(TAG.INT, size.map(makeInt))],
    ['structure', structure],
    ['structure_world_origin', makeList(TAG.INT, origin.map(makeInt))],
  ]);
  return encodeNbt(new NbtFile(TAG.COMPOUND, '', root));
}

export const entityListSnbt = '['
  + '{identifier:"minecraft:armor_stand",Pos:[1.5f,65.0f,2.5f],Rotation:[90.0f,0.0f],UniqueID:1L,Tags:["test"]},'
  + '{identifier:"minecraft:item",Pos:[2.5f,65.0f,1.5f],Rotation:[0.0f,0.0f],UniqueID:2L,Item:{id:"minecraft:stone",Count:1b}}'
  + ']';

export const chainOperations = [
  {
    type: 'set_block',
    at: [0, 0, 0],
    block: { name: 'minecraft:repeating_command_block', states: { conditional_bit: 0, facing_direction: 1 } },
  },
  {
    type: 'set_block',
    at: [0, 1, 0],
    block: { name: 'minecraft:chain_command_block', states: { conditional_bit: 0, facing_direction: 1 } },
  },
  {
    type: 'set_block',
    at: [0, 2, 0],
    block: { name: 'minecraft:chain_command_block', states: { conditional_bit: 0, facing_direction: 1 } },
  },
  {
    type: 'set_block',
    at: [2, 0, 0],
    block: { name: 'minecraft:impulse_command_block', states: { conditional_bit: 0, facing_direction: 1 } },
  },
  {
    type: 'set_block',
    at: [1, 0, 0],
    block: 'minecraft:stone',
  },
  {
    type: 'set_command_block',
    at: [0, 0, 0],
    updates: { command: 'say chain root', customName: 'Root' },
  },
  {
    type: 'set_command_block',
    at: [0, 1, 0],
    updates: { command: 'say chain second' },
  },
  {
    type: 'set_command_block',
    at: [0, 2, 0],
    updates: { command: 'say chain third' },
  },
  {
    type: 'set_command_block',
    at: [2, 0, 0],
    updates: { command: 'say standalone' },
  },
];
