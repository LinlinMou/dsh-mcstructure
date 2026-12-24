/**
 * .mcstructure document model.
 *
 * A document keeps the decoded NBT tree and preserves the original file bytes.
 * It never touches disk. File policy, atomic writes and read-back verification
 * belong to the I/O layer.
 */

import { inflateSync, deflateSync } from 'node:zlib';
import {
  ByteArrayTag,
  CompoundTag,
  IntArrayTag,
  IntTag,
  ListTag,
  NbtFile,
  StringTag,
  TAG,
  encodeNbt,
  encodeNbtCompoundPayload,
  getNbtPath,
  nbtTypeName,
  parseNbt,
  parseNbtCompoundPayload,
} from './nbt.js';
import { deleteNbtAt, getNbtAt, parseNbtPath, pathStartsWith, setNbtAt } from './nbt-path.js';
import { McstructureError } from './errors.js';

const DEFAULT_NBT_LIMITS = {
  maxDepth: 256,
  maxListLength: 64 * 1024 * 1024,
  maxArrayLength: 256 * 1024 * 1024,
};

const DEFAULT_MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
const PROTECTED_ROOT_KEYS = new Set(['format_version', 'compression']);
const MAX_COMPRESSION_LEVEL = 9;

export class McstructureDocument {
  constructor(options) {
    this.sourcePath = options.sourcePath ?? null;
    this.originalBytes = options.originalBytes;
    this.nbt = options.nbt;
    this.root = options.root;
    this.formatVersion = options.formatVersion;
    this.compression = options.compression ?? 0;
    this.compressed = options.compressed === true;
    this.inner = options.inner ?? null;
    this.innerFraming = options.innerFraming ?? null;
    this.originalInnerBytes = options.originalInnerBytes ?? null;
    this.rootDirty = false;
    this.structureDirty = false;
    this.limits = options.limits ?? {};
  }

  get isVersion2() {
    return this.formatVersion === 2;
  }

  markRootDirty() {
    this.rootDirty = true;
  }

  markStructureDirty() {
    this.structureDirty = true;
    if (!this.compressed) this.rootDirty = true;
  }

  getStructureRoot() {
    return getStructureRoot(this);
  }

  getPath(path) {
    const segments = toSegments(path);
    if (segments.length === 0) return this.root;
    if (this.compressed && pathStartsWith(segments, 'structure')) {
      const base = this.inner?.tag;
      if (!(base instanceof CompoundTag)) throw new McstructureError('compressed structure root is missing', 'MCSTRUCTURE_CORRUPT');
      if (segments.length === 1) return base;
      return getNbtAt(base, segments.slice(1));
    }
    return getNbtAt(this.root, segments);
  }

  setPath(path, tag) {
    const segments = toSegments(path);
    if (segments.length === 0) throw new McstructureError('cannot replace the document root through an NBT path', 'NBT_PATH_ROOT');
    const first = segments[0];
    if (first.kind === 'key' && PROTECTED_ROOT_KEYS.has(first.name)) {
      throw new McstructureError(
        `NBT path ${JSON.stringify(first.name)} controls the file format and cannot be edited directly; use a format-aware operation`,
        'MCSTRUCTURE_PROTECTED_FIELD',
      );
    }
    if (first.kind === 'key' && first.name === 'structure') {
      if (segments.length === 1 && !(tag instanceof CompoundTag)) {
        throw new McstructureError('the structure field must remain a compound', 'MCSTRUCTURE_INVALID_TYPE');
      }
      if (this.compressed) {
        if (segments.length === 1) {
          this.inner.tag = tag;
        } else {
          setNbtAt(this.inner.tag, segments.slice(1), tag);
        }
        this.markStructureDirty();
        return;
      }
      if (segments.length === 1) {
        this.root.set('structure', tag);
      } else {
        setNbtAt(this.root, segments, tag);
      }
      this.markStructureDirty();
      this.markRootDirty();
      return;
    }
    setNbtAt(this.root, segments, tag);
    this.markRootDirty();
  }

