/**
 * NBT path parsing and low-level path mutation.
 *
 * Syntax (nbtPath):
 *   $                         root
 *   structure.entities[0].Pos[1]
 *   structure.palette.default.block_position_data["10597"]
 *
 * Bare segments are separated by dots. A bracketed segment is either a
 * zero-based list index (`[0]`) or a quoted compound key (`["any key"]`).
 */

import {
  CompoundTag,
  ListTag,
  NbtTag,
  TAG,
  nbtTypeName,
} from './nbt.js';
import { NbtError } from './errors.js';

export function parseNbtPath(input) {
  if (typeof input !== 'string') throw new NbtError('NBT path must be a string', 'NBT_PATH_SYNTAX');
  const text = input.trim();
  if (text === '' || text === '$') return [];

  /** @type {{ kind: 'key', name: string } | { kind: 'index', index: number }[]} */
  const segments = [];
  let i = 0;
  if (text[i] === '$') i++;
  if (i === text.length) return segments;

  // A root marker may be followed by a dot or a bracket.
  if (text[i] === '.') {
    i++;
    if (i >= text.length) throw new NbtError('NBT path cannot end with "."', 'NBT_PATH_SYNTAX');
  }

  let expectSegment = true;
  while (i < text.length) {
    if (text[i] === '[') {
      const start = i;
      i++;
      while (i < text.length && /\s/.test(text[i])) i++;
      if (i >= text.length) throw new NbtError(`unterminated "[" in NBT path at character ${start}`, 'NBT_PATH_SYNTAX');
      const ch = text[i];
      if (ch === '"' || ch === "'") {
        const parsed = readQuoted(text, i);
        i = parsed.next;
        while (i < text.length && /\s/.test(text[i])) i++;
        if (text[i] !== ']') {
          throw new NbtError(`expected "]" after quoted key at character ${i}`, 'NBT_PATH_SYNTAX');
        }
        i++;
        segments.push({ kind: 'key', name: parsed.value });
      } else {
        const close = text.indexOf(']', i);
        if (close === -1) throw new NbtError(`unterminated "[" in NBT path at character ${start}`, 'NBT_PATH_SYNTAX');
        const body = text.slice(i, close).trim();
        if (!/^\d+$/.test(body)) {
          throw new NbtError(
            `invalid list index ${JSON.stringify(body)} in NBT path; quote string keys as ["key"]`,
            'NBT_PATH_SYNTAX',
          );
        }
        const index = Number(body);
        if (!Number.isSafeInteger(index)) {
          throw new NbtError(`list index ${body} is too large`, 'NBT_PATH_SYNTAX');
        }
        segments.push({ kind: 'index', index });
        i = close + 1;
      }
      expectSegment = false;
    } else if (text[i] === '.') {
      if (expectSegment) throw new NbtError(`unexpected "." at character ${i}`, 'NBT_PATH_SYNTAX');
      i++;
      if (i >= text.length) throw new NbtError('NBT path cannot end with "."', 'NBT_PATH_SYNTAX');
      expectSegment = true;
      continue;
    } else {
      if (!expectSegment) {
        throw new NbtError(`expected "." or "[" at character ${i}`, 'NBT_PATH_SYNTAX');
      }
      const start = i;
      while (i < text.length && text[i] !== '.' && text[i] !== '[') {
        if (/\s/.test(text[i])) {
          throw new NbtError(`whitespace is not allowed in a bare key at character ${i}`, 'NBT_PATH_SYNTAX');
        }
        if (text[i] === ']') throw new NbtError(`unexpected "]" at character ${i}`, 'NBT_PATH_SYNTAX');
        i++;
      }
      const name = text.slice(start, i);
      if (name === '') throw new NbtError(`empty key at character ${start}`, 'NBT_PATH_SYNTAX');
      segments.push({ kind: 'key', name });
      expectSegment = false;
    }

    if (i < text.length) {
      if (text[i] === '.') {
        i++;
        if (i >= text.length) throw new NbtError('NBT path cannot end with "."', 'NBT_PATH_SYNTAX');
        expectSegment = true;
      } else if (text[i] !== '[') {
        throw new NbtError(`expected "." or "[" at character ${i}`, 'NBT_PATH_SYNTAX');
      }
    }
  }
  return segments;
}

function readQuoted(text, start) {
  const quote = text[start];
  let i = start + 1;
  let out = '';
  while (i < text.length) {
    const ch = text[i++];
    if (ch === quote) return { value: out, next: i };
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    if (i >= text.length) break;
    const esc = text[i++];
    switch (esc) {
      case '\\': out += '\\'; break;
      case '"': out += '"'; break;
      case "'": out += "'"; break;
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'u': {
        const hex = text.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new NbtError(`invalid \\u escape in NBT path at character ${i}`, 'NBT_PATH_SYNTAX');
        }
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
        break;
      }
      default:
        throw new NbtError(`unknown escape \\${esc} in NBT path at character ${i - 1}`, 'NBT_PATH_SYNTAX');
    }
  }
  throw new NbtError(`unterminated quoted key in NBT path at character ${start}`, 'NBT_PATH_SYNTAX');
}

