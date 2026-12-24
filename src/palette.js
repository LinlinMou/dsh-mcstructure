/**
 * Block palette lookup and creation.
 *
 * Palette entries are shared, so editing one block state always points the
 * affected cell at an existing matching entry or appends a new entry. Existing
 * entries are never mutated in place.
 */

import {
  ByteTag,
  CompoundTag,
  IntTag,
  LongTag,
  ShortTag,
  StringTag,
  TAG,
  cloneTag,
  nbtTypeName,
} from './nbt.js';
import { stringifySnbt } from './snbt.js';
import { getPaletteList } from './document.js';
import { McstructureError } from './errors.js';
import {
  commandBlockDefaultStates,
  commandBlockKind,
  commandBlockLegacyValue,
  isCommandBlockName,
  parseFacing,
} from './command-blocks.js';

const DEFAULT_BLOCK_VERSION = 18168865;

export function normalizeBlockName(name) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new McstructureError('block name must be a non-empty string', 'MCSTRUCTURE_INVALID_BLOCK');
  }
  let value = name.trim();
  if (!value.includes(':')) value = `minecraft:${value}`;
  if (!/^[A-Za-z0-9_.-]+:[A-Za-z0-9_./-]+$/.test(value)) {
    throw new McstructureError(`invalid block identifier ${JSON.stringify(name)}`, 'MCSTRUCTURE_INVALID_BLOCK');
  }
  return value;
}

/**
 * Convert a block specification from a tool call into {kind, name, states}.
 * Accepted forms:
 *   "minecraft:stone"
 *   { name: "minecraft:stone", states?: {...} }
 *   { paletteIndex: 12 }
 *   { void: true }
 */
export function normalizeBlockSpec(spec) {
  if (typeof spec === 'string') {
    return normalizeNamedSpec(spec, undefined);
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new McstructureError('block must be a name string or a block specification object', 'MCSTRUCTURE_INVALID_BLOCK');
  }
  if (spec.void === true) {
    if (spec.name !== undefined || spec.paletteIndex !== undefined || spec.states !== undefined) {
      throw new McstructureError('void block specification cannot include other fields', 'MCSTRUCTURE_INVALID_BLOCK');
    }
    return { kind: 'void', name: null, states: null };
  }
  if (spec.paletteIndex !== undefined) {
    if (!Number.isInteger(spec.paletteIndex) || spec.paletteIndex < 0) {
      throw new McstructureError('paletteIndex must be a non-negative integer', 'MCSTRUCTURE_INVALID_BLOCK');
    }
    if (spec.name !== undefined || spec.states !== undefined) {
      throw new McstructureError('paletteIndex cannot be combined with name or states', 'MCSTRUCTURE_INVALID_BLOCK');
    }
    return { kind: 'paletteIndex', paletteIndex: spec.paletteIndex, name: null, states: null };
  }
  if (spec.name === undefined) {
    throw new McstructureError('block specification must include name, paletteIndex, or void', 'MCSTRUCTURE_INVALID_BLOCK');
  }
  if (spec.states !== undefined && (!spec.states || typeof spec.states !== 'object' || Array.isArray(spec.states))) {
    throw new McstructureError('block states must be an object keyed by state name', 'MCSTRUCTURE_INVALID_BLOCK');
  }
  return normalizeNamedSpec(spec.name, spec.states);
}

function normalizeNamedSpec(name, rawStates) {
  const normalizedName = normalizeBlockName(name);
  const stateSpec = rawStates ? normalizeStateInput(rawStates) : {};
  if (isCommandBlockName(normalizedName)) {
    const defaults = commandBlockDefaultStates(commandBlockKind(normalizedName));
    if (!Object.hasOwn(stateSpec, 'conditional_bit')) stateSpec.conditional_bit = defaults.conditional_bit;
    if (!Object.hasOwn(stateSpec, 'facing_direction')) stateSpec.facing_direction = defaults.facing_direction;
    normalizeCommandBlockStates(stateSpec, normalizedName);
  }
  return { kind: 'block', name: normalizedName, states: stateSpec };
}