  deletePath(path) {
    const segments = toSegments(path);
    if (segments.length === 0) throw new McstructureError('cannot delete the NBT root', 'NBT_PATH_ROOT');
    const first = segments[0];
    if (first.kind === 'key' && PROTECTED_ROOT_KEYS.has(first.name)) {
      throw new McstructureError(
        `NBT path ${JSON.stringify(first.name)} controls the file format and cannot be deleted`,
        'MCSTRUCTURE_PROTECTED_FIELD',
      );
    }
    if (first.kind === 'key' && first.name === 'structure') {
      if (segments.length === 1) {
        throw new McstructureError('the structure field cannot be deleted', 'MCSTRUCTURE_PROTECTED_FIELD');
      }
      if (this.compressed) {
        deleteNbtAt(this.inner.tag, segments.slice(1));
        this.markStructureDirty();
      } else {
        deleteNbtAt(this.root, segments);
        this.markStructureDirty();
        this.markRootDirty();
      }
      return;
    }
    deleteNbtAt(this.root, segments);
    this.markRootDirty();
  }
}

function toSegments(path) {
  if (typeof path === 'string') return parseNbtPath(path);
  if (Array.isArray(path)) return path;
  throw new McstructureError('NBT path must be a string or parsed segments', 'NBT_PATH_SYNTAX');
}

/**
 * Parse a .mcstructure byte payload.
 * @param {Buffer|Uint8Array} input
 * @param {object} [options]
 * @returns {McstructureDocument}
 */
export function parseMcstructure(input, options = {}) {
  const nbtOptions = { ...DEFAULT_NBT_LIMITS, ...(options.nbt ?? options) };
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let nbt;
  try {
    nbt = parseNbt(bytes, nbtOptions);
  } catch (error) {
    throw new McstructureError(`failed to parse NBT: ${error.message}`, 'MCSTRUCTURE_NBT_INVALID');
  }
  if (nbt.type !== TAG.COMPOUND || !(nbt.tag instanceof CompoundTag)) {
    throw new McstructureError('the root of a .mcstructure file must be a compound', 'MCSTRUCTURE_ROOT_TYPE');
  }
  const root = nbt.tag;
  const formatVersion = requireIntField(root, 'format_version', 'format_version');
  if (formatVersion !== 1 && formatVersion !== 2) {
    throw new McstructureError(
      `unsupported .mcstructure format_version ${formatVersion}; supported versions are 1 and 2`,
      'MCSTRUCTURE_FORMAT_VERSION',
    );
  }

  let compression = 0;
  const compressionTag = root.get('compression');
  if (compressionTag !== undefined) {
    if (!(compressionTag instanceof IntTag)) {
      throw new McstructureError('root compression field must be an int', 'MCSTRUCTURE_INVALID_TYPE');
    }
    compression = compressionTag.value;
    if (compression !== 0 && compression !== 1) {
      throw new McstructureError(`unsupported structure compression flag ${compression}`, 'MCSTRUCTURE_COMPRESSION');
    }
  }

  const rawStructure = root.get('structure');
  if (rawStructure === undefined) {
    throw new McstructureError('missing required root field "structure"', 'MCSTRUCTURE_MISSING_FIELD');
  }

  let compressed = false;
  let inner = null;
  let innerFraming = null;
  let originalInnerBytes = null;

  if (rawStructure instanceof CompoundTag) {
    if (compression === 1) {
      throw new McstructureError(
        'compression is 1 but the structure field is not compressed',
        'MCSTRUCTURE_COMPRESSION_INVALID',
      );
    }
  } else if (rawStructure instanceof ByteArrayTag) {
    if (compression !== 1) {
      throw new McstructureError(
        'the structure field is compressed but the compression field is not 1',
        'MCSTRUCTURE_COMPRESSION_INVALID',
      );
    }
    compressed = true;
    let decoded;
    try {
      decoded = inflateSync(rawStructure.value, {
        maxOutputLength: options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES,
      });
    } catch (error) {
      throw new McstructureError(`failed to decompress the structure field: ${error.message}`, 'MCSTRUCTURE_ZLIB_INVALID');
    }
    originalInnerBytes = decoded;
    const parsed = parseInnerStructure(decoded, nbtOptions);
    inner = parsed.file;
    innerFraming = parsed.framing;
    if (formatVersion === 1) {
      // Version 1 does not officially support compression. Keep reading it,
      // but validation reports the mismatch so callers can see it.
    }
  } else {
    throw new McstructureError(
      `structure field must be a compound or a compressed byte array, got ${nbtTypeName(rawStructure?.type)}`,
      'MCSTRUCTURE_STRUCTURE_TYPE',
    );
  }

  const doc = new McstructureDocument({
    sourcePath: options.sourcePath ?? null,
    originalBytes: bytes,
    nbt,
    root,
    formatVersion,
    compression,
    compressed,
    inner,
    innerFraming,
    originalInnerBytes,
    limits: nbtOptions,
  });

  const structureRoot = doc.getStructureRoot();
  if (!(structureRoot instanceof CompoundTag)) {
    throw new McstructureError('structure field must resolve to a compound', 'MCSTRUCTURE_STRUCTURE_TYPE');
  }
  return doc;
}