/** Render segments back to a readable path for diagnostics. */
export function formatNbtPath(segments) {
  let out = '';
  for (const segment of segments) {
    if (segment.kind === 'index') {
      out += `[${segment.index}]`;
    } else if (/^[A-Za-z0-9_+\-:]+$/.test(segment.name)) {
      out += out === '' ? segment.name : `.${segment.name}`;
    } else {
      out += `[${JSON.stringify(segment.name)}]`;
    }
  }
  return out || '$';
}

export function getNbtAt(root, segments) {
  let current = root;
  for (const segment of segments) {
    if (segment.kind === 'key') {
      if (!(current instanceof CompoundTag)) {
        throw new NbtError(
          `cannot select key ${JSON.stringify(segment.name)} from ${nbtTypeName(current?.type)}`,
          'NBT_PATH_TYPE',
        );
      }
      const next = current.get(segment.name);
      if (next === undefined) {
        throw new NbtError(`NBT path key ${JSON.stringify(segment.name)} was not found`, 'NBT_PATH_NOT_FOUND');
      }
      current = next;
    } else {
      if (!(current instanceof ListTag)) {
        throw new NbtError(
          `cannot select index ${segment.index} from ${nbtTypeName(current?.type)}`,
          'NBT_PATH_TYPE',
        );
      }
      if (segment.index < 0 || segment.index >= current.items.length) {
        throw new NbtError(`NBT path index ${segment.index} is out of range`, 'NBT_PATH_NOT_FOUND');
      }
      current = current.items[segment.index];
    }
  }
  return current;
}

/**
 * Set a value at a path below `root`. The root itself cannot be replaced here;
 * callers that need whole-document replacement should handle an empty path.
 */
export function setNbtAt(root, segments, tag) {
  if (!(tag instanceof NbtTag) || tag.type === TAG.END) {
    throw new NbtError('cannot set an empty or invalid NBT value', 'NBT_INVALID_TAG');
  }
  if (segments.length === 0) {
    throw new NbtError('cannot replace the NBT root through setNbtAt; use a document operation', 'NBT_PATH_ROOT');
  }
  const parent = getNbtAt(root, segments.slice(0, -1));
  const last = segments[segments.length - 1];
  if (last.kind === 'key') {
    if (!(parent instanceof CompoundTag)) {
      throw new NbtError(
        `cannot set key ${JSON.stringify(last.name)} on ${nbtTypeName(parent?.type)}`,
        'NBT_PATH_TYPE',
      );
    }
    parent.set(last.name, tag);
    return;
  }
  if (!(parent instanceof ListTag)) {
    throw new NbtError(`cannot set index ${last.index} on ${nbtTypeName(parent?.type)}`, 'NBT_PATH_TYPE');
  }
  if (last.index < 0) throw new NbtError('negative list indices are not supported', 'NBT_PATH_SYNTAX');
  if (last.index > parent.items.length) {
    throw new NbtError(
      `list index ${last.index} is beyond the end of a list with ${parent.items.length} items`,
      'NBT_PATH_NOT_FOUND',
    );
  }
  if (last.index === parent.items.length) {
    parent.add(tag);
    return;
  }
  if (parent.elementType !== TAG.END && tag.type !== parent.elementType) {
    throw new NbtError(
      `cannot replace a ${nbtTypeName(parent.elementType)} list item with ${nbtTypeName(tag.type)}`,
      'NBT_LIST_TYPE_MISMATCH',
    );
  }
  if (parent.elementType === TAG.END && parent.items.length === 0) parent.elementType = tag.type;
  parent.items[last.index] = tag;
}

export function deleteNbtAt(root, segments) {
  if (segments.length === 0) {
    throw new NbtError('cannot delete the NBT root through deleteNbtAt', 'NBT_PATH_ROOT');
  }
  const parent = getNbtAt(root, segments.slice(0, -1));
  const last = segments[segments.length - 1];
  if (last.kind === 'key') {
    if (!(parent instanceof CompoundTag)) {
      throw new NbtError(
        `cannot delete key ${JSON.stringify(last.name)} from ${nbtTypeName(parent?.type)}`,
        'NBT_PATH_TYPE',
      );
    }
    const removed = parent.remove(last.name);
    if (removed === 0) {
      throw new NbtError(`NBT path key ${JSON.stringify(last.name)} was not found`, 'NBT_PATH_NOT_FOUND');
    }
    return;
  }
  if (!(parent instanceof ListTag)) {
    throw new NbtError(`cannot delete index ${last.index} from ${nbtTypeName(parent?.type)}`, 'NBT_PATH_TYPE');
  }
  if (last.index < 0 || last.index >= parent.items.length) {
    throw new NbtError(`NBT path index ${last.index} is out of range`, 'NBT_PATH_NOT_FOUND');
  }
  parent.items.splice(last.index, 1);
}

export function pathStartsWith(segments, key) {
  return segments.length > 0 && segments[0].kind === 'key' && segments[0].name === key;
}