function normalizeStateInput(rawStates) {
  const out = {};
  for (const [key, value] of Object.entries(rawStates)) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new McstructureError('block state names must be non-empty strings', 'MCSTRUCTURE_INVALID_BLOCK_STATE');
    }
    out[key] = normalizeStateValue(key, value);
  }
  return out;
}

function normalizeStateValue(key, value) {
  if (value instanceof StringTag) return value;
  if (value instanceof IntTag || value instanceof ByteTag || value instanceof ShortTag || value instanceof LongTag) return value;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new McstructureError(`block state ${JSON.stringify(key)} must be an integer, string, or boolean`, 'MCSTRUCTURE_INVALID_BLOCK_STATE');
    }
    return value;
  }
  if (value && typeof value === 'object' && value.type !== undefined) {
    // Internal callers may already have an NBT scalar tag.
    if (value.type === TAG.STRING || value.type === TAG.BYTE || value.type === TAG.SHORT || value.type === TAG.INT || value.type === TAG.LONG) {
      return value;
    }
  }
  throw new McstructureError(`block state ${JSON.stringify(key)} must be a scalar integer, string, or boolean`, 'MCSTRUCTURE_INVALID_BLOCK_STATE');
}

function normalizeCommandBlockStates(stateSpec, name) {
  for (const [key, value] of Object.entries(stateSpec)) {
    if (key === 'conditional_bit') {
      const number = stateNumeric(value);
      if (number === null || (number !== 0 && number !== 1)) {
        throw new McstructureError(`command block conditional_bit must be 0 or 1, got ${String(value)}`, 'MCSTRUCTURE_INVALID_BLOCK_STATE');
      }
      stateSpec[key] = number;
    } else if (key === 'facing_direction') {
      const facing = parseFacing(stateNumericOrPrimitive(value));
      if (facing === null) {
        throw new McstructureError(`command block facing_direction must be 0..5 or down/up/north/south/west/east, got ${String(value)}`, 'MCSTRUCTURE_INVALID_BLOCK_STATE');
      }
      stateSpec[key] = facing;
    }
  }
}

function stateNumeric(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value && typeof value === 'object' && typeof value.value === 'number') return value.value;
  return null;
}

function stateNumericOrPrimitive(value) {
  if (value instanceof StringTag) return value.value;
  if (value instanceof ByteTag || value instanceof ShortTag || value instanceof IntTag || value instanceof LongTag) return value.value;
  return value;
}

function stateTagToPrimitive(tag) {
  if (tag === undefined) return undefined;
  switch (tag.type) {
    case TAG.STRING: return tag.value;
    case TAG.BYTE:
    case TAG.SHORT:
    case TAG.INT:
    case TAG.FLOAT:
    case TAG.DOUBLE:
      return tag.value;
    case TAG.LONG:
      return Number.isSafeInteger(Number(tag.value)) ? Number(tag.value) : tag.value.toString();
    default:
      return stringifySnbt(tag);
  }
}

export function getStatesObject(entry) {
  const states = entry?.get?.('states');
  if (!(states instanceof CompoundTag)) return {};
  const out = {};
  for (const { name, tag } of states.entries) out[name] = stateTagToPrimitive(tag);
  return out;
}

function getStatesTag(entry) {
  const states = entry?.get?.('states');
  return states instanceof CompoundTag ? states : null;
}

function getStateEntries(entry) {
  const states = getStatesTag(entry);
  return states ? states.entries : [];
}

function statesEqualSpec(entry, specStates) {
  const entries = getStateEntries(entry);
  const entryMap = new Map();
  for (const { name, tag } of entries) entryMap.set(name, stateTagToPrimitive(tag));
  const specKeys = Object.keys(specStates);
  if (entryMap.size !== specKeys.length) return false;
  for (const key of specKeys) {
    if (!entryMap.has(key)) return false;
    const expected = stateSpecComparable(specStates[key]);
    const actual = entryMap.get(key);
    if (expected !== actual) return false;
  }
  return true;
}

function stateSpecComparable(value) {
  if (value && typeof value === 'object' && value.type !== undefined) {
    return stateTagToPrimitive(value);
  }
  return value;
}