function parseInnerStructure(decoded, nbtOptions) {
  const fullRoot = () => {
    if (decoded.length === 0 || decoded[0] !== TAG.COMPOUND) {
      throw new McstructureError('compressed payload does not begin with a compound root', 'MCSTRUCTURE_INNER_ROOT');
    }
    const file = parseNbt(decoded, nbtOptions);
    if (file.type !== TAG.COMPOUND || !(file.tag instanceof CompoundTag)) {
      throw new McstructureError('compressed root is not a compound', 'MCSTRUCTURE_INNER_ROOT');
    }
    return { file, framing: 'root' };
  };
  const bare = () => {
    const parsed = parseNbtCompoundPayload(decoded, nbtOptions);
    const file = new NbtFile(TAG.COMPOUND, '', parsed.tag, { consumed: parsed.consumed });
    return { file, framing: 'bare' };
  };

  const attempts = [];
  const run = (label, fn) => {
    try {
      return fn();
    } catch (error) {
      attempts.push(`${label}: ${error.message}`);
      return null;
    }
  };

  // A full NBT root starts with 0x0A. Bare compound payloads usually start
  // with the first child tag (commonly 0x09 for block_indices), but a bare
  // compound whose first child is a compound can also start with 0x0A, so both
  // shapes are tried and the remaining bytes must be consumed exactly.
  if (decoded.length > 0 && decoded[0] === TAG.COMPOUND) {
    const first = run('full root', fullRoot);
    if (first) return first;
    const second = run('bare compound', bare);
    if (second) return second;
  } else {
    const first = run('bare compound', bare);
    if (first) return first;
    const second = run('full root', fullRoot);
    if (second) return second;
  }
  throw new McstructureError(
    `compressed structure payload is not valid NBT (${attempts.join('; ')})`,
    'MCSTRUCTURE_INNER_NBT_INVALID',
  );
}

/**
 * Serialize the current document to bytes, retaining the original file bytes
 * when nothing has changed.
 * @param {McstructureDocument} doc
 * @param {{compressionLevel?: number}} [options]
 * @returns {Buffer}
 */
