/**
 * Whole-structure transforms: yaw rotation, mirroring, translation, and
 * cropping. Block layers, block_position_data keys, block-entity world
 * coordinates/orientations, and entity positions/rotations are kept in sync.
 *
 * Rotation is clockwise when viewed from above. Coordinate-grid reflection is
 * across the center of the structure's bounding box, matching how structure
 * blocks transform saved structures.
 */

import {
  ByteTag,
  CompoundTag,
  DoubleTag,
  FloatTag,
  IntTag,
  ListTag,
  LongTag,
  ShortTag,
  TAG,
} from './nbt.js';
import { McstructureError } from './errors.js';
import {
  blockCoords,
  blockIndex,
  getBlockPositionData,
  getEntitiesTag,
  getLayers,
  getLayerValues,
  getOrigin,
  getPaletteRoot,
  getSize,
  normalizeBox,
  replaceLayers,
  setOrigin,
  setSize,
} from './document.js';
import { createBlockView } from './blocks.js';
import { analyzePaletteStyle, resolveBlockSpec } from './palette.js';
import {
  assertTransform,
  transformBlockState,
  transformFacingDirectionNumber,
  transformLegacyDirectionNumber,
  transformYawDegrees,
} from './orientation.js';

const INT_MIN = -2147483648;
const INT_MAX = 2147483647;
const NUMERIC_TYPES = new Set([TAG.BYTE, TAG.SHORT, TAG.INT, TAG.LONG, TAG.FLOAT, TAG.DOUBLE]);

function assertDelta(delta) {
  if (!Array.isArray(delta) || delta.length !== 3 || !delta.every(Number.isInteger)) {
    throw new McstructureError('delta must be an array of three integers [dx, dy, dz]', 'MCSTRUCTURE_INVALID_TRANSFORM');
  }
  if (delta[0] === 0 && delta[1] === 0 && delta[2] === 0) return delta;
  return delta;
}

function roundOrigin(value) {
  const rounded = Math.round(value);
  return rounded === 0 ? 0 : rounded;
}

function assertBox(box, size) {
  const normalized = normalizeBox(box);
  for (const value of normalized) {
    if (!Number.isSafeInteger(value)) {
      throw new McstructureError('crop box must contain six integers', 'MCSTRUCTURE_INVALID_TRANSFORM');
    }
  }
  const [x1, y1, z1, x2, y2, z2] = normalized;
  if (x1 < 0 || y1 < 0 || z1 < 0 || x2 >= size[0] || y2 >= size[1] || z2 >= size[2]) {
    throw new McstructureError(
      `crop box ${JSON.stringify(box)} is outside structure bounds ${JSON.stringify(size)}`,
      'MCSTRUCTURE_INDEX_OUT_OF_RANGE',
    );
  }
  return normalized;
}

/** Local block-position mapping for yaw transforms. */
export function transformLocalBlockPosition(local, oldSize, transform) {
  const [x, y, z] = local;
  const [sx, , sz] = oldSize;
  if (transform.kind === 'mirror') {
    return transform.axis === 'x' ? [sx - 1 - x, y, z] : [x, y, sz - 1 - z];
  }
  switch (transform.degrees) {
    case 90: return [sz - 1 - z, y, x];
    case 180: return [sx - 1 - x, y, sz - 1 - z];
    case 270: return [z, y, sx - 1 - x];
    default: throw new McstructureError('rotation degrees must be 90, 180, or 270', 'MCSTRUCTURE_INVALID_TRANSFORM');
  }
}

/** Local continuous-point mapping for yaw transforms. */
export function transformLocalPoint(point, oldSize, transform) {
  return transformLocalBlockPosition(point, oldSize, transform);
}

export function rotatedSize(oldSize, transform) {
  if (transform.kind === 'rotate' && (transform.degrees === 90 || transform.degrees === 270)) {
    return [oldSize[2], oldSize[1], oldSize[0]];
  }
  return [...oldSize];
}

