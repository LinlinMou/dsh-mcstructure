/**
 * Deep equality for NBT tags. Used to avoid dirtying a document when a generic
 * NBT edit would write the same value, preserving original bytes for that edit.
 */

import { TAG } from './nbt.js';

function arraysEqual(left, right) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function nbtTagsEqual(left, right) {
  if (left === right) return true;
  if (!left || !right || left.type !== right.type) return false;
  switch (left.type) {
    case TAG.BYTE:
    case TAG.SHORT:
    case TAG.INT:
    case TAG.LONG:
    case TAG.STRING:
      return left.value === right.value;
    case TAG.FLOAT:
    case TAG.DOUBLE:
      return Object.is(left.value, right.value) || (Number.isNaN(left.value) && Number.isNaN(right.value));
    case TAG.BYTE_ARRAY:
    case TAG.INT_ARRAY:
    case TAG.LONG_ARRAY:
      return arraysEqual(left.value, right.value);
    case TAG.LIST:
      if (left.elementType !== right.elementType || left.items.length !== right.items.length) return false;
      for (let i = 0; i < left.items.length; i++) {
        if (!nbtTagsEqual(left.items[i], right.items[i])) return false;
      }
      return true;
    case TAG.COMPOUND:
      if (left.entries.length !== right.entries.length) return false;
      for (let i = 0; i < left.entries.length; i++) {
        const a = left.entries[i];
        const b = right.entries[i];
        if (a.name !== b.name || !nbtTagsEqual(a.tag, b.tag)) return false;
      }
      return true;
    default:
      return false;
  }
}