export function serializeDocument(doc, options = {}) {
  if (!doc.rootDirty && !doc.structureDirty) return doc.originalBytes;

  let rootDirty = doc.rootDirty;
  if (doc.structureDirty && doc.compressed) {
    if (!doc.inner || !(doc.inner.tag instanceof CompoundTag)) {
      throw new McstructureError('compressed structure root is missing', 'MCSTRUCTURE_CORRUPT');
    }
    const innerBytes = doc.innerFraming === 'bare'
      ? encodeNbtCompoundPayload(doc.inner.tag)
      : encodeNbt(new NbtFile(TAG.COMPOUND, doc.inner.name, doc.inner.tag, { nameBytes: doc.inner.nameBytes }));
    if (!doc.originalInnerBytes || Buffer.compare(innerBytes, doc.originalInnerBytes) !== 0) {
      const level = options.compressionLevel;
      if (level !== undefined && (!Number.isInteger(level) || level < 0 || level > MAX_COMPRESSION_LEVEL)) {
        throw new McstructureError('compressionLevel must be an integer from 0 to 9', 'MCSTRUCTURE_COMPRESSION_LEVEL');
      }
      const compressed = deflateSync(innerBytes, level === undefined ? undefined : { level });
      doc.root.set('structure', new ByteArrayTag(compressed));
      rootDirty = true;
    }
  } else if (doc.structureDirty && !doc.compressed) {
    // Structure edits mutate the root compound in place, but mark it dirty
    // explicitly in case an edit path bypassed the normal marker.
    rootDirty = true;
  }

  if (!rootDirty) return doc.originalBytes;
  const file = new NbtFile(doc.nbt.type, doc.nbt.name, doc.root, { nameBytes: doc.nbt.nameBytes });
  return encodeNbt(file);
}

export function getStructureRoot(doc) {
  if (doc.compressed) {
    const tag = doc.inner?.tag;
    if (!(tag instanceof CompoundTag)) {
      throw new McstructureError('structure field must resolve to a compound', 'MCSTRUCTURE_STRUCTURE_TYPE');
    }
    return tag;
  }
  const tag = doc.root.get('structure');
  if (!(tag instanceof CompoundTag)) {
    throw new McstructureError('structure field must resolve to a compound', 'MCSTRUCTURE_STRUCTURE_TYPE');
  }
  return tag;
}

export function getRootTag(doc) {
  return doc.root;
}

export function getSize(doc) {
  return readIntList3(doc.root.get('size'), 'size');
}

export function getOrigin(doc) {
  return readIntList3(doc.root.get('structure_world_origin'), 'structure_world_origin');
}

export function readIntList3(tag, fieldName) {
  if (!(tag instanceof ListTag) || tag.elementType !== TAG.INT || tag.items.length !== 3) {
    throw new McstructureError(`root field ${fieldName} must be a list of three ints`, 'MCSTRUCTURE_INVALID_FIELD');
  }
  const values = tag.items.map((item) => item.value);
  if (!values.every((v) => Number.isInteger(v))) {
    throw new McstructureError(`root field ${fieldName} contains a non-integer`, 'MCSTRUCTURE_INVALID_FIELD');
  }
  return values;
}

export function setSize(doc, size) {
  assertTriple(size, 'size');
  setIntList3(doc.root, 'size', size);
  doc.markRootDirty();
}

export function setOrigin(doc, origin) {
  assertTriple(origin, 'origin');
  setIntList3(doc.root, 'structure_world_origin', origin);
  doc.markRootDirty();
}

function assertTriple(value, name) {
  if (!Array.isArray(value) || value.length !== 3 || !value.every((v) => Number.isSafeInteger(v))) {
    throw new McstructureError(`${name} must contain three safe integers`, 'MCSTRUCTURE_INVALID_FIELD');
  }
}

function setIntList3(root, field, values) {
  const existing = root.get(field);
  if (existing instanceof ListTag && existing.elementType === TAG.INT && existing.items.length === 3) {
    for (let i = 0; i < 3; i++) existing.items[i].value = values[i];
    return;
  }
  root.set(
    field,
    new ListTag(TAG.INT, values.map((value) => new IntTag(value))),
  );
}