export function entryName(entry) {
  const tag = entry?.get?.('name');
  return tag instanceof StringTag ? tag.value : null;
}

export function entryVal(entry) {
  const tag = entry?.get?.('val');
  return isIntegerTag(tag) ? tag.value : null;
}

export function entryVersion(entry) {
  const tag = entry?.get?.('version');
  return tag instanceof IntTag ? tag.value : null;
}

function isIntegerTag(tag) {
  return tag instanceof ByteTag || tag instanceof ShortTag || tag instanceof IntTag || tag instanceof LongTag;
}

/**
 * Inspect the existing palette once so new entries can imitate its style:
 * whether val/version fields exist, their tag types, and common state types.
 */
export function analyzePaletteStyle(doc) {
  const list = getPaletteList(doc);
  let total = 0;
  let valCount = 0;
  let versionCount = 0;
  const valTypes = new Map();
  const versions = new Map();
  const stateTypes = new Map();

  for (const entry of list.items) {
    if (!(entry instanceof CompoundTag)) continue;
    total++;
    const val = entry.get('val');
    if (isIntegerTag(val)) {
      valCount++;
      valTypes.set(val.type, (valTypes.get(val.type) ?? 0) + 1);
    }
    const version = entry.get('version');
    if (version instanceof IntTag) {
      versionCount++;
      versions.set(version.value, (versions.get(version.value) ?? 0) + 1);
    }
    const states = entry.get('states');
    if (states instanceof CompoundTag) {
      for (const { name, tag } of states.entries) {
        if (tag.type !== TAG.BYTE && tag.type !== TAG.SHORT && tag.type !== TAG.INT) continue;
        if (!stateTypes.has(name)) stateTypes.set(name, new Map());
        const counts = stateTypes.get(name);
        counts.set(tag.type, (counts.get(tag.type) ?? 0) + 1);
      }
    }
  }

  const dominantValType = modeOfCounts(valTypes);
  const dominantVersion = modeOfCounts(versions);
  const dominantStateTypes = new Map();
  for (const [key, counts] of stateTypes) dominantStateTypes.set(key, modeOfCounts(counts) ?? TAG.INT);

  return {
    total,
    valCount,
    valType: dominantValType,
    versionCount,
    version: dominantVersion,
    stateTypes: dominantStateTypes,
  };
}

