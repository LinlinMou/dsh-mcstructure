/**
 * JSON-safe views of NBT tags for the generic mcstructure_nbt tool.
 *
 * The full typed view preserves compound entry order and duplicate keys by
 * using entry arrays rather than JavaScript objects. Longs and non-finite
 * floats become strings because they are outside safe JSON values.
 */

import {
  ByteArrayTag,
  CompoundTag,
  DoubleTag,
  FloatTag,
  IntArrayTag,
  ListTag,
  LongArrayTag,
  LongTag,
  NbtTag,
  StringTag,
  TAG,
  nbtTypeName,
} from './nbt.js';
import { McstructureError } from './errors.js';

export function scalarJsonValue(tag) {
  switch (tag.type) {
    case TAG.BYTE:
    case TAG.SHORT:
    case TAG.INT:
      return tag.value;
    case TAG.LONG:
      return tag.value.toString();
    case TAG.FLOAT:
    case TAG.DOUBLE:
      if (Number.isNaN(tag.value)) return 'NaN';
      if (tag.value === Infinity) return 'Infinity';
      if (tag.value === -Infinity) return '-Infinity';
      return tag.value;
    case TAG.STRING:
      return tag.value;
    default:
      return null;
  }
}

function hasScalarValue(tag) {
  return tag.type === TAG.BYTE || tag.type === TAG.SHORT || tag.type === TAG.INT || tag.type === TAG.LONG
    || tag.type === TAG.FLOAT || tag.type === TAG.DOUBLE || tag.type === TAG.STRING;
}

export function typedJson(tag) {
  if (!(tag instanceof NbtTag)) {
    throw new McstructureError('typed NBT view requires an NBT tag', 'NBT_INVALID_TAG');
  }
  switch (tag.type) {
    case TAG.BYTE:
    case TAG.SHORT:
    case TAG.INT:
    case TAG.LONG:
    case TAG.FLOAT:
    case TAG.DOUBLE:
    case TAG.STRING:
      return { type: nbtTypeName(tag.type), value: scalarJsonValue(tag) };
    case TAG.BYTE_ARRAY:
      return { type: 'byteArray', count: tag.value.length, value: Array.from(tag.value) };
    case TAG.INT_ARRAY:
      return { type: 'intArray', count: tag.value.length, value: Array.from(tag.value) };
    case TAG.LONG_ARRAY:
      return { type: 'longArray', count: tag.value.length, value: Array.from(tag.value, (v) => v.toString()) };
    case TAG.LIST:
      return {
        type: 'list',
        elementType: nbtTypeName(tag.elementType),
        count: tag.items.length,
        value: tag.items.map(typedJson),
      };
    case TAG.COMPOUND:
      return {
        type: 'compound',
        count: tag.entries.length,
        value: tag.entries.map(({ name, tag: child }) => ({ name, value: typedJson(child) })),
      };
    default:
      throw new McstructureError(`unsupported NBT tag type ${tag.type}`, 'NBT_INVALID_TYPE');
  }
}

/**
 * Approximate the number of NBT nodes under a tag, capped early. This is used
 * to reject an accidental dump of a whole structure rather than rendering it.
 */
export function countNbtNodes(tag, limit = 5000) {
  let count = 0;
  const stack = [tag];
  while (stack.length > 0) {
    const current = stack.pop();
    count++;
    if (count > limit) return count;
    switch (current.type) {
      case TAG.COMPOUND:
        for (const entry of current.entries) stack.push(entry.tag);
        break;
      case TAG.LIST:
        for (const item of current.items) stack.push(item);
        break;
      case TAG.BYTE_ARRAY:
      case TAG.INT_ARRAY:
      case TAG.LONG_ARRAY:
        count += current.value.length;
        if (count > limit) return count;
        break;
      default:
        break;
    }
  }
  return count;
}

/**
 * Conservative output-size estimate for SNBT/typed rendering, capped early.
 * This protects against large arrays and large string payloads as well as deep
 * tag trees.
 */