export function getPaletteRoot(doc) {
  const structure = getStructureRoot(doc);
  const palette = structure.get('palette');
  if (!(palette instanceof CompoundTag)) {
    throw new McstructureError('structure.palette must be a compound', 'MCSTRUCTURE_INVALID_PALETTE');
  }
  const def = palette.get('default');
  if (!(def instanceof CompoundTag)) {
    throw new McstructureError('structure.palette.default must be a compound', 'MCSTRUCTURE_INVALID_PALETTE');
  }
  return def;
}

export function getPaletteList(doc) {
  const palette = getPaletteRoot(doc);
  const list = palette.get('block_palette');
  if (!(list instanceof ListTag)) {
    throw new McstructureError('structure.palette.default.block_palette must be a list', 'MCSTRUCTURE_INVALID_PALETTE');
  }
  if (list.items.length > 0 && !(list.items[0] instanceof CompoundTag)) {
    throw new McstructureError('block_palette entries must be compounds', 'MCSTRUCTURE_INVALID_PALETTE');
  }
  return list;
}

export function ensureBlockPositionData(doc) {
  const palette = getPaletteRoot(doc);
  const existing = palette.get('block_position_data');
  if (existing instanceof CompoundTag) return existing;
  if (existing !== undefined) {
    throw new McstructureError('block_position_data must be a compound', 'MCSTRUCTURE_INVALID_POSITION_DATA');
  }
  const bpd = new CompoundTag();
  palette.set('block_position_data', bpd);
  return bpd;
}

export function getBlockPositionData(doc) {
  const palette = getPaletteRoot(doc);
  const bpd = palette.get('block_position_data');
  if (bpd === undefined) return null;
  if (!(bpd instanceof CompoundTag)) {
    throw new McstructureError('block_position_data must be a compound', 'MCSTRUCTURE_INVALID_POSITION_DATA');
  }
  return bpd;
}

export function getEntitiesTag(doc) {
  const structure = getStructureRoot(doc);
  const entities = structure.get('entities');
  if (!(entities instanceof ListTag)) {
    throw new McstructureError('structure.entities must be a list', 'MCSTRUCTURE_INVALID_ENTITIES');
  }
  if (entities.items.length > 0) {
    for (const entity of entities.items) {
      if (!(entity instanceof CompoundTag)) {
        throw new McstructureError('entity entries must be compounds', 'MCSTRUCTURE_INVALID_ENTITIES');
      }
    }
  }
  return entities;
}

export function getLayers(doc) {
  const structure = getStructureRoot(doc);
  const container = structure.get('block_indices');
  if (!(container instanceof ListTag)) {
    throw new McstructureError('structure.block_indices must be a list of layers', 'MCSTRUCTURE_INVALID_INDICES');
  }
  if (doc.formatVersion === 1) {
    if (container.items.length !== 2) {
      throw new McstructureError(
        `format_version 1 requires exactly two block layers, found ${container.items.length}`,
        'MCSTRUCTURE_INVALID_INDICES',
      );
    }
    for (const layer of container.items) {
      if (!(layer instanceof ListTag) || layer.elementType !== TAG.INT) {
        throw new McstructureError('format_version 1 layers must be lists of ints', 'MCSTRUCTURE_INVALID_INDICES');
      }
    }
  } else {
    if (container.items.length < 1 || container.items.length > 2) {
      throw new McstructureError(
        `format_version 2 requires one or two block layers, found ${container.items.length}`,
        'MCSTRUCTURE_INVALID_INDICES',
      );
    }
    for (const layer of container.items) {
      if (!(layer instanceof IntArrayTag)) {
        throw new McstructureError('format_version 2 layers must be int arrays', 'MCSTRUCTURE_INVALID_INDICES');
      }
    }
  }
  return { container, layers: container.items };
}

