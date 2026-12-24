/**
 * A small, dependency-free SNBT parser and serializer for Bedrock NBT values.
 *
 * Supported values: all primitive tags, strings, lists, compounds and the
 * [B;...], [I;...] and [L;...] array forms. String keys are quoted whenever
 * they contain characters outside a safe bare-key alphabet. Strings are always
 * serialized with quotes so that a value cannot silently change type.
 */

import {
  ByteArrayTag,
  ByteTag,
  CompoundTag,
  DoubleTag,
  FloatTag,
  IntArrayTag,
  IntTag,
  ListTag,
  LongArrayTag,
  LongTag,
  NbtTag,
  ShortTag,
  StringTag,
  TAG,
  nbtTypeName,
} from './nbt.js';
import { SnbtError } from './errors.js';

export function parseSnbt(text) {
  if (typeof text !== 'string') throw new SnbtError('SNBT input must be a string');
  const parser = new Parser(text);
  const tag = parser.parseValue();
  parser.skipSpace();
  if (parser.i !== text.length) {
    throw new SnbtError(`unexpected trailing content ${JSON.stringify(text.slice(parser.i, parser.i + 24))}`, parser.i);
  }
  return tag;
}

export function stringifySnbt(tag) {
  if (!(tag instanceof NbtTag)) throw new SnbtError('stringifySnbt expects an NBT tag');
  return stringifyTag(tag);
}

export function snbtTypeName(tag) {
  if (!(tag instanceof NbtTag)) return 'unknown';
  return nbtTypeName(tag.type);
}

class Parser {
  constructor(text) {
    this.text = text;
    this.i = 0;
  }

  error(message) {
    throw new SnbtError(message, this.i);
  }

  skipSpace() {
    while (this.i < this.text.length && /\s/.test(this.text[this.i])) this.i++;
  }

  peek() {
    return this.text[this.i];
  }

  parseValue() {
    this.skipSpace();
    if (this.i >= this.text.length) this.error('expected an SNBT value');
    const ch = this.text[this.i];
    if (ch === '{') return this.parseCompound();
    if (ch === '[') return this.parseListOrArray();
    if (ch === '"' || ch === "'") return new StringTag(this.parseQuoted());
    return this.parseBareValue();
  }

  parseCompound() {
    this.i++; // {
    const compound = new CompoundTag();
    this.skipSpace();
    if (this.peek() === '}') {
      this.i++;
      return compound;
    }
    for (;;) {
      this.skipSpace();
      const key = this.parseKey();
      this.skipSpace();
      if (this.peek() !== ':') this.error('expected ":" after compound key');
      this.i++;
      const value = this.parseValue();
      compound.push(key, value);
      this.skipSpace();
      const ch = this.peek();
      if (ch === ',') {
        this.i++;
        this.skipSpace();
        if (this.peek() === '}') {
          this.i++;
          return compound;
        }
        continue;
      }
      if (ch === '}') {
        this.i++;
        return compound;
      }
      this.error('expected "," or "}" in compound');
    }
  }

  parseKey() {
    this.skipSpace();
    if (this.i >= this.text.length) this.error('expected a compound key');
    const ch = this.peek();
    if (ch === '"' || ch === "'") return this.parseQuoted();
    const start = this.i;
    while (this.i < this.text.length) {
      const c = this.text[this.i];
      if (c === ':' || c === ',' || c === '}' || c === ']' || c === '[' || c === '{' || /\s/.test(c)) break;
      this.i++;
    }
    if (this.i === start) this.error('expected a compound key');
    return this.text.slice(start, this.i);
  }

  parseListOrArray() {
    const start = this.i;
    this.i++; // [
    this.skipSpace();
    // Typed array prefix: [B;...], [I;...], [L;...]
    const c = this.peek();
    if (c === 'B' || c === 'b' || c === 'I' || c === 'i' || c === 'L' || c === 'l') {
      const save = this.i;
      this.i++;
      this.skipSpace();
      if (this.peek() === ';') {
        this.i++;
        return this.parseTypedArray(c.toUpperCase(), start);
      }
      this.i = save;
    }
    if (this.peek() === ']') {
      this.i++;
      return new ListTag(TAG.END, []);
    }
    const items = [];
    for (;;) {
      items.push(this.parseValue());
      this.skipSpace();
      const ch = this.peek();
      if (ch === ',') {
        this.i++;
        this.skipSpace();
        if (this.peek() === ']') {
          this.i++;
          break;
        }
        continue;
      }
      if (ch === ']') {
        this.i++;
        break;
      }
      this.error('expected "," or "]" in list');
    }
    const first = items[0];
    const list = new ListTag(first?.type ?? TAG.END);
    for (const item of items) {
      if (item.type !== list.elementType) {
        throw new SnbtError(
          `list elements must share one NBT type; found ${nbtTypeName(item.type)} after ${nbtTypeName(first.type)}`,
          this.i,
        );
      }
      list.add(item);
    }
    return list;
  }

