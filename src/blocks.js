/**
 * Block-level primitives over a parsed McstructureDocument.
 *
 * Coordinate convention: all block operations use local structure coordinates
 * (x in 0..sizeX-1, y in 0..sizeY-1, z in 0..sizeZ-1). Callers convert world
 * coordinates before reaching this module.
 */

import {
  CompoundTag,
  TAG,
} from './nbt.js';
import {
  blockIndex,
  ensureBlockPositionData,
  getBlockPositionData,
  getLayers,
  getLayerValue,
  getOrigin,
  getPaletteList,
  getSize,
  normalizeBox,
  positionInBounds,
  setLayerValue,
} from './document.js';
import { McstructureError } from './errors.js';
import {
  commandBlockKind,
} from './command-blocks.js';
import {
  createCommandBlockEntity,
  syncCommandBlockConditional,
} from './command-entity.js';
import {
  analyzePaletteStyle,
  findPaletteEntry,
  getPaletteEntryInfo,
  normalizeBlockSpec,
  resolveBlockSpec,
} from './palette.js';

const MAX_FILL_CELLS = 4_000_000;

/**
 * Read-side view with a stable palette lookup array. Palette additions made
 * after creating the view are not present in `view.palette`; create a fresh
 * view after mutating the palette.
 */
export function createBlockView(doc) {
  const size = getSize(doc);
  const { layers } = getLayers(doc);
  const list = getPaletteList(doc);
  const palette = new Array(list.items.length);
  for (let i = 0; i < list.items.length; i++) palette[i] = getPaletteEntryInfo(doc, i);
  const bpd = getBlockPositionData(doc);
  return { doc, size, layers, palette, paletteList: list, bpd };
}

export function blockInfoForValue(view, value) {
  if (value === -1) return null;
  if (!Number.isInteger(value) || value < -1) {
    return { index: -1, invalid: true, paletteIndex: value, name: null, states: {}, commandBlockKind: null };
  }
  const info = view.palette[value];
  if (!info) {
    return { index: -1, invalid: true, paletteIndex: value, name: null, states: {}, commandBlockKind: null };
  }
  return info;
}

export function getBlockInfoAtIndex(view, flatIndex, layer = 0) {
  const layerTag = view.layers[layer];
  if (!layerTag) throw new McstructureError(`layer ${layer} does not exist`, 'MCSTRUCTURE_LAYER_OUT_OF_RANGE');
  const value = getLayerValue(layerTag, flatIndex);
  return { paletteIndex: value, info: blockInfoForValue(view, value) };
}

function requireLayer(view, layer) {
  if (!Number.isInteger(layer) || layer < 0 || layer >= view.layers.length) {
    throw new McstructureError(
      `layer ${layer} does not exist; this file has ${view.layers.length} block layer(s)`,
      'MCSTRUCTURE_LAYER_OUT_OF_RANGE',
    );
  }
  return view.layers[layer];
}

function ensureEntry(bpd, key) {
  let entry = bpd.get(key);
  if (!(entry instanceof CompoundTag)) {
    entry = new CompoundTag();
    bpd.set(key, entry);
  }
  return entry;
}

function pruneEmptyEntry(bpd, key) {
  if (!bpd) return;
  const entry = bpd.get(key);
  if (entry instanceof CompoundTag && entry.entries.length === 0) {
    bpd.remove(key);
  }
}

/**
 * Apply block-entity lifecycle rules after a primary-layer block changed.
 * Returns true when block-entity/tick data changed.
 */
function updatePrimaryBlockEntity(view, local, flatPosition, oldInfo, newInfo) {
  const doc = view.doc;
  const key = String(flatPosition);
  let bpd = getBlockPositionData(doc);
  const oldEntry = bpd instanceof CompoundTag ? bpd.get(key) : undefined;
  const oldBe = oldEntry instanceof CompoundTag ? oldEntry.get('block_entity_data') : undefined;
  const oldKind = oldInfo?.commandBlockKind ?? null;
  const newKind = newInfo?.commandBlockKind ?? null;
  const oldName = oldInfo?.name ?? null;
  const newName = newInfo?.name ?? null;

  if (newKind) {
    if (oldKind && oldBe instanceof CompoundTag) {
      return syncCommandBlockConditional(oldBe, newInfo.states);
    }
    if (!bpd) bpd = ensureBlockPositionData(doc);
    const entry = ensureEntry(bpd, key);
    if (!oldKind) entry.remove('tick_queue_data');
    const blockEntity = createCommandBlockEntity(doc, local, newInfo.states, newKind);
    entry.set('block_entity_data', blockEntity);
    return true;
  }

  if (oldName !== newName || oldKind !== null) {
    if (bpd) {
      const entry = bpd.get(key);
      if (entry instanceof CompoundTag) {
        let changed = false;
        if (entry.get('block_entity_data') !== undefined) {
          entry.remove('block_entity_data');
          changed = true;
        }
        if (entry.get('tick_queue_data') !== undefined) {
          entry.remove('tick_queue_data');
          changed = true;
        }
        pruneEmptyEntry(bpd, key);
        return changed;
      }
    }
  }
  return false;
}