function modeOfCounts(map) {
  let best = null;
  let bestCount = -1;
  for (const [value, count] of map) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Resolve a block spec to its palette index, creating an entry if needed.
 * Returns { index, created, info, warnings }.
 * `index === -1` means an explicit void block.
 */
export function resolveBlockSpec(doc, spec, options = {}) {
  const normalized = spec && typeof spec === 'object' && spec.kind !== undefined
    ? spec
    : normalizeBlockSpec(spec);
  const warnings = Array.isArray(options.warnings) ? options.warnings : [];
  if (normalized.kind === 'void') {
    return { index: -1, created: false, info: null, warnings };
  }
  if (normalized.kind === 'paletteIndex') {
    const list = getPaletteList(doc);
    if (normalized.paletteIndex >= list.items.length) {
      throw new McstructureError(
        `paletteIndex ${normalized.paletteIndex} is outside the palette (0..${list.items.length - 1})`,
        'MCSTRUCTURE_PALETTE_INDEX',
      );
    }
    return { index: normalized.paletteIndex, created: false, info: getPaletteEntryInfo(doc, normalized.paletteIndex), warnings };
  }

  const found = findPaletteEntry(doc, normalized.name, normalized.states);
  if (found !== -1) {
    return { index: found, created: false, info: getPaletteEntryInfo(doc, found), warnings };
  }
  const style = options.style ?? analyzePaletteStyle(doc);
  const created = appendPaletteEntry(doc, normalized.name, normalized.states, style, warnings);
  return { index: created.index, created: true, info: getPaletteEntryInfo(doc, created.index), warnings };
}

export function findPaletteEntry(doc, name, states) {
  const list = getPaletteList(doc);
  for (let i = 0; i < list.items.length; i++) {
    const entry = list.items[i];
    if (!(entry instanceof CompoundTag)) continue;
    const entryNameValue = entryName(entry);
    if (entryNameValue !== name) continue;
    if (statesEqualSpec(entry, states)) return i;
  }
  return -1;
}

function appendPaletteEntry(doc, name, states, style, warnings) {
  const list = getPaletteList(doc);
  if (list.items.length > 0 && list.elementType !== TAG.COMPOUND) {
    throw new McstructureError('block_palette list has a non-compound element type', 'MCSTRUCTURE_INVALID_PALETTE');
  }
  if (list.items.length === 0 && list.elementType === TAG.END) {
    list.elementType = TAG.COMPOUND;
  }

  const stateTag = new CompoundTag();
  for (const [key, value] of Object.entries(states)) {
    stateTag.set(key, makeStateTag(key, value, style));
  }

  // Existing entries for the same block reveal its expected state-key set even
  // though this plugin does not bundle a block registry. Flag omitted or extra
  // keys so a hand-written block spec cannot silently produce a malformed
  // permutation.
  const knownStateKeys = new Set();
  for (const existing of list.items) {
    if (!(existing instanceof CompoundTag) || entryName(existing) !== name) continue;
    const existingStates = existing.get('states');
    if (!(existingStates instanceof CompoundTag)) continue;
    for (const { name: key } of existingStates.entries) knownStateKeys.add(key);
  }
  if (knownStateKeys.size > 0) {
    const providedKeys = new Set(Object.keys(states));
    const missing = [...knownStateKeys].filter((key) => !providedKeys.has(key));
    const extra = [...providedKeys].filter((key) => !knownStateKeys.has(key));
    if (missing.length > 0) {
      warnings.push(
        `new palette entry ${name} omits state keys used by other entries of the same block (${missing.join(', ')}); provide the full state set explicitly`,
      );
    }
    if (extra.length > 0) {
      warnings.push(
        `new palette entry ${name} uses state keys not present on other entries of the same block (${extra.join(', ')})`,
      );
    }
  }

  const entry = new CompoundTag();
  entry.set('name', new StringTag(name));
  entry.set('states', stateTag);

  const commandKind = commandBlockKind(name);
  let legacyVal = null;
  if (commandKind) {
    legacyVal = commandBlockLegacyValue(states);
    if (legacyVal === null) {
      throw new McstructureError(
        `cannot compute legacy data value for command block state set ${JSON.stringify(states)}`,
        'MCSTRUCTURE_COMMAND_STATE',
      );
    }
  } else if (Object.keys(states).length === 0) {
    legacyVal = 0;
  }

  const includeVal = legacyVal !== null && (style.valCount > 0 || style.total === 0);
  if (includeVal) {
    entry.set('val', integerTagOfType(legacyVal, style.valType ?? TAG.SHORT));
  } else if (style.valCount > 0 && legacyVal === null) {
    warnings.push(
      `palette entry ${name} with states ${stringifySnbt(stateTag)} was created without val; its state-derived legacy data value is unknown`,
    );
  }

  const includeVersion = style.total === 0 || style.versionCount > 0;
  if (includeVersion) {
    const version = style.version ?? DEFAULT_BLOCK_VERSION;
    entry.set('version', new IntTag(version));
    if (style.total === 0) {
      warnings.push(`palette was empty; new entry ${name} uses fallback block version ${DEFAULT_BLOCK_VERSION}`);
    }
  }

  list.add(entry);
  const index = list.items.length - 1;
  doc.markStructureDirty();
  return { index, entry, valWritten: includeVal, versionWritten: includeVersion };
}

function makeStateTag(key, value, style) {
  if (value instanceof StringTag) return new StringTag(value.value, value.raw);
  if (value instanceof ByteTag) return new ByteTag(value.value);
  if (value instanceof ShortTag) return new ShortTag(value.value);
  if (value instanceof IntTag) return new IntTag(value.value);
  if (value instanceof LongTag) return new LongTag(value.value);
  if (typeof value === 'string') return new StringTag(value);
  if (typeof value === 'number' || typeof value === 'boolean') {
    const n = typeof value === 'boolean' ? (value ? 1 : 0) : value;
    if (!Number.isSafeInteger(n)) {
      throw new McstructureError(`block state ${JSON.stringify(key)} must be an integer or string`, 'MCSTRUCTURE_INVALID_BLOCK_STATE');
    }
    const preferred = style.stateTypes.get(key) ?? TAG.INT;
    return integerTagOfType(n, preferred);
  }
  throw new McstructureError(`block state ${JSON.stringify(key)} has an unsupported value`, 'MCSTRUCTURE_INVALID_BLOCK_STATE');
}

function integerTagOfType(value, type) {
  if (!Number.isSafeInteger(value)) {
    throw new McstructureError('integer state value is not a safe integer', 'MCSTRUCTURE_INVALID_BLOCK_STATE');
  }
  switch (type) {
    case TAG.BYTE:
      if (value < -128 || value > 127) throw new McstructureError(`state value ${value} does not fit in a byte`, 'MCSTRUCTURE_INVALID_BLOCK_STATE');
      return new ByteTag(value);
    case TAG.SHORT:
      if (value < -32768 || value > 32767) throw new McstructureError(`state value ${value} does not fit in a short`, 'MCSTRUCTURE_INVALID_BLOCK_STATE');
      return new ShortTag(value);
    case TAG.INT:
    default:
      return new IntTag(value);
  }
}

export function getPaletteEntryInfo(doc, index) {
  const list = getPaletteList(doc);
  if (!Number.isInteger(index) || index < 0 || index >= list.items.length) {
    throw new McstructureError(`palette index ${index} is out of range`, 'MCSTRUCTURE_PALETTE_INDEX');
  }
  const entry = list.items[index];
  if (!(entry instanceof CompoundTag)) {
    throw new McstructureError(`palette entry ${index} is not a compound`, 'MCSTRUCTURE_INVALID_PALETTE');
  }
  const name = entryName(entry);
  if (name === null) {
    throw new McstructureError(`palette entry ${index} has no string name`, 'MCSTRUCTURE_INVALID_PALETTE');
  }
  const statesTag = getStatesTag(entry);
  const valTag = entry.get('val');
  const versionTag = entry.get('version');
  return {
    index,
    entry,
    name,
    statesTag,
    states: getStatesObject(entry),
    val: entryVal(entry),
    valType: isIntegerTag(valTag) ? valTag.type : null,
    version: entryVersion(entry),
    versionType: versionTag instanceof IntTag ? TAG.INT : null,
    commandBlockKind: commandBlockKind(name),
  };
}

export function paletteEntries(doc) {
  const list = getPaletteList(doc);
  return list.items.map((entry, index) => {
    if (!(entry instanceof CompoundTag)) {
      throw new McstructureError(`palette entry ${index} is not a compound`, 'MCSTRUCTURE_INVALID_PALETTE');
    }
    return getPaletteEntryInfo(doc, index);
  });
}

/**
 * Normalize a block filter used by read queries and fill matching.
 * A string means name-only. An object may constrain name, a subset of states,
 * an exact paletteIndex, or match void cells with { void: true }.
 */
export function normalizeBlockFilter(filter) {
  if (filter === null || filter === undefined) return null;
  if (typeof filter === 'string') {
    return { name: normalizeBlockName(filter) };
  }
  if (typeof filter !== 'object' || Array.isArray(filter)) {
    throw new McstructureError('block filter must be a name string or an object', 'MCSTRUCTURE_INVALID_BLOCK_FILTER');
  }
  const allowed = new Set(['name', 'states', 'paletteIndex', 'void']);
  for (const key of Object.keys(filter)) {
    if (!allowed.has(key)) {
      throw new McstructureError(`unsupported block filter field ${JSON.stringify(key)}`, 'MCSTRUCTURE_INVALID_BLOCK_FILTER');
    }
  }
  if (filter.void === true) {
    if (filter.name !== undefined || filter.states !== undefined || filter.paletteIndex !== undefined) {
      throw new McstructureError('void filter cannot be combined with name, states, or paletteIndex', 'MCSTRUCTURE_INVALID_BLOCK_FILTER');
    }
    return { void: true };
  }
  const out = {};
  if (filter.name !== undefined) out.name = normalizeBlockName(filter.name);
  if (filter.paletteIndex !== undefined) {
    if (!Number.isInteger(filter.paletteIndex) || filter.paletteIndex < 0) {
      throw new McstructureError('block filter paletteIndex must be a non-negative integer', 'MCSTRUCTURE_INVALID_BLOCK_FILTER');
    }
    out.paletteIndex = filter.paletteIndex;
  }
  if (filter.states !== undefined) {
    if (!filter.states || typeof filter.states !== 'object' || Array.isArray(filter.states)) {
      throw new McstructureError('block filter states must be an object keyed by state name', 'MCSTRUCTURE_INVALID_BLOCK_FILTER');
    }
    const states = {};
    for (const [key, value] of Object.entries(filter.states)) {
      if (typeof value === 'boolean') states[key] = value ? 1 : 0;
      else if (typeof value === 'number' && Number.isFinite(value)) states[key] = value;
      else if (typeof value === 'string') states[key] = value;
      else throw new McstructureError(`block filter state ${JSON.stringify(key)} must be a number, string, or boolean`, 'MCSTRUCTURE_INVALID_BLOCK_FILTER');
    }
    out.states = states;
  }
  if (out.name === undefined && out.paletteIndex === undefined && (out.states === undefined || Object.keys(out.states).length === 0)) {
    return null;
  }
  return out;
}

function stateFilterMatches(entry, statesFilter) {
  if (!statesFilter || Object.keys(statesFilter).length === 0) return true;
  const states = entry.get('states');
  if (!(states instanceof CompoundTag)) return false;
  const actual = getStatesObject(entry);
  for (const [key, expected] of Object.entries(statesFilter)) {
    if (!Object.hasOwn(actual, key)) return false;
    const value = actual[key];
    if (typeof expected === 'number' || typeof expected === 'boolean') {
      if (typeof value !== 'number') return false;
      if (value !== (typeof expected === 'boolean' ? (expected ? 1 : 0) : expected)) return false;
    } else if (value !== expected) {
      return false;
    }
  }
  return true;
}

/**
 * Resolve a filter to the set of matching palette indices. `-1` is included
 * when the filter matches structure-void cells.
 */
export function resolveBlockFilter(doc, filter) {
  const normalized = normalizeBlockFilter(filter);
  if (normalized === null) return null;
  if (normalized.void) return new Set([-1]);
  const list = getPaletteList(doc);
  const out = new Set();
  if (normalized.paletteIndex !== undefined) {
    if (normalized.paletteIndex >= list.items.length) {
      throw new McstructureError(
        `paletteIndex ${normalized.paletteIndex} is outside the palette (0..${list.items.length - 1})`,
        'MCSTRUCTURE_PALETTE_INDEX',
      );
    }
    const entry = list.items[normalized.paletteIndex];
    if (!(entry instanceof CompoundTag)) return out;
    if (normalized.name !== undefined && entryName(entry) !== normalized.name) return out;
    if (!stateFilterMatches(entry, normalized.states)) return out;
    out.add(normalized.paletteIndex);
    return out;
  }
  for (let index = 0; index < list.items.length; index++) {
    const entry = list.items[index];
    if (!(entry instanceof CompoundTag)) continue;
    if (normalized.name !== undefined && entryName(entry) !== normalized.name) continue;
    if (!stateFilterMatches(entry, normalized.states)) continue;
    out.add(index);
  }
  return out;
}

export function describeBlockStateTag(tag) {
  if (!(tag instanceof Object) || tag.type === undefined) return tag;
  switch (tag.type) {
    case TAG.STRING: return tag.value;
    case TAG.BYTE:
    case TAG.SHORT:
    case TAG.INT:
    case TAG.FLOAT:
    case TAG.DOUBLE: return tag.value;
    case TAG.LONG: return tag.value.toString();
    default: return `${nbtTypeName(tag.type)}:${stringifySnbt(tag)}`;
  }
}

export { stateTagToPrimitive, cloneTag };
