/**
 * Structural validation for .mcstructure documents.
 *
 * Validation is deliberately separate from NBT decoding so diagnostics can
 * report several independent structural problems in one pass. Errors block a
 * normal save; warnings are preserved and surfaced to the caller.
 */

import {
  ByteTag,
  CompoundTag,
  IntArrayTag,
  IntTag,
  ListTag,
  ShortTag,
  StringTag,
  TAG,
  nbtTypeName,
} from './nbt.js';
import {
  blockCoords,
  getStructureRoot,
  readIntList3,
} from './document.js';

const MAX_UI_ISSUES = 200;

export function validateDocument(doc) {
  const errors = [];
  const warnings = [];
  const addError = (code, path, message) => {
    if (errors.length < MAX_UI_ISSUES) errors.push({ code, path, message });
  };
  const addWarning = (code, path, message) => {
    if (warnings.length < MAX_UI_ISSUES) warnings.push({ code, path, message });
  };

  const root = doc.root;
  const actualFormat = root.get('format_version');
  if (!(actualFormat instanceof IntTag) || ![1, 2].includes(actualFormat.value)) {
    addError('MCSTRUCTURE_FORMAT_VERSION', 'format_version', 'format_version must be the int 1 or 2');
  } else if (actualFormat.value !== doc.formatVersion) {
    addError('MCSTRUCTURE_FORMAT_CHANGED', 'format_version', 'format_version no longer matches the loaded document');
  }

  const compressionTag = root.get('compression');
  if (compressionTag !== undefined) {
    if (!(compressionTag instanceof IntTag)) {
      addError('MCSTRUCTURE_COMPRESSION', 'compression', 'compression must be an int');
    } else if (compressionTag.value !== 0 && compressionTag.value !== 1) {
      addError('MCSTRUCTURE_COMPRESSION', 'compression', 'compression must be 0 or 1');
    } else if (compressionTag.value !== doc.compression) {
      addError('MCSTRUCTURE_COMPRESSION_CHANGED', 'compression', 'compression no longer matches the loaded document');
    }
  }
  if (doc.formatVersion === 1 && doc.compressed) {
    addWarning('MCSTRUCTURE_V1_COMPRESSED', 'structure', 'compression is not part of the published format_version 1 layout');
  }

  let size = null;
  try {
    size = readIntList3(root.get('size'), 'size');
    if (size.some((v) => v <= 0)) {
      addError('MCSTRUCTURE_SIZE', 'size', 'all three structure dimensions must be positive');
      size = null;
    } else if (!Number.isSafeInteger(size[0] * size[1] * size[2])) {
      addError('MCSTRUCTURE_SIZE', 'size', 'structure dimensions describe too many blocks');
      size = null;
    }
  } catch (error) {
    addError('MCSTRUCTURE_SIZE', 'size', error.message);
  }

  let origin = null;
  try {
    origin = readIntList3(root.get('structure_world_origin'), 'structure_world_origin');
  } catch (error) {
    addError('MCSTRUCTURE_ORIGIN', 'structure_world_origin', error.message);
  }

  let structure = null;
  if (doc.compressed) {
    if (!doc.inner || !(doc.inner.tag instanceof CompoundTag)) {
      addError('MCSTRUCTURE_COMPRESSED_ROOT', 'structure', 'compressed structure payload is missing or invalid');
    }
  } else if (!(root.get('structure') instanceof CompoundTag)) {
    addError('MCSTRUCTURE_STRUCTURE', 'structure', 'structure must be a compound');
  }
  try {
    structure = getStructureRoot(doc);
  } catch (error) {
    addError('MCSTRUCTURE_STRUCTURE', 'structure', error.message);
  }

  const volume = size ? size[0] * size[1] * size[2] : null;
  let palette = null;
  let paletteEntries = null;
  let paletteLength = 0;

  if (structure) {
    palette = structure.get('palette');
    if (!(palette instanceof CompoundTag)) {
      addError('MCSTRUCTURE_PALETTE', 'structure.palette', 'structure.palette must be a compound');
      palette = null;
    }
  }

  if (palette) {
    const def = palette.get('default');
    if (!(def instanceof CompoundTag)) {
      addError('MCSTRUCTURE_PALETTE', 'structure.palette.default', 'palette.default must be a compound');
    } else {
      const list = def.get('block_palette');
      if (!(list instanceof ListTag)) {
        addError('MCSTRUCTURE_PALETTE', 'structure.palette.default.block_palette', 'block_palette must be a list');
      } else if (list.items.length > 0 && list.elementType !== TAG.COMPOUND) {
        addError('MCSTRUCTURE_PALETTE', 'structure.palette.default.block_palette', 'block_palette entries must be compounds');
      } else {
        paletteEntries = list.items;
        paletteLength = list.items.length;
        let missingStateCount = 0;
        let missingVersionCount = 0;
        for (let i = 0; i < list.items.length; i++) {
          const entry = list.items[i];
          const p = `structure.palette.default.block_palette[${i}]`;
          if (!(entry instanceof CompoundTag)) {
            addError('MCSTRUCTURE_PALETTE_ENTRY', p, 'palette entry must be a compound');
            continue;
          }
          const name = entry.get('name');
          if (!(name instanceof StringTag)) {
            addError('MCSTRUCTURE_PALETTE_NAME', `${p}.name`, 'palette entry name must be a string');
          }
          const states = entry.get('states');
          if (!(states instanceof CompoundTag)) {
            if (states === undefined) missingStateCount++;
            else addError('MCSTRUCTURE_PALETTE_STATES', `${p}.states`, 'palette entry states must be a compound');
          }
          const version = entry.get('version');
          if (version === undefined) missingVersionCount++;
          else if (!(version instanceof IntTag)) {
            addWarning('MCSTRUCTURE_PALETTE_VERSION', `${p}.version`, 'palette entry version is not an int');
          }
          const val = entry.get('val');
          if (val !== undefined && !(val instanceof IntTag) && !(val instanceof ShortTag) && !(val instanceof ByteTag)) {
            addWarning('MCSTRUCTURE_PALETTE_VAL', `${p}.val`, 'palette entry val is not an integer tag');
          }
        }
        if (missingStateCount > 0) {
          addWarning(
            'MCSTRUCTURE_PALETTE_STATES',
            'structure.palette.default.block_palette',
            `${missingStateCount} palette entries omit the states field`,
          );
        }
        if (missingVersionCount > 0) {
          addWarning(
            'MCSTRUCTURE_PALETTE_VERSION',
            'structure.palette.default.block_palette',
            `${missingVersionCount} palette entries omit the version field`,
          );
        }
      }

      const bpd = def.get('block_position_data');
      if (bpd !== undefined) {
        if (!(bpd instanceof CompoundTag)) {
          addError('MCSTRUCTURE_POSITION_DATA', 'structure.palette.default.block_position_data', 'block_position_data must be a compound');
        } else {
          validateBlockPositionData(bpd, volume, addError, addWarning);
        }
      }
    }
  }

  if (size && structure) {
    const container = structure.get('block_indices');
    if (!(container instanceof ListTag)) {
      addError('MCSTRUCTURE_INDICES', 'structure.block_indices', 'block_indices must be a list of layers');
    } else if (doc.formatVersion === 1) {
      if (container.items.length !== 2) {
        addError(
          'MCSTRUCTURE_INDICES',
          'structure.block_indices',
          `format_version 1 requires exactly two layers, found ${container.items.length}`,
        );
      }
      for (let layerIndex = 0; layerIndex < container.items.length; layerIndex++) {
        const layer = container.items[layerIndex];
        const path = `structure.block_indices[${layerIndex}]`;
        if (!(layer instanceof ListTag) || layer.elementType !== TAG.INT) {
          addError('MCSTRUCTURE_INDICES', path, 'format_version 1 layers must be lists of ints');
          continue;
        }
        if (layer.items.length !== volume) {
          addError(
            'MCSTRUCTURE_INDICES_LENGTH',
            path,
            `layer has ${layer.items.length} entries; expected ${volume} from size`,
          );
        }
        validateIndexRange(layer, layerIndex, layer.items.length, volume, size, paletteLength, addWarning);
      }
    } else {
      if (container.items.length < 1 || container.items.length > 2) {
        addError(
          'MCSTRUCTURE_INDICES',
          'structure.block_indices',
          `format_version 2 requires one or two layers, found ${container.items.length}`,
        );
      }
      for (let layerIndex = 0; layerIndex < container.items.length; layerIndex++) {
        const layer = container.items[layerIndex];
        const path = `structure.block_indices[${layerIndex}]`;
        if (!(layer instanceof IntArrayTag)) {
          addError('MCSTRUCTURE_INDICES', path, 'format_version 2 layers must be int arrays');
          continue;
        }
        if (layer.value.length !== volume) {
          addError(
            'MCSTRUCTURE_INDICES_LENGTH',
            path,
            `layer has ${layer.value.length} entries; expected ${volume} from size`,
          );
        }
        validateIndexRange(layer, layerIndex, layer.value.length, volume, size, paletteLength, addWarning);
      }
    }
  }

  if (structure) {
    const entities = structure.get('entities');
    if (!(entities instanceof ListTag)) {
      addError('MCSTRUCTURE_ENTITIES', 'structure.entities', 'structure.entities must be a list');
    } else if (entities.items.length > 0 && entities.elementType !== TAG.COMPOUND) {
      addError('MCSTRUCTURE_ENTITIES', 'structure.entities', 'entity entries must be compounds');
    } else {
      for (let i = 0; i < entities.items.length; i++) {
        const entity = entities.items[i];
        const p = `structure.entities[${i}]`;
        if (!(entity instanceof CompoundTag)) continue;
        const ident = entity.get('identifier');
        if (!(ident instanceof StringTag)) {
          addWarning('MCSTRUCTURE_ENTITY_IDENTIFIER', p, 'entity has no string identifier');
        }
        const pos = entity.get('Pos');
        if (!(pos instanceof ListTag) || pos.items.length !== 3 || ![TAG.FLOAT, TAG.DOUBLE].includes(pos.elementType)) {
          addWarning('MCSTRUCTURE_ENTITY_POS', p, 'entity Pos is not a three-element float or double list');
        }
      }
    }
  }

  if (origin && structure) {
    // A bpd entry may point at a position inside the bounds but the bounds
    // themselves were validated above. Nothing further is required here.
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    errorCount: errors.length,
    warningCount: warnings.length,
  };
}

