/**
 * Typed little-endian NBT codec used by Bedrock .mcstructure files.
 *
 * The codec keeps the full tag type tree and compound entry order. Strings and
 * floating-point values retain their original payload bytes until their values
 * are explicitly replaced, so an untouched value re-encodes to identical bytes.
 */

import { NbtError } from './errors.js';

export const TAG = Object.freeze({
  END: 0,
  BYTE: 1,
  SHORT: 2,
  INT: 3,
  LONG: 4,
  FLOAT: 5,
  DOUBLE: 6,
  BYTE_ARRAY: 7,
  STRING: 8,
  LIST: 9,
  COMPOUND: 10,
  INT_ARRAY: 11,
  LONG_ARRAY: 12,
});

export const NBT_TYPE_NAMES = Object.freeze({
  0: 'end',
  1: 'byte',
  2: 'short',
  3: 'int',
  4: 'long',
  5: 'float',
  6: 'double',
  7: 'byteArray',
  8: 'string',
  9: 'list',
  10: 'compound',
  11: 'intArray',
  12: 'longArray',
});

export function nbtTypeName(type) {
  return NBT_TYPE_NAMES[type] ?? `unknown(${type})`;
}

const BYTE_MIN = -0x80;
const BYTE_MAX = 0x7f;
const SHORT_MIN = -0x8000;
const SHORT_MAX = 0x7fff;
const INT_MIN = -0x80000000;
const INT_MAX = 0x7fffffff;
const LONG_MIN = -(1n << 63n);
const LONG_MAX = (1n << 63n) - 1n;

function requireInteger(value, min, max, label) {
  const n = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new NbtError(`${label} must be an integer`, 'NBT_INVALID_VALUE');
  }
  if (n < min || n > max) {
    throw new NbtError(`${label} ${n} is outside [${min}, ${max}]`, 'NBT_RANGE');
  }
  return n;
}

function requireLong(value, label = 'long') {
  let v;
  if (typeof value === 'bigint') v = value;
  else if (typeof value === 'string' && /^[+-]?\d+$/.test(value)) v = BigInt(value);
  else if (typeof value === 'number' && Number.isSafeInteger(value)) v = BigInt(value);
  else throw new NbtError(`${label} must be a 64-bit integer`, 'NBT_INVALID_VALUE');
  if (v < LONG_MIN || v > LONG_MAX) {
    throw new NbtError(`${label} ${v} is outside the signed 64-bit range`, 'NBT_RANGE');
  }
  return v;
}

/** Base class for every NBT value node. */
export class NbtTag {
  constructor(type) {
    this.type = type;
  }
}