  parseTypedArray(kind, start) {
    if (kind === 'B') {
      const values = [];
      this.parseArrayBody((raw) => {
        values.push(this.parseIntegerLiteral(raw, false, 8));
      }, ']');
      return new ByteArrayTag(Buffer.from(values.map((v) => v & 0xff)));
    }
    if (kind === 'I') {
      const values = [];
      this.parseArrayBody((raw) => {
        values.push(this.parseIntegerLiteral(raw, false, 32));
      }, ']');
      return new IntArrayTag(values);
    }
    if (kind === 'L') {
      const values = [];
      this.parseArrayBody((raw) => {
        values.push(this.parseLongLiteral(raw));
      }, ']');
      return new LongArrayTag(values);
    }
    throw new SnbtError(`unsupported typed array prefix [${kind};`, start);
  }

  parseArrayBody(callback, close) {
    this.skipSpace();
    if (this.peek() === close) {
      this.i++;
      return;
    }
    for (;;) {
      this.skipSpace();
      const start = this.i;
      while (this.i < this.text.length) {
        const c = this.text[this.i];
        if (c === ',' || c === close || /\s/.test(c)) break;
        this.i++;
      }
      if (this.i === start) this.error('expected an array element');
      callback(this.text.slice(start, this.i));
      this.skipSpace();
      const ch = this.peek();
      if (ch === ',') {
        this.i++;
        this.skipSpace();
        if (this.peek() === close) {
          this.i++;
          return;
        }
        continue;
      }
      if (ch === close) {
        this.i++;
        return;
      }
      this.error(`expected "," or ${JSON.stringify(close)} in typed array`);
    }
  }

  parseBareValue() {
    const start = this.i;
    while (this.i < this.text.length) {
      const c = this.text[this.i];
      if (c === ',' || c === ']' || c === '}' || /\s/.test(c)) break;
      this.i++;
    }
    if (this.i === start) this.error('expected an SNBT value');
    const raw = this.text.slice(start, this.i);
    return this.parseBareToken(raw, start);
  }

  parseBareToken(raw, position) {
    const lower = raw.toLowerCase();
    if (lower === 'true') return new ByteTag(1);
    if (lower === 'false') return new ByteTag(0);

    const suffix = raw.length > 1 && /[bBsSlLfFdD]/.test(raw[raw.length - 1]) ? raw[raw.length - 1] : '';
    const body = suffix ? raw.slice(0, -1) : raw;
    if (body === '' || body === '+' || body === '-') {
      throw new SnbtError(`invalid numeric literal ${JSON.stringify(raw)}`, position);
    }
    const numeric = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(body);
    const special = /^[+-]?(?:nan|inf|infinity)$/i.test(body);

    if (!numeric && !(special && suffix)) {
      return new StringTag(raw);
    }

    if (suffix && 'bBsSlL'.includes(suffix)) {
      if (special || /[.eE]/.test(body)) {
        throw new SnbtError(`integer literal ${JSON.stringify(raw)} cannot contain a fraction or exponent`, position);
      }
      if (suffix.toLowerCase() === 'b') return new ByteTag(this.parseIntegerLiteral(raw, true));
      if (suffix.toLowerCase() === 's') return new ShortTag(this.parseIntegerLiteral(raw, false, 16));
      if (suffix.toLowerCase() === 'l') return new LongTag(this.parseLongLiteral(raw));
      return new IntTag(this.parseIntegerLiteral(raw, false, 32));
    }

    if (special) {
      const specialBody = body.toLowerCase().replace(/^\+/, '');
      const value = specialBody === '-inf' || specialBody === '-infinity'
        ? -Infinity
        : specialBody === 'nan' || specialBody === '-nan'
          ? NaN
          : Infinity;
      if (suffix.toLowerCase() === 'f') return new FloatTag(value);
      return new DoubleTag(value);
    }

    if (suffix.toLowerCase() === 'f' || suffix.toLowerCase() === 'd') {
      const value = Number(body);
      if (!Number.isFinite(value)) {
        throw new SnbtError(`numeric literal ${JSON.stringify(raw)} is out of range`, position);
      }
      return suffix.toLowerCase() === 'f' ? new FloatTag(value) : new DoubleTag(value);
    }

    if (/[.eE]/.test(body)) {
      const value = Number(body);
      if (!Number.isFinite(value)) {
        throw new SnbtError(`numeric literal ${JSON.stringify(raw)} is out of range`, position);
      }
      return new DoubleTag(value);
    }

    const value = Number(body);
    if (!Number.isSafeInteger(value)) {
      throw new SnbtError(`integer literal ${JSON.stringify(raw)} is too large; add an L suffix`, position);
    }
    if (value > 0x7fffffff || value < -0x80000000) return new LongTag(BigInt(body));
    return new IntTag(value);
  }