export function getLayerValue(layerTag, index) {
  if (layerTag instanceof ListTag) {
    if (layerTag.elementType !== TAG.INT) {
      throw new McstructureError('block layer list does not contain ints', 'MCSTRUCTURE_INVALID_INDICES');
    }
    if (index < 0 || index >= layerTag.items.length) {
      throw new McstructureError(`block index ${index} is out of range`, 'MCSTRUCTURE_INDEX_OUT_OF_RANGE');
    }
    return layerTag.items[index].value;
  }
  if (layerTag instanceof IntArrayTag) {
    if (index < 0 || index >= layerTag.value.length) {
      throw new McstructureError(`block index ${index} is out of range`, 'MCSTRUCTURE_INDEX_OUT_OF_RANGE');
    }
    return layerTag.value[index];
  }
  throw new McstructureError('unknown block layer representation', 'MCSTRUCTURE_INVALID_INDICES');
}

export function setLayerValue(layerTag, index, value) {
  if (!Number.isInteger(value) || value < -1 || value > 0x7fffffff) {
    throw new McstructureError(`invalid block palette index ${value}`, 'MCSTRUCTURE_INVALID_VALUE');
  }
  if (layerTag instanceof ListTag) {
    if (index < 0 || index >= layerTag.items.length) {
      throw new McstructureError(`block index ${index} is out of range`, 'MCSTRUCTURE_INDEX_OUT_OF_RANGE');
    }
    layerTag.items[index].value = value;
    return;
  }
  if (layerTag instanceof IntArrayTag) {
    if (index < 0 || index >= layerTag.value.length) {
      throw new McstructureError(`block index ${index} is out of range`, 'MCSTRUCTURE_INDEX_OUT_OF_RANGE');
    }
    layerTag.value[index] = value;
    return;
  }
  throw new McstructureError('unknown block layer representation', 'MCSTRUCTURE_INVALID_INDICES');
}

export function getLayerValues(layerTag) {
  if (layerTag instanceof ListTag) {
    const out = new Int32Array(layerTag.items.length);
    for (let i = 0; i < layerTag.items.length; i++) out[i] = layerTag.items[i].value;
    return out;
  }
  if (layerTag instanceof IntArrayTag) return new Int32Array(layerTag.value);
  throw new McstructureError('unknown block layer representation', 'MCSTRUCTURE_INVALID_INDICES');
}

/**
 * Replace all block layers with new full arrays. This is used by crop,
 * rotation, mirror, and paste after they have produced new dimensions.
 * @param {McstructureDocument} doc
 * @param {Int32Array[]|number[][]} layers
 */
export function replaceLayers(doc, layers) {
  if (doc.formatVersion === 1 && layers.length !== 2) {
    throw new McstructureError('format_version 1 requires exactly two layers', 'MCSTRUCTURE_INVALID_INDICES');
  }
  if (doc.formatVersion === 2 && (layers.length < 1 || layers.length > 2)) {
    throw new McstructureError('format_version 2 requires one or two layers', 'MCSTRUCTURE_INVALID_INDICES');
  }
  const container = new ListTag(doc.formatVersion === 1 ? TAG.LIST : TAG.INT_ARRAY);
  for (const values of layers) {
    if (doc.formatVersion === 1) {
      const list = new ListTag(TAG.INT);
      for (let i = 0; i < values.length; i++) list.add(new IntTag(values[i]));
      container.add(list);
    } else {
      container.add(new IntArrayTag(new Int32Array(values)));
    }
  }
  const structure = getStructureRoot(doc);
  structure.set('block_indices', container);
  doc.markStructureDirty();
}

export function blockIndex(x, y, z, size) {
  return (x * size[1] + y) * size[2] + z;
}

export function blockCoords(index, size) {
  const z = index % size[2];
  const rest = (index - z) / size[2];
  const y = rest % size[1];
  const x = (rest - y) / size[1];
  return [x, y, z];
}

export function flatIndexToPosition(index, size) {
  return blockCoords(index, size);
}

export function positionToFlatIndex(x, y, z, size) {
  return blockIndex(x, y, z, size);
}