export function estimateTagOutputSize(tag, limit = 250_000) {
  let size = 0;
  const stack = [tag];
  while (stack.length > 0) {
    const current = stack.pop();
    switch (current.type) {
      case TAG.COMPOUND:
        size += 4;
        for (const entry of current.entries) {
          size += Buffer.byteLength(entry.name, 'utf8') + 6;
          stack.push(entry.tag);
        }
        break;
      case TAG.LIST:
        size += 4;
        for (const item of current.items) stack.push(item);
        break;
      case TAG.BYTE_ARRAY:
        size += 8 + current.value.length * 4;
        break;
      case TAG.INT_ARRAY:
        size += 8 + current.value.length * 12;
        break;
      case TAG.LONG_ARRAY:
        size += 8 + current.value.length * 24;
        break;
      case TAG.STRING:
        size += Buffer.byteLength(current.value, 'utf8') + 4;
        break;
      case TAG.LONG:
        size += 22;
        break;
      case TAG.FLOAT:
      case TAG.DOUBLE:
        size += 16;
        break;
      default:
        size += 12;
        break;
    }
    if (size > limit) return size;
  }
  return size;
}

function previewString(value, stringLimit) {
  if (value.length <= stringLimit) return value;
  return `${value.slice(0, stringLimit)}…`;
}

/**
 * A compact structural preview: scalar values are shown, containers are
 * reduced to their kind and size.
 */
export function previewTag(tag, options = {}) {
  const stringLimit = options.stringLimit ?? 100;
  if (hasScalarValue(tag)) {
    const value = scalarJsonValue(tag);
    return {
      type: nbtTypeName(tag.type),
      value: typeof value === 'string' ? previewString(value, stringLimit) : value,
      ...(typeof value === 'string' && value.length > stringLimit ? { stringLength: value.length } : {}),
    };
  }
  if (tag instanceof ListTag) {
    return { type: 'list', elementType: nbtTypeName(tag.elementType), count: tag.items.length };
  }
  if (tag instanceof CompoundTag) {
    return { type: 'compound', count: tag.entries.length };
  }
  if (tag instanceof ByteArrayTag || tag instanceof IntArrayTag || tag instanceof LongArrayTag) {
    return { type: nbtTypeName(tag.type), count: tag.value.length };
  }
  return { type: nbtTypeName(tag.type) };
}

/**
 * A bounded description of a tag. `limit` caps schema children/element
 * previews for every list, array, and compound.
 */
export function summarizeTag(tag, options = {}) {
  const limit = Math.max(0, Math.trunc(options.limit ?? 50));
  const stringLimit = options.stringLimit ?? 100;
  if (hasScalarValue(tag)) {
    return {
      type: nbtTypeName(tag.type),
      ...previewTag(tag, { stringLimit }),
      ...(typeof scalarJsonValue(tag) === 'string' && scalarJsonValue(tag).length > stringLimit ? { stringLength: scalarJsonValue(tag).length } : {}),
    };
  }
  if (tag instanceof CompoundTag) {
    const shown = tag.entries.slice(0, limit);
    return {
      type: 'compound',
      count: tag.entries.length,
      entries: shown.map(({ name, tag: child }) => ({
        name,
        ...previewTag(child, { stringLimit }),
      })),
      truncated: tag.entries.length > shown.length,
    };
  }
  if (tag instanceof ListTag) {
    const shown = tag.items.slice(0, limit);
    return {
      type: 'list',
      elementType: nbtTypeName(tag.elementType),
      count: tag.items.length,
      preview: shown.map((item) => previewTag(item, { stringLimit })),
      truncated: tag.items.length > shown.length,
    };
  }
  if (tag instanceof ByteArrayTag || tag instanceof IntArrayTag || tag instanceof LongArrayTag) {
    const values = tag instanceof LongArrayTag ? Array.from(tag.value, (v) => v.toString()) : Array.from(tag.value);
    const shown = values.slice(0, limit);
    return {
      type: nbtTypeName(tag.type),
      count: values.length,
      preview: shown,
      truncated: values.length > shown.length,
    };
  }
  return { type: nbtTypeName(tag.type) };
}

export { nbtTypeName };
