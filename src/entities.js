/**
 * Entity list helpers for mcstructure documents.
 *
 * Structure entities store their Pos in absolute world coordinates and their
 * Rotation as [yaw, pitch]. The entity list has no local-position wrapper.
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
  StringTag,
  TAG,
} from './nbt.js';
import { McstructureError } from './errors.js';
import {
  getEntitiesTag,
  getOrigin,
} from './document.js';

const NUMERIC_TYPES = new Set([TAG.BYTE, TAG.SHORT, TAG.INT, TAG.LONG, TAG.FLOAT, TAG.DOUBLE]);

function numericValue(tag) {
  if (tag instanceof LongTag) {
    const bigint = typeof tag.value === 'bigint' ? tag.value : BigInt(tag.value);
    return bigint >= BigInt(Number.MIN_SAFE_INTEGER) && bigint <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(bigint)
      : null;
  }
  return typeof tag.value === 'number' ? tag.value : null;
}

export function readNumericList(tag, minLength = 1) {
  if (!(tag instanceof ListTag) || !NUMERIC_TYPES.has(tag.elementType) || tag.items.length < minLength) return null;
  const values = [];
  for (const item of tag.items) {
    const value = numericValue(item);
    if (value === null) return null;
    values.push(value);
  }
  return values;
}

export function readEntityPosition(entity) {
  const values = readNumericList(entity.get('Pos'), 3);
  return values ? values.slice(0, 3) : null;
}

export function readEntityRotation(entity) {
  const values = readNumericList(entity.get('Rotation'), 2);
  return values ? values.slice(0, 2) : null;
}

function makeNumericList(values, type) {
  const list = new ListTag(type);
  for (const value of values) {
    switch (type) {
      case TAG.BYTE: list.add(new ByteTag(value)); break;
      case TAG.SHORT: list.add(new ShortTag(value)); break;
      case TAG.INT: list.add(new IntTag(value)); break;
      case TAG.LONG: list.add(new LongTag(BigInt(value))); break;
      case TAG.FLOAT: list.add(new FloatTag(value)); break;
      case TAG.DOUBLE: list.add(new DoubleTag(value)); break;
      default: throw new McstructureError('unsupported numeric list type', 'MCSTRUCTURE_INVALID_ENTITY');
    }
  }
  return list;
}

function writeNumericListField(entity, field, values, fallbackType, warnings, label) {
  const existing = entity.get(field);
  let type = fallbackType;
  let previous = null;
  if (existing !== undefined) {
    if (!(existing instanceof ListTag) || !NUMERIC_TYPES.has(existing.elementType)) {
      warnings.push(`${label} is not a homogeneous numeric list; left unchanged`);
      return false;
    }
    previous = readNumericList(existing, values.length);
    if (previous === null) {
      warnings.push(`${label} contains values that cannot be read safely; left unchanged`);
      return false;
    }
    type = existing.elementType;
  }

  if (type !== TAG.FLOAT && type !== TAG.DOUBLE) {
    const allIntegers = values.every((v) => Number.isSafeInteger(v));
    if (!allIntegers) {
      type = TAG.DOUBLE;
    } else {
      let fits = true;
      for (const value of values) {
        if (type === TAG.BYTE && (value < -128 || value > 127)) fits = false;
        else if (type === TAG.SHORT && (value < -32768 || value > 32767)) fits = false;
        else if (type === TAG.INT && (value < -2147483648 || value > 2147483647)) fits = false;
      }
      if (!fits) type = TAG.DOUBLE;
    }
  }

  const replacement = makeNumericList(values, type);
  if (previous !== null && previous.length === values.length && previous.every((v, i) => v === values[i]) && existing.elementType === type) {
    return false;
  }
  entity.set(field, replacement);
  return true;
}

export function getEntityAt(doc, index) {
  const entities = getEntitiesTag(doc);
  if (!Number.isInteger(index) || index < 0 || index >= entities.items.length) {
    throw new McstructureError(
      `entity index ${index} is outside the entity list (0..${entities.items.length - 1})`,
      'MCSTRUCTURE_ENTITY_INDEX',
    );
  }
  return entities.items[index];
}

export function describeEntity(doc, entity, index, origin = getOrigin(doc)) {
  const warnings = [];
  const identifierTag = entity.get('identifier');
  const identifier = identifierTag instanceof StringTag ? identifierTag.value : null;
  if (!identifier) warnings.push('entity has no string identifier');

  const pos = readEntityPosition(entity);
  if (pos === null) warnings.push('entity has no valid Pos list');
  const localPos = pos === null ? null : [pos[0] - origin[0], pos[1] - origin[1], pos[2] - origin[2]];
  const rotation = readEntityRotation(entity);
  if (rotation === null) warnings.push('entity has no valid Rotation list');

  const uniqueIdTag = entity.get('UniqueID');
  const uniqueId = uniqueIdTag instanceof LongTag ? uniqueIdTag.value.toString() : null;
  const tags = [];
  const tagsTag = entity.get('Tags');
  if (tagsTag instanceof ListTag && tagsTag.elementType === TAG.STRING) {
    for (const tag of tagsTag.items) if (tag instanceof StringTag) tags.push(tag.value);
  }

  return {
    index,
    identifier,
    pos,
    localPos,
    localBlock: localPos === null ? null : localPos.map((value) => Math.floor(value)),
    rotation,
    uniqueId,
    tags,
    nbtPath: `structure.entities[${index}]`,
    warnings,
  };
}

// Kept as a small helper so describeEntity can tolerate an explicit origin
// value without mutating document state.
export function listEntities(doc, options = {}) {
  const entities = getEntitiesTag(doc);
  const origin = getOrigin(doc);
  const identifierFilter = typeof options.identifier === 'string' && options.identifier.trim() !== ''
    ? (options.identifier.includes(':') ? options.identifier.trim() : `minecraft:${options.identifier.trim()}`)
    : null;
  const all = [];
  for (let index = 0; index < entities.items.length; index++) {
    const summary = describeEntity(doc, entities.items[index], index, origin);
    if (identifierFilter !== null && summary.identifier !== identifierFilter) continue;
    all.push(summary);
  }
  const offset = Number.isSafeInteger(options.offset) && options.offset > 0 ? options.offset : 0;
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : 50;
  return {
    total: all.length,
    offset,
    limit,
    returned: Math.max(0, Math.min(limit, all.length - offset)),
    nextOffset: offset + Math.min(limit, Math.max(0, all.length - offset)) < all.length
      ? offset + Math.min(limit, Math.max(0, all.length - offset))
      : null,
    items: all.slice(offset, offset + limit),
    origin,
  };
}

export function setEntityPosition(doc, index, position) {
  if (!Array.isArray(position) || position.length !== 3 || !position.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    throw new McstructureError('entity position must be an array of three finite numbers [x, y, z]', 'MCSTRUCTURE_INVALID_ENTITY');
  }
  const entity = getEntityAt(doc, index);
  const warnings = [];
  const changed = writeNumericListField(entity, 'Pos', position, TAG.FLOAT, warnings, 'entity Pos');
  if (changed) doc.markStructureDirty();
  return { index, changed, pos: position, warnings };
}

export function setEntityRotation(doc, index, rotation) {
  if (!Array.isArray(rotation) || rotation.length !== 2 || !rotation.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    throw new McstructureError('entity rotation must be an array of two finite numbers [yaw, pitch]', 'MCSTRUCTURE_INVALID_ENTITY');
  }
  const entity = getEntityAt(doc, index);
  const existing = readNumericList(entity.get('Rotation'), 2);
  const warnings = [];
  const target = existing ? existing.slice() : [0, 0];
  target[0] = rotation[0];
  target[1] = rotation[1];
  const changed = writeNumericListField(entity, 'Rotation', target, TAG.FLOAT, warnings, 'entity Rotation');
  if (changed) doc.markStructureDirty();
  return { index, changed, rotation, warnings };
}

export function removeEntity(doc, index) {
  const entities = getEntitiesTag(doc);
  if (!Number.isInteger(index) || index < 0 || index >= entities.items.length) {
    throw new McstructureError(
      `entity index ${index} is outside the entity list (0..${entities.items.length - 1})`,
      'MCSTRUCTURE_ENTITY_INDEX',
    );
  }
  const [removed] = entities.items.splice(index, 1);
  doc.markStructureDirty();
  return { index, removedIdentifier: removed instanceof CompoundTag ? removed.get('identifier')?.value ?? null : null };
}