export class ByteTag extends NbtTag {
  #value;
  constructor(value) {
    super(TAG.BYTE);
    this.#value = requireInteger(value, BYTE_MIN, BYTE_MAX, 'byte');
  }
  get value() { return this.#value; }
  set value(v) { this.#value = requireInteger(v, BYTE_MIN, BYTE_MAX, 'byte'); }
}

export class ShortTag extends NbtTag {
  #value;
  constructor(value) {
    super(TAG.SHORT);
    this.#value = requireInteger(value, SHORT_MIN, SHORT_MAX, 'short');
  }
  get value() { return this.#value; }
  set value(v) { this.#value = requireInteger(v, SHORT_MIN, SHORT_MAX, 'short'); }
}

export class IntTag extends NbtTag {
  #value;
  constructor(value) {
    super(TAG.INT);
    this.#value = requireInteger(value, INT_MIN, INT_MAX, 'int');
  }
  get value() { return this.#value; }
  set value(v) { this.#value = requireInteger(v, INT_MIN, INT_MAX, 'int'); }
}

export class LongTag extends NbtTag {
  #value;
  constructor(value) {
    super(TAG.LONG);
    this.#value = requireLong(value);
  }
  get value() { return this.#value; }
  set value(v) { this.#value = requireLong(v); }
}

export class FloatTag extends NbtTag {
  #value;
  #raw;
  constructor(value, raw = null) {
    super(TAG.FLOAT);
    this.#value = Number(value);
    this.#raw = raw ? Buffer.from(raw) : null;
  }
  get value() { return this.#value; }
  set value(v) { this.#value = Number(v); this.#raw = null; }
  get raw() { return this.#raw; }
}

export class DoubleTag extends NbtTag {
  #value;
  #raw;
  constructor(value, raw = null) {
    super(TAG.DOUBLE);
    this.#value = Number(value);
    this.#raw = raw ? Buffer.from(raw) : null;
  }
  get value() { return this.#value; }
  set value(v) { this.#value = Number(v); this.#raw = null; }
  get raw() { return this.#raw; }
}

export class ByteArrayTag extends NbtTag {
  constructor(value = []) {
    super(TAG.BYTE_ARRAY);
    this.value = normalizeBytes(value);
  }
}

export class StringTag extends NbtTag {
  #value;
  #raw;
  constructor(value, raw = null) {
    super(TAG.STRING);
    this.#value = String(value);
    this.#raw = raw ? Buffer.from(raw) : null;
  }
  get value() { return this.#value; }
  set value(v) { this.#value = String(v); this.#raw = null; }
  get raw() { return this.#raw; }
}

export class ListTag extends NbtTag {
  constructor(elementType = TAG.END, items = []) {
    super(TAG.LIST);
    if (!Number.isInteger(elementType) || elementType < 0 || elementType > TAG.LONG_ARRAY) {
      throw new NbtError(`invalid list element type ${elementType}`, 'NBT_INVALID_TYPE');
    }
    this.elementType = elementType;
    this.items = [];
    for (const item of items) this.add(item);
  }

  get length() { return this.items.length; }

  add(item) {
    if (!(item instanceof NbtTag) || item.type === TAG.END) {
      throw new NbtError('NBT list items must be non-end tags', 'NBT_INVALID_LIST_ITEM');
    }
    if (this.items.length === 0 && this.elementType === TAG.END) {
      this.elementType = item.type;
    }
    if (item.type !== this.elementType) {
      throw new NbtError(
        `NBT list expects ${nbtTypeName(this.elementType)} items, got ${nbtTypeName(item.type)}`,
        'NBT_LIST_TYPE_MISMATCH',
      );
    }
    this.items.push(item);
    return item;
  }

  at(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.items.length) {
      throw new NbtError(`list index ${index} is out of range`, 'NBT_INDEX_OUT_OF_RANGE');
    }
    return this.items[index];
  }
}

export class CompoundTag extends NbtTag {
  constructor() {
    super(TAG.COMPOUND);
    /** @type {{ name: string, tag: NbtTag }[]} */
    this.entries = [];
    /** @type {Map<string, { name: string, tag: NbtTag }>} */
    this.index = new Map();
  }

  /** Append an entry without replacing an earlier same-named entry. Used by the parser. */
  push(name, tag) {
    if (!(tag instanceof NbtTag) || tag.type === TAG.END) {
      throw new NbtError(`cannot store an end tag under ${JSON.stringify(name)}`, 'NBT_INVALID_TAG');
    }
    const entry = { name, tag };
    this.entries.push(entry);
    this.index.set(name, entry);
    return entry;
  }

  /** Replace the last entry of the same name, or append a new entry. */
  set(name, tag) {
    if (!(tag instanceof NbtTag) || tag.type === TAG.END) {
      throw new NbtError(`cannot store an end tag under ${JSON.stringify(name)}`, 'NBT_INVALID_TAG');
    }
    const existing = this.index.get(name);
    if (existing) {
      existing.tag = tag;
      return existing;
    }
    return this.push(name, tag);
  }

  get(name) {
    return this.index.get(name)?.tag;
  }

  getEntry(name) {
    return this.index.get(name);
  }

  has(name) {
    return this.index.has(name);
  }

  keys() {
    return [...this.index.keys()];
  }

  get size() {
    return this.entries.length;
  }

  /** Remove every entry with this name. Returns the number removed. */
  remove(name) {
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => entry.name !== name);
    this.index = new Map();
    for (const entry of this.entries) this.index.set(entry.name, entry);
    return before - this.entries.length;
  }
}

export class IntArrayTag extends NbtTag {
  constructor(value = []) {
    super(TAG.INT_ARRAY);
    if (value instanceof Int32Array) {
      this.value = value;
    } else {
      const arr = new Int32Array(value.length);
      for (let i = 0; i < value.length; i++) arr[i] = requireInteger(value[i], INT_MIN, INT_MAX, 'intArray item');
      this.value = arr;
    }
  }
}

export class LongArrayTag extends NbtTag {
  constructor(value = []) {
    super(TAG.LONG_ARRAY);
    if (value instanceof BigInt64Array) {
      this.value = value;
    } else {
      const arr = new BigInt64Array(value.length);
      for (let i = 0; i < value.length; i++) arr[i] = requireLong(value[i], 'longArray item');
      this.value = arr;
    }
  }
}

function normalizeBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) {
    const out = Buffer.allocUnsafe(value.length);
    for (let i = 0; i < value.length; i++) {
      out[i] = requireInteger(value[i], BYTE_MIN, BYTE_MAX, 'byteArray item') & 0xff;
    }
    return out;
  }
  throw new NbtError('byteArray value must be an array or Uint8Array', 'NBT_INVALID_VALUE');
}

export class NbtFile {
  #name;
  #nameBytes;
  constructor(type, name, tag, options = {}) {
    if (!(tag instanceof NbtTag)) throw new NbtError('NBT root tag is missing', 'NBT_INVALID_ROOT');
    this.type = type;
    this.#name = String(name ?? '');
    this.#nameBytes = options.nameBytes ? Buffer.from(options.nameBytes) : null;
    this.tag = tag;
    this.consumed = options.consumed ?? null;
  }
  get name() { return this.#name; }
  set name(v) { this.#name = String(v); this.#nameBytes = null; }
  get nameBytes() { return this.#nameBytes; }
  set nameBytes(v) { this.#nameBytes = v ? Buffer.from(v) : null; }
}

export function makeByte(value) { return new ByteTag(value); }
export function makeShort(value) { return new ShortTag(value); }
export function makeInt(value) { return new IntTag(value); }
export function makeLong(value) { return new LongTag(value); }
export function makeFloat(value) { return new FloatTag(value); }
export function makeDouble(value) { return new DoubleTag(value); }
export function makeString(value) { return new StringTag(value); }
export function makeByteArray(value) { return new ByteArrayTag(value); }
export function makeIntArray(value) { return new IntArrayTag(value); }
export function makeLongArray(value) { return new LongArrayTag(value); }
export function makeList(elementType = TAG.END, items = []) { return new ListTag(elementType, items); }
export function makeCompound(entries = []) {
  const c = new CompoundTag();
  for (const entry of entries) {
    if (Array.isArray(entry)) c.push(String(entry[0]), entry[1]);
    else c.push(String(entry.name), entry.tag);
  }
  return c;
}

/**
 * Read an NBT document and return its root metadata and typed tag tree.
 * `consumed` is the offset immediately after the root value.
 */
export function parseNbt(input, options = {}) {
  const parser = new Parser(toBuffer(input), options);
  const file = parser.parseRoot();
  if (options.allowTrailing !== true && parser.offset !== parser.buffer.length) {
    throw new NbtError(
      `trailing data after NBT root at byte ${parser.offset}`,
      'NBT_TRAILING_DATA',
    );
  }
  if (file.tag.type === TAG.END) throw new NbtError('NBT root cannot be TAG_End', 'NBT_INVALID_ROOT');
  return file;
}

/**
 * Parse a compound payload (entries up to the end marker) without a root type/name.
 * Useful for the zlib-compressed `structure` payload used by format_version 2.
 */
export function parseNbtCompoundPayload(input, options = {}) {
  const parser = new Parser(toBuffer(input), options);
  const tag = parser.readCompound(0);
  if (options.allowTrailing !== true && parser.offset !== parser.buffer.length) {
    throw new NbtError(
      `trailing data after compound payload at byte ${parser.offset}`,
      'NBT_TRAILING_DATA',
    );
  }
  return { tag, consumed: parser.offset };
}

/**
 * Parse one payload of the given type at offset 0 (no root type or name).
 */
export function parseNbtPayload(input, type = TAG.COMPOUND, options = {}) {
  const parser = new Parser(toBuffer(input), options);
  const tag = parser.readPayload(type, 0);
  if (options.allowTrailing !== true && parser.offset !== parser.buffer.length) {
    throw new NbtError(
      `trailing data after NBT payload at byte ${parser.offset}`,
      'NBT_TRAILING_DATA',
    );
  }
  return { tag, consumed: parser.offset };
}

/**
 * Encode a complete NBT document, including the root type byte and name.
 */
export function encodeNbt(file) {
  if (!(file instanceof NbtFile)) throw new NbtError('encodeNbt expects an NbtFile', 'NBT_INVALID_ROOT');
  if (!(file.tag instanceof NbtTag) || file.tag.type === TAG.END) {
    throw new NbtError('NBT root tag is missing or invalid', 'NBT_INVALID_ROOT');
  }
  const w = new Writer();
  w.writeU8(file.type);
  writeName(w, file.name, file.nameBytes);
  writePayload(w, file.tag);
  return w.finish();
}

/**
 * Encode only a compound payload (no TAG_Compound type byte and no root name).
 */
export function encodeNbtCompoundPayload(tag) {
  if (!(tag instanceof CompoundTag)) {
    throw new NbtError('encodeNbtCompoundPayload expects a compound tag', 'NBT_INVALID_TYPE');
  }
  const w = new Writer();
  writePayload(w, tag);
  return w.finish();
}

/**
 * Deep-clone an NBT value while preserving raw string/float payload bytes.
 */
export function cloneTag(tag) {
  if (!(tag instanceof NbtTag)) throw new NbtError('cloneTag expects a tag', 'NBT_INVALID_TAG');
  switch (tag.type) {
    case TAG.BYTE: return new ByteTag(tag.value);
    case TAG.SHORT: return new ShortTag(tag.value);
    case TAG.INT: return new IntTag(tag.value);
    case TAG.LONG: return new LongTag(tag.value);
    case TAG.FLOAT: return new FloatTag(tag.value, tag.raw);
    case TAG.DOUBLE: return new DoubleTag(tag.value, tag.raw);
    case TAG.BYTE_ARRAY: return new ByteArrayTag(Buffer.from(tag.value));
    case TAG.STRING: return new StringTag(tag.value, tag.raw);
    case TAG.LIST: {
      const list = new ListTag(tag.elementType);
      for (const item of tag.items) list.add(cloneTag(item));
      return list;
    }
    case TAG.COMPOUND: {
      const c = new CompoundTag();
      for (const entry of tag.entries) c.push(entry.name, cloneTag(entry.tag));
      return c;
    }
    case TAG.INT_ARRAY: return new IntArrayTag(new Int32Array(tag.value));
    case TAG.LONG_ARRAY: return new LongArrayTag(new BigInt64Array(tag.value));
    default:
      throw new NbtError(`cannot clone unsupported tag type ${nbtTypeName(tag.type)}`, 'NBT_INVALID_TYPE');
  }
}

export function integerTag(value, type = TAG.INT) {
  switch (type) {
    case TAG.BYTE: return new ByteTag(value);
    case TAG.SHORT: return new ShortTag(value);
    case TAG.INT: return new IntTag(value);
    case TAG.LONG: return new LongTag(value);
    default:
      throw new NbtError(`tag type ${nbtTypeName(type)} is not an integer type`, 'NBT_INVALID_TYPE');
  }
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  throw new NbtError('NBT input must be a Buffer, Uint8Array or ArrayBuffer', 'NBT_INVALID_INPUT');
}

class Parser {
  constructor(buffer, options) {
    this.buffer = buffer;
    this.offset = 0;
    this.maxDepth = options.maxDepth ?? 256;
    this.maxListLength = options.maxListLength ?? 16_777_216;
    this.maxArrayLength = options.maxArrayLength ?? 64_000_000;
  }

  ensure(n) {
    if (n < 0 || this.offset + n > this.buffer.length) {
      throw new NbtError(`unexpected end of NBT data at byte ${this.offset}`, 'NBT_EOF');
    }
  }

  readU8() {
    this.ensure(1);
    return this.buffer[this.offset++];
  }

  readI16() {
    this.ensure(2);
    const v = this.buffer.readInt16LE(this.offset);
    this.offset += 2;
    return v;
  }

  readI32() {
    this.ensure(4);
    const v = this.buffer.readInt32LE(this.offset);
    this.offset += 4;
    return v;
  }

  readI64() {
    this.ensure(8);
    const v = this.buffer.readBigInt64LE(this.offset);
    this.offset += 8;
    return v;
  }

  readF32Raw() {
    this.ensure(4);
    const raw = this.buffer.subarray(this.offset, this.offset + 4);
    const value = this.buffer.readFloatLE(this.offset);
    this.offset += 4;
    return { value, raw };
  }

  readF64Raw() {
    this.ensure(8);
    const raw = this.buffer.subarray(this.offset, this.offset + 8);
    const value = this.buffer.readDoubleLE(this.offset);
    this.offset += 8;
    return { value, raw };
  }

  readStringRaw() {
    const length = this.readU16();
    this.ensure(length);
    const raw = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return raw;
  }

  readU16() {
    this.ensure(2);
    const v = this.buffer.readUInt16LE(this.offset);
    this.offset += 2;
    return v;
  }

  readString() {
    return this.readStringRaw().toString('utf8');
  }

  parseRoot() {
    const type = this.readU8();
    if (type === TAG.END || type > TAG.LONG_ARRAY) {
      throw new NbtError(`invalid root tag type ${type}`, 'NBT_INVALID_TYPE');
    }
    const nameBytes = this.readStringRaw();
    const name = nameBytes.toString('utf8');
    const tag = this.readPayload(type, 0);
    return new NbtFile(type, name, tag, { nameBytes, consumed: this.offset });
  }

  readPayload(type, depth) {
    if (depth > this.maxDepth) {
      throw new NbtError(`NBT nesting exceeds ${this.maxDepth} levels`, 'NBT_DEPTH');
    }
    switch (type) {
      case TAG.BYTE: {
        this.ensure(1);
        return new ByteTag(this.buffer.readInt8(this.offset++));
      }
      case TAG.SHORT: {
        this.ensure(2);
        const v = this.buffer.readInt16LE(this.offset);
        this.offset += 2;
        return new ShortTag(v);
      }
      case TAG.INT:
        return new IntTag(this.readI32());
      case TAG.LONG:
        return new LongTag(this.readI64());
      case TAG.FLOAT: {
        const { value, raw } = this.readF32Raw();
        return new FloatTag(value, raw);
      }
      case TAG.DOUBLE: {
        const { value, raw } = this.readF64Raw();
        return new DoubleTag(value, raw);
      }
      case TAG.BYTE_ARRAY: {
        const length = this.readI32();
        if (length < 0) throw new NbtError('negative byte array length', 'NBT_INVALID_LENGTH');
        if (length > this.maxArrayLength) throw new NbtError('byte array is too large', 'NBT_TOO_LARGE');
        this.ensure(length);
        const raw = this.buffer.subarray(this.offset, this.offset + length);
        this.offset += length;
        return new ByteArrayTag(raw);
      }
      case TAG.STRING: {
        const raw = this.readStringRaw();
        return new StringTag(raw.toString('utf8'), raw);
      }
      case TAG.LIST:
        return this.readList(depth);
      case TAG.COMPOUND:
        return this.readCompound(depth);
      case TAG.INT_ARRAY: {
        const length = this.readI32();
        if (length < 0) throw new NbtError('negative int array length', 'NBT_INVALID_LENGTH');
        if (length > this.maxArrayLength) throw new NbtError('int array is too large', 'NBT_TOO_LARGE');
        this.ensure(length * 4);
        const arr = new Int32Array(length);
        for (let i = 0; i < length; i++) {
          arr[i] = this.buffer.readInt32LE(this.offset);
          this.offset += 4;
        }
        return new IntArrayTag(arr);
      }
      case TAG.LONG_ARRAY: {
        const length = this.readI32();
        if (length < 0) throw new NbtError('negative long array length', 'NBT_INVALID_LENGTH');
        if (length > this.maxArrayLength) throw new NbtError('long array is too large', 'NBT_TOO_LARGE');
        this.ensure(length * 8);
        const arr = new BigInt64Array(length);
        for (let i = 0; i < length; i++) {
          arr[i] = this.buffer.readBigInt64LE(this.offset);
          this.offset += 8;
        }
        return new LongArrayTag(arr);
      }
      default:
        throw new NbtError(`unsupported NBT tag type ${type} at byte ${this.offset}`, 'NBT_INVALID_TYPE');
    }
  }

  readList(depth) {
    const elementType = this.readU8();
    const length = this.readI32();
    if (elementType > TAG.LONG_ARRAY) {
      throw new NbtError(`invalid list element type ${elementType}`, 'NBT_INVALID_TYPE');
    }
    if (length < 0) throw new NbtError('negative list length', 'NBT_INVALID_LENGTH');
    if (length > this.maxListLength) throw new NbtError('NBT list is too large', 'NBT_TOO_LARGE');
    if (elementType === TAG.END && length > 0) {
      throw new NbtError('a non-empty list cannot have TAG_End elements', 'NBT_INVALID_TYPE');
    }
    // Every element consumes at least this many bytes. This prevents a tiny
    // file from requesting an enormous allocation.
    const minBytes = MIN_ELEMENT_BYTES[elementType] ?? 1;
    this.ensure(length * minBytes);
    const items = [];
    for (let i = 0; i < length; i++) items.push(this.readPayload(elementType, depth + 1));
    return new ListTag(elementType, items);
  }

  readCompound(depth) {
    const compound = new CompoundTag();
    for (;;) {
      const type = this.readU8();
      if (type === TAG.END) return compound;
      if (type > TAG.LONG_ARRAY) {
        throw new NbtError(`invalid tag type ${type} in compound at byte ${this.offset - 1}`, 'NBT_INVALID_TYPE');
      }
      const name = this.readString();
      const tag = this.readPayload(type, depth + 1);
      if (compound.entries.length >= this.maxListLength) {
        throw new NbtError('NBT compound has too many entries', 'NBT_TOO_LARGE');
      }
      compound.push(name, tag);
    }
  }
}

const MIN_ELEMENT_BYTES = {
  [TAG.BYTE]: 1,
  [TAG.SHORT]: 2,
  [TAG.INT]: 4,
  [TAG.LONG]: 8,
  [TAG.FLOAT]: 4,
  [TAG.DOUBLE]: 8,
  [TAG.BYTE_ARRAY]: 4,
  [TAG.STRING]: 2,
  [TAG.LIST]: 5,
  [TAG.COMPOUND]: 1,
  [TAG.INT_ARRAY]: 4,
  [TAG.LONG_ARRAY]: 8,
};

function writeName(w, name, nameBytes) {
  if (nameBytes) {
    if (nameBytes.length > 0xffff) throw new NbtError('NBT root name is too long', 'NBT_STRING_TOO_LONG');
    w.writeU16(nameBytes.length);
    w.writeBuffer(nameBytes);
    return;
  }
  writeStringUtf8(w, name);
}

function writeStringUtf8(w, string) {
  const bytes = Buffer.from(String(string), 'utf8');
  if (bytes.length > 0xffff) {
    throw new NbtError('NBT string is longer than 65535 UTF-8 bytes', 'NBT_STRING_TOO_LONG');
  }
  w.writeU16(bytes.length);
  w.writeBuffer(bytes);
}

function writeStringTag(w, tag) {
  if (tag.raw) {
    if (tag.raw.length > 0xffff) {
      throw new NbtError('NBT string is longer than 65535 UTF-8 bytes', 'NBT_STRING_TOO_LONG');
    }
    w.writeU16(tag.raw.length);
    w.writeBuffer(tag.raw);
  } else {
    writeStringUtf8(w, tag.value);
  }
}

function writePayload(w, tag) {
  if (!(tag instanceof NbtTag)) throw new NbtError('expected an NBT tag', 'NBT_INVALID_TAG');
  switch (tag.type) {
    case TAG.BYTE:
      w.writeI8(tag.value);
      break;
    case TAG.SHORT:
      w.writeI16(tag.value);
      break;
    case TAG.INT:
      w.writeI32(tag.value);
      break;
    case TAG.LONG:
      w.writeI64(tag.value);
      break;
    case TAG.FLOAT:
      if (tag.raw && tag.raw.length === 4) w.writeBuffer(tag.raw);
      else w.writeF32(tag.value);
      break;
    case TAG.DOUBLE:
      if (tag.raw && tag.raw.length === 8) w.writeBuffer(tag.raw);
      else w.writeF64(tag.value);
      break;
    case TAG.BYTE_ARRAY:
      w.writeI32(tag.value.length);
      w.writeBuffer(tag.value);
      break;
    case TAG.STRING:
      writeStringTag(w, tag);
      break;
    case TAG.LIST: {
      if (tag.items.length > 0x7fffffff) throw new NbtError('NBT list is too long', 'NBT_TOO_LARGE');
      w.writeU8(tag.elementType);
      w.writeI32(tag.items.length);
      for (const item of tag.items) {
        if (item.type !== tag.elementType) {
          throw new NbtError(
            `NBT list element type mismatch: expected ${nbtTypeName(tag.elementType)}, got ${nbtTypeName(item.type)}`,
            'NBT_LIST_TYPE_MISMATCH',
          );
        }
        writePayload(w, item);
      }
      break;
    }
    case TAG.COMPOUND: {
      for (const entry of tag.entries) {
        w.writeU8(entry.tag.type);
        writeStringUtf8(w, entry.name);
        writePayload(w, entry.tag);
      }
      w.writeU8(TAG.END);
      break;
    }
    case TAG.INT_ARRAY: {
      if (tag.value.length > 0x7fffffff) throw new NbtError('int array is too long', 'NBT_TOO_LARGE');
      w.writeI32(tag.value.length);
      for (let i = 0; i < tag.value.length; i++) w.writeI32(tag.value[i]);
      break;
    }
    case TAG.LONG_ARRAY: {
      if (tag.value.length > 0x7fffffff) throw new NbtError('long array is too long', 'NBT_TOO_LARGE');
      w.writeI32(tag.value.length);
      for (let i = 0; i < tag.value.length; i++) w.writeI64(tag.value[i]);
      break;
    }
    default:
      throw new NbtError(`cannot encode tag type ${nbtTypeName(tag.type)}`, 'NBT_INVALID_TYPE');
  }
}

class Writer {
  constructor(chunkSize = 64 * 1024) {
    this.chunkSize = chunkSize;
    this.chunks = [];
    this.buf = Buffer.allocUnsafe(chunkSize);
    this.offset = 0;
  }

  flush() {
    if (this.offset > 0) {
      this.chunks.push(this.buf.subarray(0, this.offset));
      this.buf = Buffer.allocUnsafe(this.chunkSize);
      this.offset = 0;
    }
  }

  ensure(size) {
    if (this.offset + size > this.buf.length) this.flush();
  }

  writeU8(v) {
    this.ensure(1);
    this.buf[this.offset++] = v & 0xff;
  }

  writeI8(v) {
    this.ensure(1);
    this.buf.writeInt8(v, this.offset);
    this.offset += 1;
  }

  writeU16(v) {
    this.ensure(2);
    this.buf.writeUInt16LE(v, this.offset);
    this.offset += 2;
  }

  writeI16(v) {
    this.ensure(2);
    this.buf.writeInt16LE(v, this.offset);
    this.offset += 2;
  }

  writeI32(v) {
    this.ensure(4);
    this.buf.writeInt32LE(v, this.offset);
    this.offset += 4;
  }

  writeI64(v) {
    this.ensure(8);
    this.buf.writeBigInt64LE(v, this.offset);
    this.offset += 8;
  }

  writeF32(v) {
    this.ensure(4);
    this.buf.writeFloatLE(v, this.offset);
    this.offset += 4;
  }

  writeF64(v) {
    this.ensure(8);
    this.buf.writeDoubleLE(v, this.offset);
    this.offset += 8;
  }

  writeBuffer(buf) {
    if (buf.length > this.chunkSize) {
      this.flush();
      this.chunks.push(Buffer.from(buf));
      return;
    }
    this.ensure(buf.length);
    buf.copy(this.buf, this.offset);
    this.offset += buf.length;
  }

  finish() {
    this.flush();
    return Buffer.concat(this.chunks);
  }
}

export function isNbtTag(value) {
  return value instanceof NbtTag;
}

export function isCompoundTag(value) {
  return value instanceof CompoundTag;
}

export function isListTag(value) {
  return value instanceof ListTag;
}

/**
 * Resolve a dotted/bracketed NBT path against a tag. See `parseNbtPath` for syntax.
 * This low-level helper does not know about compressed documents.
 */
export function getNbtPath(root, segments) {
  let current = root;
  for (const segment of segments) {
    if (segment.kind === 'key') {
      if (!(current instanceof CompoundTag)) {
        throw new NbtError(`cannot select key ${JSON.stringify(segment.name)} on ${nbtTypeName(current?.type)}`, 'NBT_PATH_TYPE');
      }
      const next = current.get(segment.name);
      if (!next) throw new NbtError(`NBT path key ${JSON.stringify(segment.name)} was not found`, 'NBT_PATH_NOT_FOUND');
      current = next;
    } else {
      if (!(current instanceof ListTag)) {
        throw new NbtError(`cannot select index ${segment.index} on ${nbtTypeName(current?.type)}`, 'NBT_PATH_TYPE');
      }
      if (segment.index < 0 || segment.index >= current.items.length) {
        throw new NbtError(`NBT path index ${segment.index} is out of range`, 'NBT_PATH_NOT_FOUND');
      }
      current = current.items[segment.index];
    }
  }
  return current;
}