function stringifyConditional(be) {
  const tag = be.get('conditionalMode');
  return tag && typeof tag.value === 'number' ? String(tag.value) : '';
}

function applyBlockValue(view, local, layerIndex, flatPosition, targetIndex, targetInfo, oldInfo) {
  const layerTag = view.layers[layerIndex];
  if (!layerTag) throw new McstructureError(`layer ${layerIndex} does not exist`, 'MCSTRUCTURE_LAYER_OUT_OF_RANGE');
  const oldValue = getLayerValue(layerTag, flatPosition);
  setLayerValue(layerTag, flatPosition, targetIndex);
  let blockEntityChanged = false;
  if (layerIndex === 0) {
    blockEntityChanged = updatePrimaryBlockEntity(view, local, flatPosition, oldInfo, targetInfo);
  }
  return { oldValue, blockEntityChanged };
}

export function setBlockAt(doc, localPos, blockSpec, options = {}) {
  const size = getSize(doc);
  if (!positionInBounds(localPos, size)) {
    throw new McstructureError(
      `block position ${JSON.stringify(localPos)} is outside the structure bounds ${JSON.stringify(size)}`,
      'MCSTRUCTURE_INDEX_OUT_OF_RANGE',
    );
  }
  const layer = options.layer ?? 0;
  const { layers } = getLayers(doc);
  if (!Number.isInteger(layer) || layer < 0 || layer >= layers.length) {
    throw new McstructureError(`layer ${layer} does not exist`, 'MCSTRUCTURE_LAYER_OUT_OF_RANGE');
  }
  const warnings = [];
  const resolution = resolveBlockSpec(doc, blockSpec, { warnings });
  const view = createBlockView(doc);
  requireLayer(view, layer);
  const targetInfo = resolution.index === -1 ? null : view.palette[resolution.index];
  if (targetInfo === undefined) {
    throw new McstructureError(`resolved palette index ${resolution.index} is not present`, 'MCSTRUCTURE_PALETTE_INDEX');
  }
  const flatPosition = blockIndex(localPos[0], localPos[1], localPos[2], view.size);
  const oldValue = getLayerValue(view.layers[layer], flatPosition);
  const oldInfo = blockInfoForValue(view, oldValue);
  const applied = applyBlockValue(view, localPos, layer, flatPosition, resolution.index, targetInfo, oldInfo);
  const changed = oldValue !== resolution.index || applied.blockEntityChanged;
  if (changed) doc.markStructureDirty();
  return {
    oldPaletteIndex: oldValue,
    newPaletteIndex: resolution.index,
    oldInfo,
    newInfo: targetInfo,
    paletteCreated: resolution.created,
    blockEntityChanged: applied.blockEntityChanged,
    changed,
    warnings,
  };
}

/**
 * Fill an inclusive box with one block spec. If `options.match` is supplied,
 * only cells currently holding that exact block spec are replaced. A caller
 * with a name/state-subset filter can pass `options.matchIndices` (a Set of
 * palette indices, optionally including -1 for void) instead.
 */