export function rotatedOrigin(oldOrigin, oldSize, transform) {
  if (transform.kind !== 'rotate' || transform.degrees === 180) return [...oldOrigin];
  const [sx, , sz] = oldSize;
  return [
    oldOrigin[0] + roundOrigin((sx - sz) / 2),
    oldOrigin[1],
    oldOrigin[2] + roundOrigin((sz - sx) / 2),
  ];
}

function worldPointToLocal(point, origin) {
  return [point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]];
}

function localPointToWorld(local, origin) {
  return [origin[0] + local[0], origin[1] + local[1], origin[2] + local[2]];
}

function transformWorldPoint(point, oldSize, oldOrigin, newOrigin, transform) {
  return localPointToWorld(transformLocalPoint(worldPointToLocal(point, oldOrigin), oldSize, transform), newOrigin);
}

function translateWorldPoint(point, delta) {
  return [point[0] + delta[0], point[1] + delta[1], point[2] + delta[2]];
}

function readPositionKey(key, oldSize, oldVolume) {
  if (!/^\d+$/.test(key)) {
    throw new McstructureError(
      `block_position_data key ${JSON.stringify(key)} is not a decimal block index; refusing a transform that would lose positional data`,
      'MCSTRUCTURE_INVALID_POSITION_KEY',
    );
  }
  const index = Number(key);
  if (!Number.isSafeInteger(index) || index < 0 || index >= oldVolume) {
    throw new McstructureError(
      `block_position_data key ${JSON.stringify(key)} is outside the old structure bounds; refusing to remap it`,
      'MCSTRUCTURE_POSITION_OUT_OF_RANGE',
    );
  }
  return index;
}

function updateIntegerTag(tag, value, warnings, label) {
  if (!(tag instanceof ByteTag || tag instanceof ShortTag || tag instanceof IntTag || tag instanceof LongTag)) {
    warnings.push(`${label} is not an integer tag; left unchanged`);
    return false;
  }
  if (tag instanceof ByteTag) {
    if (value < -128 || value > 127) {
      warnings.push(`${label} value ${value} does not fit in a byte; left unchanged`);
      return false;
    }
    tag.value = value;
    return true;
  }
  if (tag instanceof ShortTag) {
    if (value < -32768 || value > 32767) {
      warnings.push(`${label} value ${value} does not fit in a short; left unchanged`);
      return false;
    }
    tag.value = value;
    return true;
  }
  if (tag instanceof IntTag) {
    if (value < INT_MIN || value > INT_MAX) {
      warnings.push(`${label} value ${value} does not fit in an int; left unchanged`);
      return false;
    }
    tag.value = value;
    return true;
  }
  if (tag instanceof LongTag) {
    tag.value = BigInt(Math.trunc(value));
    return true;
  }
  return false;
}

function updateFloatTag(tag, value, warnings, label) {
  if (tag instanceof FloatTag || tag instanceof DoubleTag) {
    tag.value = value;
    return true;
  }
  warnings.push(`${label} is not a floating-point tag; left unchanged`);
  return false;
}