function validateIndexRange(layer, layerIndex, length, volume, size, paletteLength, addWarning) {
  let invalidCount = 0;
  const samples = [];
  const limit = Math.min(length, volume);
  for (let i = 0; i < limit; i++) {
    const value = layer instanceof ListTag ? layer.items[i].value : layer.value[i];
    if (value < -1 || value >= paletteLength) {
      invalidCount++;
      if (samples.length < 5) {
        samples.push(blockCoords(i, size).join(','));
      }
    }
  }
  if (invalidCount > 0) {
    addWarning(
      'MCSTRUCTURE_INDEX_RANGE',
      `structure.block_indices[${layerIndex}]`,
      `${invalidCount} entries use palette indices outside -1..${paletteLength - 1}; the game treats them as air (first at local ${samples.join('; ')})`,
    );
  }
}

function validateBlockPositionData(bpd, volume, addError, addWarning) {
  let badKeyCount = 0;
  let outOfRangeCount = 0;
  let badEntryCount = 0;
  let badEntityCount = 0;
  let badTickQueueCount = 0;
  const keySamples = [];
  for (const entry of bpd.entries) {
    const key = entry.name;
    const value = entry.tag;
    const path = `structure.palette.default.block_position_data[${JSON.stringify(key)}]`;
    let index = null;
    if (/^\d+$/.test(key)) {
      index = Number(key);
      if (!Number.isSafeInteger(index)) index = null;
    }
    if (index === null) {
      badKeyCount++;
      if (keySamples.length < 5) keySamples.push(key);
    } else if (volume !== null && index >= volume) {
      outOfRangeCount++;
      if (keySamples.length < 5) keySamples.push(key);
    }
    if (!(value instanceof CompoundTag)) {
      badEntryCount++;
      continue;
    }
    const be = value.get('block_entity_data');
    if (be !== undefined && !(be instanceof CompoundTag)) badEntityCount++;
    const tq = value.get('tick_queue_data');
    if (tq !== undefined && !(tq instanceof ListTag)) badTickQueueCount++;
    if (tq instanceof ListTag && tq.items.length > 0 && tq.elementType !== TAG.COMPOUND) {
      badTickQueueCount++;
    }
  }
  if (badKeyCount > 0) {
    addWarning(
      'MCSTRUCTURE_POSITION_KEY',
      'structure.palette.default.block_position_data',
      `${badKeyCount} block_position_data keys are not non-negative decimal block indices (examples: ${keySamples.slice(0, 5).join(', ')})`,
    );
  }
  if (outOfRangeCount > 0) {
    addWarning(
      'MCSTRUCTURE_POSITION_RANGE',
      'structure.palette.default.block_position_data',
      `${outOfRangeCount} block_position_data entries point outside the structure bounds`,
    );
  }
  if (badEntryCount > 0) {
    addError(
      'MCSTRUCTURE_POSITION_ENTRY',
      'structure.palette.default.block_position_data',
      `${badEntryCount} block_position_data entries are not compounds`,
    );
  }
  if (badEntityCount > 0) {
    addError(
      'MCSTRUCTURE_BLOCK_ENTITY',
      'structure.palette.default.block_position_data',
      `${badEntityCount} block_entity_data values are not compounds`,
    );
  }
  if (badTickQueueCount > 0) {
    addError(
      'MCSTRUCTURE_TICK_QUEUE',
      'structure.palette.default.block_position_data',
      `${badTickQueueCount} tick_queue_data values are not compound lists`,
    );
  }
}