export function localToWorld(doc, local) {
  const origin = getOrigin(doc);
  return [origin[0] + local[0], origin[1] + local[1], origin[2] + local[2]];
}

export function worldToLocal(doc, world) {
  const origin = getOrigin(doc);
  return [world[0] - origin[0], world[1] - origin[1], world[2] - origin[2]];
}

export function positionInBounds(pos, size) {
  return pos[0] >= 0 && pos[0] < size[0] && pos[1] >= 0 && pos[1] < size[1] && pos[2] >= 0 && pos[2] < size[2];
}

export function normalizeBox(box) {
  if (!Array.isArray(box) || box.length !== 6 || !box.every((v) => Number.isSafeInteger(v))) {
    throw new McstructureError('box must be [x1,y1,z1,x2,y2,z2] with integer coordinates', 'MCSTRUCTURE_INVALID_BOX');
  }
  const [x1, y1, z1, x2, y2, z2] = box;
  return [
    Math.min(x1, x2), Math.min(y1, y2), Math.min(z1, z2),
    Math.max(x1, x2), Math.max(y1, y2), Math.max(z1, z2),
  ];
}

export function assertThat(condition, message, code = 'MCSTRUCTURE_ASSERTION') {
  if (!condition) throw new McstructureError(message, code);
}

export function requireIntField(root, field, label) {
  const tag = root.get(field);
  if (!(tag instanceof IntTag)) {
    throw new McstructureError(`root field ${label} must be an int`, 'MCSTRUCTURE_INVALID_FIELD');
  }
  return tag.value;
}

export function expectEntityList(doc) {
  return getEntitiesTag(doc);
}

export function findRootFieldOrder(root, field) {
  return root.entries.findIndex((entry) => entry.name === field);
}

export function ensureStringField(compound, field, value, label = field) {
  const existing = compound.get(field);
  if (existing !== undefined && !(existing instanceof StringTag)) {
    throw new McstructureError(`${label} must be a string`, 'MCSTRUCTURE_INVALID_FIELD');
  }
  if (existing instanceof StringTag) {
    existing.value = String(value);
    return existing;
  }
  const tag = new StringTag(String(value));
  compound.set(field, tag);
  return tag;
}

export function setCompoundInt(compound, field, value, label = field) {
  const existing = compound.get(field);
  if (existing !== undefined && !(existing instanceof IntTag)) {
    throw new McstructureError(`${label} must be an int`, 'MCSTRUCTURE_INVALID_FIELD');
  }
  if (existing instanceof IntTag) {
    existing.value = value;
    return existing;
  }
  const tag = new IntTag(value);
  compound.set(field, tag);
  return tag;
}

export function getEntityPos(entity) {
  const tag = entity.get('Pos');
  if (!(tag instanceof ListTag) || tag.elementType !== TAG.FLOAT || tag.items.length !== 3) {
    return null;
  }
  return tag.items.map((v) => v.value);
}

export function getEntityRotation(entity) {
  const tag = entity.get('Rotation');
  if (!(tag instanceof ListTag) || tag.elementType !== TAG.FLOAT || tag.items.length < 2) {
    return null;
  }
  return [tag.items[0].value, tag.items[1].value];
}

export function getBlockEntityDataAt(doc, localPos) {
  const size = getSize(doc);
  if (!positionInBounds(localPos, size)) return null;
  const bpd = getBlockPositionData(doc);
  if (!bpd) return null;
  const index = blockIndex(localPos[0], localPos[1], localPos[2], size);
  const entry = bpd.get(String(index));
  if (!(entry instanceof CompoundTag)) return null;
  const be = entry.get('block_entity_data');
  return be instanceof CompoundTag ? be : null;
}

/** Imported lazily through an accessor to avoid duplicating path parsing logic. */
export function getNbtPathSegments(path) {
  return parseNbtPath(path);
}

// Re-exported so callers that only import the document module can inspect a
// single NBT tag without reaching into the codec module every time.
export { getNbtPath };