function readListNumbers(tag, minLength) {
  if (!(tag instanceof ListTag) || !NUMERIC_TYPES.has(tag.elementType) || tag.items.length < minLength) return null;
  const values = [];
  for (const item of tag.items) {
    if (item instanceof LongTag) {
      const bigint = typeof item.value === 'bigint' ? item.value : BigInt(item.value);
      if (bigint < BigInt(Number.MIN_SAFE_INTEGER) || bigint > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      values.push(Number(bigint));
    } else if (typeof item.value === 'number') {
      values.push(item.value);
    } else {
      return null;
    }
  }
  return { values, elementType: tag.elementType };
}

function writeListNumbers(compound, field, numbers, warnings, label) {
  const existing = compound.get(field);
  if (!(existing instanceof ListTag) || !NUMERIC_TYPES.has(existing.elementType) || existing.items.length !== numbers.length) {
    warnings.push(`${label} is not a homogeneous numeric list; left unchanged`);
    return false;
  }
  let type = existing.elementType;
  const allIntegers = numbers.every((v) => Number.isSafeInteger(v));
  if (type !== TAG.FLOAT && type !== TAG.DOUBLE) {
    if (!allIntegers) type = TAG.DOUBLE;
    else {
      let fits = true;
      for (const value of numbers) {
        if (type === TAG.BYTE && (value < -128 || value > 127)) fits = false;
        else if (type === TAG.SHORT && (value < -32768 || value > 32767)) fits = false;
        else if (type === TAG.INT && (value < INT_MIN || value > INT_MAX)) fits = false;
      }
      if (!fits) type = TAG.DOUBLE;
    }
  }
  const replacement = new ListTag(type);
  for (const value of numbers) {
    switch (type) {
      case TAG.BYTE: replacement.add(new ByteTag(value)); break;
      case TAG.SHORT: replacement.add(new ShortTag(value)); break;
      case TAG.INT: replacement.add(new IntTag(value)); break;
      case TAG.LONG: replacement.add(new LongTag(BigInt(value))); break;
      case TAG.FLOAT: replacement.add(new FloatTag(value)); break;
      case TAG.DOUBLE: replacement.add(new DoubleTag(value)); break;
      default: throw new McstructureError('unsupported numeric list type', 'MCSTRUCTURE_INVALID_TRANSFORM');
    }
  }
  compound.set(field, replacement);
  return true;
}

function shouldTransformBoundOrigin(entity) {
  const has = entity.get('hasBoundOrigin');
  if (has instanceof ByteTag || has instanceof ShortTag || has instanceof IntTag) {
    if (Boolean(has.value)) return true;
  }
  for (const key of ['boundX', 'boundY', 'boundZ']) {
    const tag = entity.get(key);
    if ((tag instanceof ByteTag || tag instanceof ShortTag || tag instanceof IntTag) && Boolean(tag.value)) return true;
  }
  return false;
}

function transformEntity(entity, context, warnings) {
  const identifier = entity.get('identifier')?.value ?? '(unknown)';
  const pos = readListNumbers(entity.get('Pos'), 3);
  if (pos) {
    const p = pos.values.slice(0, 3);
    let next;
    if (context.mode === 'translate') next = translateWorldPoint(p, context.delta);
    else next = transformWorldPoint(p, context.oldSize, context.oldOrigin, context.newOrigin, context.transform);
    const numbers = pos.values.slice();
    numbers[0] = next[0];
    numbers[1] = next[1];
    numbers[2] = next[2];
    writeListNumbers(entity, 'Pos', numbers, warnings, `entity ${identifier} Pos`);
  } else {
    warnings.push(`entity ${identifier} has no valid Pos list; position left unchanged`);
  }

  if (context.mode === 'rotate' || context.mode === 'mirror') {
    const rotation = readListNumbers(entity.get('Rotation'), 2);
    if (rotation) {
      const numbers = rotation.values.slice();
      numbers[0] = transformYawDegrees(numbers[0], context.transform);
      writeListNumbers(entity, 'Rotation', numbers, warnings, `entity ${identifier} Rotation`);
    } else {
      warnings.push(`entity ${identifier} has no valid Rotation list; rotation left unchanged`);
    }
  }

  if (shouldTransformBoundOrigin(entity)) {
    const tags = ['boundX', 'boundY', 'boundZ'].map((key) => entity.get(key));
    if (tags.every((tag) => tag instanceof ByteTag || tag instanceof ShortTag || tag instanceof IntTag)) {
      const old = tags.map((tag) => tag.value);
      let next;
      if (context.mode === 'translate') next = translateWorldPoint(old, context.delta);
      else next = transformWorldPoint(old, context.oldSize, context.oldOrigin, context.newOrigin, context.transform);
      for (let i = 0; i < 3; i++) tags[i].value = next[i];
    } else {
      warnings.push(`entity ${identifier} has a bound origin but incomplete boundX/Y/Z fields; left unchanged`);
    }
  }
}

function transformBlockEntityPosition(be, context, warnings, label) {
  const x = be.get('x');
  const y = be.get('y');
  const z = be.get('z');
  if (x === undefined && y === undefined && z === undefined) return;
  if (!(x instanceof IntTag) || !(y instanceof IntTag) || !(z instanceof IntTag)) {
    warnings.push(`${label} has x/y/z fields that are not all int; coordinates left unchanged`);
    return;
  }
  const old = [x.value, y.value, z.value];
  const next = context.mode === 'translate'
    ? translateWorldPoint(old, context.delta)
    : transformWorldPoint(old, context.oldSize, context.oldOrigin, context.newOrigin, context.transform);
  x.value = next[0];
  y.value = next[1];
  z.value = next[2];

  if (be.get('pairx') !== undefined || be.get('pairz') !== undefined) {
    const pairx = be.get('pairx');
    const pairz = be.get('pairz');
    if (pairx instanceof IntTag && pairz instanceof IntTag) {
      const pairOld = [pairx.value, 0, pairz.value];
      const pairNext = context.mode === 'translate'
        ? translateWorldPoint(pairOld, context.delta)
        : transformWorldPoint(pairOld, context.oldSize, context.oldOrigin, context.newOrigin, context.transform);
      pairx.value = pairNext[0];
      pairz.value = pairNext[2];
    } else {
      warnings.push(`${label} has pairx/pairz that are not both int; pair coordinates left unchanged`);
    }
  }
}

function transformBlockEntityOrientation(be, beId, context, warnings) {
  if (context.mode !== 'rotate' && context.mode !== 'mirror') return;
  const transform = context.transform;
  if (beId === 'ShulkerBox') {
    const facing = be.get('facing');
    if (facing instanceof ByteTag || facing instanceof ShortTag || facing instanceof IntTag) {
      try {
        const next = transformFacingDirectionNumber(facing.value, transform);
        updateIntegerTag(facing, next, warnings, 'ShulkerBox.facing');
      } catch (error) {
        if (!(error instanceof McstructureError) || error.code !== 'MCSTRUCTURE_UNKNOWN_ORIENTATION') throw error;
        warnings.push('ShulkerBox.facing has an unsupported value; left unchanged');
      }
    }
  } else if (beId === 'Bell') {
    const direction = be.get('Direction');
    if (direction instanceof ByteTag || direction instanceof ShortTag || direction instanceof IntTag) {
      try {
        const next = transformLegacyDirectionNumber(direction.value, transform);
        updateIntegerTag(direction, next, warnings, 'Bell.Direction');
      } catch (error) {
        if (!(error instanceof McstructureError) || error.code !== 'MCSTRUCTURE_UNKNOWN_ORIENTATION') throw error;
        warnings.push('Bell.Direction has an unsupported value; left unchanged');
      }
    }
  } else if (beId === 'Skull') {
    const rotation = be.get('Rotation');
    if (rotation instanceof FloatTag || rotation instanceof DoubleTag) {
      updateFloatTag(rotation, transformYawDegrees(rotation.value, transform), warnings, 'Skull.Rotation');
    }
  } else if ((beId === 'ItemFrame' || beId === 'GlowItemFrame') && transform.kind === 'mirror') {
    const itemRotation = be.get('ItemRotation');
    if (itemRotation instanceof FloatTag || itemRotation instanceof DoubleTag) {
      if (itemRotation.value !== 0) {
        warnings.push(`${beId}.ItemRotation was left unchanged by a mirror; verify the item's visual rotation`);
      }
    }
  } else if (beId === 'PistonArm') {
    for (const field of ['AttachedBlocks', 'BreakBlocks']) {
      const tag = be.get(field);
      if (tag instanceof ListTag && tag.items.length > 0) {
        warnings.push(`PistonArm.${field} position lists were left unchanged by the transform`);
      }
    }
  } else if (beId === 'StructureBlock') {
    const rotation = be.get('rotation');
    const mirror = be.get('mirror');
    if (rotation !== undefined || mirror !== undefined) {
      warnings.push('StructureBlock configuration fields rotation/mirror were left unchanged; only its position was transformed');
    }
  }
}

function createTransformContext(mode, transform, oldSize, oldOrigin, newOrigin, delta) {
  return { mode, transform, oldSize, oldOrigin, newOrigin, delta };
}

function transformBlockPositionData(doc, context, oldSize, newSize, warnings) {
  const bpd = getBlockPositionData(doc);
  if (!(bpd instanceof CompoundTag)) return { records: 0 };
  const oldVolume = oldSize[0] * oldSize[1] * oldSize[2];
  const newBpd = new CompoundTag();
  let records = 0;

  for (const { name: key, tag: entry } of bpd.entries) {
    const oldIndex = readPositionKey(key, oldSize, oldVolume);
    const oldLocal = blockCoords(oldIndex, oldSize);
    if (context.mode === 'crop') {
      const [x, y, z] = oldLocal;
      const { from } = context;
      if (x < from[0] || y < from[1] || z < from[2] || x > from[3] || y > from[4] || z > from[5]) continue;
    }
    if (!(entry instanceof CompoundTag)) {
      throw new McstructureError(
        `block_position_data entry ${key} is not a compound; refusing to transform it`,
        'MCSTRUCTURE_INVALID_POSITION_DATA',
      );
    }

    let newLocal;
    if (context.mode === 'crop') {
      newLocal = [oldLocal[0] - context.from[0], oldLocal[1] - context.from[1], oldLocal[2] - context.from[2]];
    } else if (context.mode === 'translate') {
      newLocal = oldLocal;
    } else {
      newLocal = transformLocalBlockPosition(oldLocal, oldSize, context.transform);
    }
    const newIndex = blockIndex(newLocal[0], newLocal[1], newLocal[2], newSize);

    const be = entry.get('block_entity_data');
    if (be instanceof CompoundTag) {
      const beId = be.get('id')?.value;
      const label = `block entity ${JSON.stringify(beId ?? '(no id)')} at ${JSON.stringify(oldLocal)}`;
      if (context.mode === 'translate') {
        transformBlockEntityPosition(be, context, warnings, label);
      } else if (context.mode === 'rotate' || context.mode === 'mirror') {
        transformBlockEntityPosition(be, context, warnings, label);
        transformBlockEntityOrientation(be, beId, context, warnings);
      }
    }
    newBpd.push(String(newIndex), entry);
    records++;
  }

  const paletteRoot = getPaletteRoot(doc);
  paletteRoot.set('block_position_data', newBpd);
  return { records, dropped: bpd.entries.length - records };
}

function transformEntities(doc, context, warnings, options) {
  const entities = getEntitiesTag(doc);
  let transformed = 0;
  let removed = 0;

  if (context.mode === 'crop') {
    if (options.cropEntities === false) return { transformed: 0, removed: 0 };
    const [x1, y1, z1, x2, y2, z2] = context.from;
    const kept = [];
    for (const entity of entities.items) {
      const pos = readListNumbers(entity.get('Pos'), 3);
      if (!pos) {
        const identifier = entity.get('identifier')?.value ?? '(unknown)';
        warnings.push(`entity ${identifier} has no valid Pos; it was kept by the crop`);
        kept.push(entity);
        continue;
      }
      const local = worldPointToLocal(pos.values.slice(0, 3), context.oldOrigin);
      if (local[0] >= x1 && local[0] < x2 + 1 && local[1] >= y1 && local[1] < y2 + 1 && local[2] >= z1 && local[2] < z2 + 1) {
        kept.push(entity);
      } else {
        removed++;
      }
    }
    if (removed > 0) entities.items = kept;
    return { transformed: 0, removed };
  }

  for (const entity of entities.items) {
    transformEntity(entity, context, warnings);
    transformed++;
  }
  return { transformed, removed: 0 };
}

function translateEntities(doc, delta, warnings) {
  const entities = getEntitiesTag(doc);
  for (const entity of entities.items) {
    const identifier = entity.get('identifier')?.value ?? '(unknown)';
    const pos = readListNumbers(entity.get('Pos'), 3);
    if (pos) {
      const numbers = pos.values.slice();
      numbers[0] += delta[0];
      numbers[1] += delta[1];
      numbers[2] += delta[2];
      writeListNumbers(entity, 'Pos', numbers, warnings, `entity ${identifier} Pos`);
    } else {
      warnings.push(`entity ${identifier} has no valid Pos list; position left unchanged`);
    }
    if (shouldTransformBoundOrigin(entity)) {
      const tags = ['boundX', 'boundY', 'boundZ'].map((key) => entity.get(key));
      if (tags.every((tag) => tag instanceof ByteTag || tag instanceof ShortTag || tag instanceof IntTag)) {
        for (let i = 0; i < 3; i++) tags[i].value += delta[i];
      } else {
        warnings.push(`entity ${identifier} has a bound origin but incomplete boundX/Y/Z fields; left unchanged`);
      }
    }
  }
  return entities.items.length;
}

function translateBlockPositionData(doc, delta, warnings) {
  const bpd = getBlockPositionData(doc);
  if (!(bpd instanceof CompoundTag)) return 0;
  let records = 0;
  for (const { name: key, tag: entry } of bpd.entries) {
    if (!(entry instanceof CompoundTag)) continue;
    const be = entry.get('block_entity_data');
    if (!(be instanceof CompoundTag)) continue;
    const x = be.get('x');
    const y = be.get('y');
    const z = be.get('z');
    if (x instanceof IntTag && y instanceof IntTag && z instanceof IntTag) {
      x.value += delta[0];
      y.value += delta[1];
      z.value += delta[2];
      const pairx = be.get('pairx');
      const pairz = be.get('pairz');
      if (pairx instanceof IntTag && pairz instanceof IntTag) {
        pairx.value += delta[0];
        pairz.value += delta[2];
      }
      records++;
    } else if (x !== undefined || y !== undefined || z !== undefined) {
      warnings.push(`block entity record ${key} has incomplete or non-int x/y/z; coordinates left unchanged`);
    }
    if (be.get('pairx') !== undefined || be.get('pairz') !== undefined) {
      // pairx/pairz was handled above when x/y/z existed; otherwise leave it.
    }
  }
  return records;
}

function transformLayersForYaw(view, oldLayerValues, oldSize, newSize, transform, paletteMap) {
  const oldVolume = oldSize[0] * oldSize[1] * oldSize[2];
  const newVolume = newSize[0] * newSize[1] * newSize[2];
  const newLayers = [];
  for (const values of oldLayerValues) {
    const out = new Int32Array(newVolume);
    out.fill(-1);
    let placed = 0;
    for (let index = 0; index < oldVolume; index++) {
      const oldValue = values[index];
      const source = oldValue === -1 ? -1 : paletteMap.get(oldValue);
      if (source === undefined) {
        throw new McstructureError(
          `block palette index ${oldValue} is not present in the old palette`,
          'MCSTRUCTURE_PALETTE_INDEX',
        );
      }
      const oldLocal = blockCoords(index, oldSize);
      const newLocal = transformLocalBlockPosition(oldLocal, oldSize, transform);
      out[blockIndex(newLocal[0], newLocal[1], newLocal[2], newSize)] = source;
      placed++;
    }
    if (placed !== newVolume) {
      throw new McstructureError('rotation/mirror placed an unexpected number of blocks', 'MCSTRUCTURE_INTERNAL');
    }
    newLayers.push(out);
  }
  return newLayers;
}

function transformLayersForCrop(view, oldLayerValues, oldSize, newSize, box) {
  const [x1, y1, z1, x2, y2, z2] = box;
  const newLayers = [];
  for (const values of oldLayerValues) {
    const out = new Int32Array(newSize[0] * newSize[1] * newSize[2]);
    out.fill(-1);
    let placed = 0;
    for (let x = x1; x <= x2; x++) {
      for (let y = y1; y <= y2; y++) {
        for (let z = z1; z <= z2; z++) {
          const oldIndex = blockIndex(x, y, z, oldSize);
          const newIndex = blockIndex(x - x1, y - y1, z - z1, newSize);
          out[newIndex] = values[oldIndex];
          placed++;
        }
      }
    }
    if (placed !== newSize[0] * newSize[1] * newSize[2]) {
      throw new McstructureError('crop placed an unexpected number of blocks', 'MCSTRUCTURE_INTERNAL');
    }
    newLayers.push(out);
  }
  return newLayers;
}

function collectUsedPaletteIndices(oldLayerValues, paletteLength) {
  const used = new Set();
  for (const values of oldLayerValues) {
    for (const value of values) {
      if (value === -1) continue;
      if (!Number.isInteger(value) || value < 0 || value >= paletteLength) {
        throw new McstructureError(`block layer contains invalid palette index ${value}`, 'MCSTRUCTURE_PALETTE_INDEX');
      }
      used.add(value);
    }
  }
  return used;
}

function validateLayerVectors(doc, view, oldVolume) {
  const oldLayerValues = view.layers.map((layer) => getLayerValues(layer));
  for (const values of oldLayerValues) {
    if (values.length !== oldVolume) {
      throw new McstructureError(
        `block_indices layer has ${values.length} entries but structure size implies ${oldVolume}`,
        'MCSTRUCTURE_INVALID_BLOCK_INDICES',
      );
    }
  }
  return oldLayerValues;
}

function transformPaletteForYaw(doc, view, oldLayerValues, transform, options, warnings) {
  const used = collectUsedPaletteIndices(oldLayerValues, view.palette.length);
  const style = analyzePaletteStyle(doc);
  const results = [];
  for (const index of [...used].sort((a, b) => a - b)) {
    const info = view.palette[index];
    if (!info) throw new McstructureError(`palette entry ${index} is missing`, 'MCSTRUCTURE_INVALID_PALETTE');
    let transformed;
    try {
      transformed = transformBlockState(info.name, info.states, transform, {
        unknownOrientation: options.unknownOrientation,
      });
    } catch (error) {
      if (error instanceof McstructureError && error.code === 'MCSTRUCTURE_UNKNOWN_ORIENTATION') {
        throw new McstructureError(
          `cannot transform palette entry ${index} (${info.name}): ${error.message}`,
          'MCSTRUCTURE_UNKNOWN_ORIENTATION',
        );
      }
      throw error;
    }
    warnings.push(...transformed.warnings);
    results.push({ index, info, states: transformed.states, changed: transformed.changed });
  }

  const paletteMap = new Map();
  let paletteEntriesAdded = 0;
  for (const result of results) {
    if (!result.changed) {
      paletteMap.set(result.index, result.index);
      continue;
    }
    const resolved = resolveBlockSpec(doc, { name: result.info.name, states: result.states }, { style, warnings });
    paletteMap.set(result.index, resolved.index);
    if (resolved.created) paletteEntriesAdded++;
  }
  return { paletteMap, paletteEntriesAdded };
}

export function translateStructure(doc, deltaValue, options = {}) {
  const delta = assertDelta(deltaValue);
  const warnings = [];
  const oldOrigin = getOrigin(doc);
  const oldSize = getSize(doc);
  if (delta[0] === 0 && delta[1] === 0 && delta[2] === 0) {
    return {
      kind: 'translate',
      delta,
      oldSize,
      newSize: oldSize,
      oldOrigin,
      newOrigin: oldOrigin,
      blocksMoved: 0,
      paletteEntriesAdded: 0,
      entitiesTransformed: 0,
      blockEntityRecords: 0,
      warnings,
    };
  }
  const newOrigin = translateWorldPoint(oldOrigin, delta);
  const entities = translateEntities(doc, delta, warnings);
  const records = translateBlockPositionData(doc, delta, warnings);
  setOrigin(doc, newOrigin);
  doc.markStructureDirty();
  return {
    kind: 'translate',
    delta,
    oldSize,
    newSize: oldSize,
    oldOrigin,
    newOrigin,
    blocksMoved: 0,
    paletteEntriesAdded: 0,
    entitiesTransformed: entities,
    blockEntityRecords: records,
    warnings,
  };
}

function applyYawTransform(doc, transform, options = {}) {
  assertTransform(transform);
  const warnings = [];
  const view = createBlockView(doc);
  const oldSize = view.size;
  const oldOrigin = getOrigin(doc);
  const oldVolume = oldSize[0] * oldSize[1] * oldSize[2];
  const newSize = rotatedSize(oldSize, transform);
  const newOrigin = rotatedOrigin(oldOrigin, oldSize, transform);
  const oldLayerValues = validateLayerVectors(doc, view, oldVolume);
  const palette = transformPaletteForYaw(doc, view, oldLayerValues, transform, options, warnings);
  const newLayers = transformLayersForYaw(view, oldLayerValues, oldSize, newSize, transform, palette.paletteMap);
  const context = createTransformContext(
    transform.kind === 'mirror' ? 'mirror' : 'rotate',
    transform,
    oldSize,
    oldOrigin,
    newOrigin,
    null,
  );
  const records = transformBlockPositionData(doc, context, oldSize, newSize, warnings);
  const entities = transformEntities(doc, context, warnings, options);
  replaceLayers(doc, newLayers);
  setSize(doc, newSize);
  setOrigin(doc, newOrigin);
  doc.markStructureDirty();
  return {
    kind: transform.kind,
    degrees: transform.kind === 'rotate' ? transform.degrees : undefined,
    axis: transform.kind === 'mirror' ? transform.axis : undefined,
    oldSize,
    newSize,
    oldOrigin,
    newOrigin,
    paletteEntriesAdded: palette.paletteEntriesAdded,
    blockEntityRecords: records.records,
    droppedBlockEntityRecords: records.dropped ?? 0,
    entitiesTransformed: entities.transformed,
    entitiesRemoved: entities.removed,
    warnings,
  };
}

export function rotateStructure(doc, degrees, options = {}) {
  if (![90, 180, 270].includes(degrees)) {
    throw new McstructureError('rotation degrees must be 90, 180, or 270', 'MCSTRUCTURE_INVALID_TRANSFORM');
  }
  return applyYawTransform(doc, { kind: 'rotate', degrees }, options);
}

export function mirrorStructure(doc, axis, options = {}) {
  if (axis !== 'x' && axis !== 'z') {
    throw new McstructureError('mirror axis must be x or z', 'MCSTRUCTURE_INVALID_TRANSFORM');
  }
  return applyYawTransform(doc, { kind: 'mirror', axis }, options);
}

export function cropStructure(doc, boxValue, options = {}) {
  const warnings = [];
  const oldSize = getSize(doc);
  const oldOrigin = getOrigin(doc);
  const oldVolume = oldSize[0] * oldSize[1] * oldSize[2];
  const box = assertBox(boxValue, oldSize);
  const [x1, y1, z1, x2, y2, z2] = box;
  const newSize = [x2 - x1 + 1, y2 - y1 + 1, z2 - z1 + 1];
  const newOrigin = [oldOrigin[0] + x1, oldOrigin[1] + y1, oldOrigin[2] + z1];
  const fullBox = x1 === 0 && y1 === 0 && z1 === 0 && x2 === oldSize[0] - 1 && y2 === oldSize[1] - 1 && z2 === oldSize[2] - 1;
  if (fullBox) {
    return {
      kind: 'crop',
      box,
      oldSize,
      newSize,
      oldOrigin,
      newOrigin,
      paletteEntriesAdded: 0,
      blocksRemoved: 0,
      blockEntityRecords: 0,
      entitiesTransformed: 0,
      entitiesRemoved: 0,
      warnings,
    };
  }
  const view = createBlockView(doc);
  const oldLayerValues = validateLayerVectors(doc, view, oldVolume);
  const newLayers = transformLayersForCrop(view, oldLayerValues, oldSize, newSize, box);
  const context = createTransformContext('crop', null, oldSize, oldOrigin, newOrigin, null);
  context.from = box;
  const records = transformBlockPositionData(doc, context, oldSize, newSize, warnings);
  const entities = transformEntities(doc, context, warnings, options);
  replaceLayers(doc, newLayers);
  setSize(doc, newSize);
  setOrigin(doc, newOrigin);
  doc.markStructureDirty();
  return {
    kind: 'crop',
    box,
    oldSize,
    newSize,
    oldOrigin,
    newOrigin,
    paletteEntriesAdded: 0,
    blocksRemoved: oldVolume - newSize[0] * newSize[1] * newSize[2],
    blockEntityRecords: records.records,
    droppedBlockEntityRecords: records.dropped ?? 0,
    entitiesTransformed: 0,
    entitiesRemoved: entities.removed,
    warnings,
  };
}

/** Exposed for tests and tooling that needs to validate a transform. */
export { assertTransform };