export function fillBlocks(doc, box, blockSpec, options = {}) {
  const [x1, y1, z1, x2, y2, z2] = normalizeBox(box);
  const size = getSize(doc);
  for (const value of [x1, y1, z1, x2, y2, z2]) {
    if (!Number.isSafeInteger(value)) throw new McstructureError('fill box contains a non-integer coordinate', 'MCSTRUCTURE_INVALID_BOX');
  }
  if (x1 < 0 || y1 < 0 || z1 < 0 || x2 >= size[0] || y2 >= size[1] || z2 >= size[2]) {
    throw new McstructureError(
      `fill box ${JSON.stringify(box)} is outside the structure bounds ${JSON.stringify(size)}`,
      'MCSTRUCTURE_INDEX_OUT_OF_RANGE',
    );
  }
  const cells = (x2 - x1 + 1) * (y2 - y1 + 1) * (z2 - z1 + 1);
  if (cells > MAX_FILL_CELLS) {
    throw new McstructureError(
      `fill region contains ${cells} cells, above the ${MAX_FILL_CELLS} safety limit; split it into smaller edits`,
      'MCSTRUCTURE_FILL_TOO_LARGE',
    );
  }
  const layer = options.layer ?? 0;
  const { layers } = getLayers(doc);
  if (!Number.isInteger(layer) || layer < 0 || layer >= layers.length) {
    throw new McstructureError(`layer ${layer} does not exist; this file has ${layers.length} block layer(s)`, 'MCSTRUCTURE_LAYER_OUT_OF_RANGE');
  }

  let matchIndices = null;
  if (options.matchIndices !== undefined) {
    matchIndices = options.matchIndices instanceof Set ? options.matchIndices : new Set(options.matchIndices);
    if (matchIndices.size === 0) {
      return { changed: 0, scanned: 0, matched: 0, paletteCreated: false, warnings: [] };
    }
  } else if (options.match !== undefined) {
    const matchIndex = resolveExistingBlockSpecIndex(doc, options.match);
    if (matchIndex === null) {
      return { changed: 0, scanned: 0, matched: 0, paletteCreated: false, warnings: [] };
    }
    matchIndices = new Set([matchIndex]);
  }

  // Do not create a target palette entry when a filtered fill matches no
  // cells. Stop at the first match; the real fill pass below counts all cells.
  if (matchIndices !== null) {
    let anyMatch = false;
    for (let x = x1; x <= x2 && !anyMatch; x++) {
      for (let y = y1; y <= y2 && !anyMatch; y++) {
        for (let z = z1; z <= z2; z++) {
          const flatPosition = blockIndex(x, y, z, size);
          if (matchIndices.has(getLayerValue(layers[layer], flatPosition))) {
            anyMatch = true;
            break;
          }
        }
      }
    }
    if (!anyMatch) {
      return { changed: 0, scanned: cells, matched: 0, paletteCreated: false, warnings: [] };
    }
  }

  const warnings = [];
  const resolution = resolveBlockSpec(doc, blockSpec, { warnings });
  const view = createBlockView(doc);
  requireLayer(view, layer);
  const targetInfo = resolution.index === -1 ? null : view.palette[resolution.index];

  let changed = 0;
  let scanned = 0;
  let matched = 0;
  for (let x = x1; x <= x2; x++) {
    for (let y = y1; y <= y2; y++) {
      for (let z = z1; z <= z2; z++) {
        scanned++;
        const flatPosition = blockIndex(x, y, z, size);
        const oldValue = getLayerValue(view.layers[layer], flatPosition);
        if (matchIndices !== null && !matchIndices.has(oldValue)) continue;
        matched++;
        const oldInfo = blockInfoForValue(view, oldValue);
        let didChange = oldValue !== resolution.index;
        if (didChange || (layer === 0 && targetInfo?.commandBlockKind)) {
          const applied = applyBlockValue(view, [x, y, z], layer, flatPosition, resolution.index, targetInfo, oldInfo);
          didChange = didChange || applied.blockEntityChanged;
        }
        if (didChange) changed++;
      }
    }
  }
  if (changed > 0) doc.markStructureDirty();
  return { changed, scanned, matched, paletteCreated: resolution.created, warnings };
}

/**
 * Return the existing palette index for a block spec, or null if that block
 * does not occur in the palette. This never creates a palette entry.
 */
export function resolveExistingBlockSpecIndex(doc, blockSpec) {
  const normalized = typeof blockSpec === 'string' || blockSpec?.kind === undefined
    ? normalizeBlockSpec(blockSpec)
    : blockSpec;
  if (normalized.kind === 'void') return -1;
  if (normalized.kind === 'paletteIndex') {
    const list = getPaletteList(doc);
    if (normalized.paletteIndex < 0 || normalized.paletteIndex >= list.items.length) {
      throw new McstructureError(`paletteIndex ${normalized.paletteIndex} is outside the palette`, 'MCSTRUCTURE_PALETTE_INDEX');
    }
    return normalized.paletteIndex;
  }
  const index = findPaletteEntry(doc, normalized.name, normalized.states);
  return index === -1 ? null : index;
}

export function getWorldPosition(doc, localPos) {
  const origin = getOrigin(doc);
  return [origin[0] + localPos[0], origin[1] + localPos[1], origin[2] + localPos[2]];
}

export { commandBlockKind };