  parseIntegerLiteral(raw, allowByteRange = false, bits = 32) {
    let body = raw;
    if (/[bBsSlL]$/.test(body)) body = body.slice(0, -1);
    if (!/^[+-]?\d+$/.test(body)) {
      throw new SnbtError(`invalid integer literal ${JSON.stringify(raw)}`, this.i);
    }
    const value = Number(body);
    if (!Number.isSafeInteger(value)) {
      throw new SnbtError(`integer literal ${JSON.stringify(raw)} is too large`, this.i);
    }
    const min = bits === 8 ? -0x80 : bits === 16 ? -0x8000 : -0x80000000;
    const max = bits === 8 ? 0x7f : bits === 16 ? 0x7fff : 0x7fffffff;
    if (value < min || value > max) {
      throw new SnbtError(`integer literal ${raw} is out of the ${bits}-bit signed range`, this.i);
    }
    return value;
  }

  parseLongLiteral(raw) {
    let body = raw;
    if (/[lL]$/.test(body)) body = body.slice(0, -1);
    if (!/^[+-]?\d+$/.test(body)) {
      throw new SnbtError(`invalid long literal ${JSON.stringify(raw)}`, this.i);
    }
    try {
      return BigInt(body);
    } catch {
      throw new SnbtError(`invalid long literal ${JSON.stringify(raw)}`, this.i);
    }
  }

  parseQuoted() {
    const quote = this.text[this.i++];
    let out = '';
    while (this.i < this.text.length) {
      const ch = this.text[this.i++];
      if (ch === quote) return out;
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      if (this.i >= this.text.length) break;
      const esc = this.text[this.i++];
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
          const hex = this.text.slice(this.i, this.i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new SnbtError('invalid \\u escape', this.i);
          out += String.fromCharCode(parseInt(hex, 16));
          this.i += 4;
          break;
        }
        default:
          throw new SnbtError(`unknown escape \\${esc} in string`, this.i - 1);
      }
    }
    throw new SnbtError('unterminated quoted string', this.i);
  }
}

function stringifyTag(tag) {
  switch (tag.type) {
    case TAG.BYTE: return `${tag.value}b`;
    case TAG.SHORT: return `${tag.value}s`;
    case TAG.INT: return `${tag.value}`;
    case TAG.LONG: return `${tag.value}L`;
    case TAG.FLOAT: return formatFloat(tag.value, 'f');
    case TAG.DOUBLE: return formatFloat(tag.value, 'd');
    case TAG.STRING: return quoteString(tag.value);
    case TAG.BYTE_ARRAY: {
      const parts = [];
      for (const b of tag.value) {
        const signed = b > 127 ? b - 256 : b;
        parts.push(`${signed}b`);
      }
      return `[B;${parts.join(',')}]`;
    }
    case TAG.INT_ARRAY: return `[I;${Array.from(tag.value).join(',')}]`;
    case TAG.LONG_ARRAY: return `[L;${Array.from(tag.value).map((v) => `${v}L`).join(',')}]`;
    case TAG.LIST: return `[${tag.items.map(stringifyTag).join(',')}]`;
    case TAG.COMPOUND: {
      return `{${tag.entries.map((entry) => `${safeKey(entry.name)}:${stringifyTag(entry.tag)}`).join(',')}}`;
    }
    default:
      throw new SnbtError(`cannot serialize tag type ${nbtTypeName(tag.type)}`);
  }
}

function formatFloat(value, suffix) {
  if (Number.isNaN(value)) return `NaN${suffix}`;
  if (value === Infinity) return `Infinity${suffix}`;
  if (value === -Infinity) return `-Infinity${suffix}`;
  if (Object.is(value, -0)) return `-0.0${suffix}`;
  let text = String(value);
  if (!/[.eE]/.test(text)) text += '.0';
  return `${text}${suffix}`;
}

function safeKey(key) {
  return /^[A-Za-z0-9_.+-]+$/.test(key) ? key : quoteString(key);
}

function quoteString(value) {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case '\\': out += '\\\\'; break;
      case '"': out += '\\"'; break;
      case '\n': out += '\\n'; break;
      case '\r': out += '\\r'; break;
      case '\t': out += '\\t'; break;
      case '\b': out += '\\b'; break;
      case '\f': out += '\\f'; break;
      default: {
        const code = ch.codePointAt(0);
        if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
        else out += ch;
      }
    }
  }
  return `${out}"`;
}
