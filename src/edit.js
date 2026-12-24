/**
 * Batch edit operations for mcstructure_edit.
 *
 * Operations are applied sequentially against one in-memory document. Nothing
 * is written here; callers validate and persist the resulting bytes.
 */

import { McstructureError } from './errors.js';
import { parseSnbt } from './snbt.js';
import { NbtTag, TAG, nbtTypeName } from './nbt.js';
import {
  normalizeBox,
  getOrigin,
} from './document.js';
import { setBlockAt, fillBlocks, getWorldPosition } from './blocks.js';
import { resolveBlockFilter } from './palette.js';
import { updateCommandBlockAt } from './commands.js';
import { setEntityPosition, setEntityRotation, removeEntity } from './entities.js';
import { nbtTagsEqual } from './nbt-compare.js';

const OPERATION_SHAPES = {
  set_block: { required: ['at', 'block'], allowed: ['type', 'at', 'block', 'layer'] },
  fill: { required: ['from', 'to', 'block'], allowed: ['type', 'from', 'to', 'block', 'layer', 'match'] },
  set_command_block: { required: ['at', 'updates'], allowed: ['type', 'at', 'updates'] },
  set_nbt: { required: ['nbtPath', 'value'], allowed: ['type', 'nbtPath', 'value'] },
  delete_nbt: { required: ['nbtPath'], allowed: ['type', 'nbtPath'] },
  set_entity_position: { required: ['index', 'pos'], allowed: ['type', 'index', 'pos'] },
  set_entity_rotation: { required: ['index', 'rotation'], allowed: ['type', 'index', 'rotation'] },
  delete_entity: { required: ['index'], allowed: ['type', 'index'] },
};

function validateLocalPosition(value, label) {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isSafeInteger)) {
    throw new McstructureError(`${label} must be an array of three integers [x, y, z]`, 'MCSTRUCTURE_INVALID_OPERATION');
  }
  return value;
}

function validateBlockCoordinates(value, label, frame, doc) {
  const pos = validateLocalPosition(value, label);
  if (frame === 'world') {
    const origin = getOrigin(doc);
    return [pos[0] - origin[0], pos[1] - origin[1], pos[2] - origin[2]];
  }
  return pos;
}

function withWorldPosition(doc, node) {
  return { ...node, worldAt: getWorldPosition(doc, node.at) };
}

function summarizeBlockInfo(info) {
  if (info === null || info === undefined) return { kind: 'void' };
  if (info.invalid) return { kind: 'invalid', paletteIndex: info.paletteIndex };
  return {
    name: info.name,
    states: info.states,
    commandBlockKind: info.commandBlockKind ?? null,
  };
}

function assertShape(operation, index) {
  if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
    throw new McstructureError(`operation ${index + 1} must be an object`, 'MCSTRUCTURE_INVALID_OPERATION');
  }
  if (typeof operation.type !== 'string') {
    throw new McstructureError(`operation ${index + 1} is missing a string type`, 'MCSTRUCTURE_INVALID_OPERATION');
  }
  const shape = OPERATION_SHAPES[operation.type];
  if (!shape) {
    throw new McstructureError(`operation ${index + 1} has unknown type ${JSON.stringify(operation.type)}`, 'MCSTRUCTURE_INVALID_OPERATION');
  }
  for (const key of Object.keys(operation)) {
    if (!shape.allowed.includes(key)) {
      throw new McstructureError(
        `operation ${index + 1} (${operation.type}) has unexpected field ${JSON.stringify(key)}`,
        'MCSTRUCTURE_INVALID_OPERATION',
      );
    }
  }
  for (const key of shape.required) {
    if (!Object.hasOwn(operation, key)) {
      throw new McstructureError(
        `operation ${index + 1} (${operation.type}) requires field ${JSON.stringify(key)}`,
        'MCSTRUCTURE_INVALID_OPERATION',
      );
    }
  }
}

function parseSnbtTag(value, label) {
  if (typeof value !== 'string') {
    throw new McstructureError(`${label} must be an SNBT string`, 'MCSTRUCTURE_INVALID_OPERATION');
  }
  const tag = parseSnbt(value);
  if (!(tag instanceof NbtTag) || tag.type === TAG.END) {
    throw new McstructureError(`${label} did not produce an NBT value`, 'MCSTRUCTURE_INVALID_OPERATION');
  }
  return tag;
}

function getEntityOrigin(doc) {
  return getOrigin(doc);
}

/**
 * Apply an array of operations in order.
 * @param {object} doc parsed McstructureDocument
 * @param {object[]} operations
 * @param {{frame?: 'local'|'world', maxOperations?: number, signal?: AbortSignal}} options
 */
export function applyEditOperations(doc, operations, options = {}) {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new McstructureError('operations must be a non-empty array', 'MCSTRUCTURE_INVALID_OPERATION');
  }
  const maxOperations = options.maxOperations ?? 1000;
  if (operations.length > maxOperations) {
    throw new McstructureError(`at most ${maxOperations} operations are allowed in one call`, 'MCSTRUCTURE_TOO_MANY_OPERATIONS');
  }
  const frame = options.frame ?? 'local';
  if (frame !== 'local' && frame !== 'world') {
    throw new McstructureError('frame must be "local" or "world"', 'MCSTRUCTURE_INVALID_OPERATION');
  }

  const results = [];
  let changed = false;
  let paletteTouched = false;
  let commandTouched = false;
  let topologyChanged = false;
  let entityTouched = false;
  let nbtTouched = false;

  for (let index = 0; index < operations.length; index++) {
    const operation = operations[index];
    assertShape(operation, index);
    if (options.signal?.aborted) {
      throw new McstructureError('operation cancelled', 'MCSTRUCTURE_ABORTED');
    }
    try {
      let result;
      switch (operation.type) {
        case 'set_block': {
          const local = validateBlockCoordinates(operation.at, 'at', frame, doc);
          const layer = operation.layer ?? 0;
          if (!Number.isInteger(layer)) throw new McstructureError('layer must be 0 or 1', 'MCSTRUCTURE_INVALID_OPERATION');
          const applied = setBlockAt(doc, local, operation.block, { layer });
          result = {
            type: 'set_block',
            at: local,
            worldAt: getWorldPosition(doc, local),
            layer,
            changed: applied.changed,
            paletteCreated: applied.paletteCreated,
            blockEntityChanged: applied.blockEntityChanged,
            oldPaletteIndex: applied.oldPaletteIndex,
            newPaletteIndex: applied.newPaletteIndex,
            old: summarizeBlockInfo(applied.oldInfo),
            new: summarizeBlockInfo(applied.newInfo),
            warnings: applied.warnings,
          };
          changed ||= applied.changed || applied.paletteCreated;
          paletteTouched ||= applied.paletteCreated;
          break;
        }
        case 'fill': {
          const from = validateBlockCoordinates(operation.from, 'from', frame, doc);
          const to = validateBlockCoordinates(operation.to, 'to', frame, doc);
          const localBox = normalizeBox([from[0], from[1], from[2], to[0], to[1], to[2]]);
          const layer = operation.layer ?? 0;
          if (!Number.isInteger(layer)) throw new McstructureError('layer must be 0 or 1', 'MCSTRUCTURE_INVALID_OPERATION');
          let matchIndices;
          if (Object.hasOwn(operation, 'match')) {
            const filter = resolveBlockFilter(doc, operation.match);
            if (filter !== null) matchIndices = filter;
          }
          const applied = fillBlocks(doc, localBox, operation.block, { layer, matchIndices });
          const worldFrom = getWorldPosition(doc, [localBox[0], localBox[1], localBox[2]]);
          const worldTo = getWorldPosition(doc, [localBox[3], localBox[4], localBox[5]]);
          result = {
            type: 'fill',
            from: [localBox[0], localBox[1], localBox[2]],
            to: [localBox[3], localBox[4], localBox[5]],
            worldFrom,
            worldTo,
            layer,
            changed: applied.changed > 0,
            cellsChanged: applied.changed,
            scanned: applied.scanned,
            matched: applied.matched,
            paletteCreated: applied.paletteCreated,
            warnings: applied.warnings,
          };
          changed ||= applied.changed > 0 || applied.paletteCreated;
          paletteTouched ||= applied.paletteCreated;
          break;
        }
        case 'set_command_block': {
          const local = validateBlockCoordinates(operation.at, 'at', frame, doc);
          const updated = updateCommandBlockAt(doc, local, operation.updates);
          const worldAt = getWorldPosition(doc, local);
          result = {
            type: 'set_command_block',
            at: local,
            worldAt,
            layer: updated.layer,
            changed: updated.changed,
            changedFields: updated.changedFields,
            topologyChanged: updated.topologyChanged,
            paletteCreated: updated.paletteCreated,
            createdBlockEntity: updated.createdBlockEntity,
            paletteIndex: updated.paletteIndex,
            before: withWorldPosition(doc, updated.before),
            after: withWorldPosition(doc, updated.after),
            warnings: updated.warnings,
          };
          changed ||= updated.changed || updated.paletteCreated || updated.createdBlockEntity;
          paletteTouched ||= updated.paletteCreated;
          commandTouched = true;
          topologyChanged ||= updated.topologyChanged;
          break;
        }
        case 'set_nbt': {
          const tag = parseSnbtTag(operation.value, 'value');
          let same = false;
          try {
            same = nbtTagsEqual(doc.getPath(operation.nbtPath), tag);
          } catch {
            same = false;
          }
          if (!same) doc.setPath(operation.nbtPath, tag);
          result = {
            type: 'set_nbt',
            nbtPath: operation.nbtPath,
            changed: !same,
            valueType: nbtTypeName(tag.type),
          };
          changed ||= !same;
          nbtTouched ||= !same;
          break;
        }
        case 'delete_nbt': {
          doc.deletePath(operation.nbtPath);
          result = { type: 'delete_nbt', nbtPath: operation.nbtPath, changed: true };
          changed = true;
          nbtTouched = true;
          break;
        }
        case 'set_entity_position': {
          const applied = setEntityPosition(doc, operation.index, operation.pos);
          const origin = getEntityOrigin(doc);
          result = {
            type: 'set_entity_position',
            index: applied.index,
            changed: applied.changed,
            pos: applied.pos,
            localPos: [applied.pos[0] - origin[0], applied.pos[1] - origin[1], applied.pos[2] - origin[2]],
            warnings: applied.warnings,
          };
          changed ||= applied.changed;
          entityTouched = true;
          break;
        }
        case 'set_entity_rotation': {
          const applied = setEntityRotation(doc, operation.index, operation.rotation);
          result = {
            type: 'set_entity_rotation',
            index: applied.index,
            changed: applied.changed,
            rotation: applied.rotation,
            warnings: applied.warnings,
          };
          changed ||= applied.changed;
          entityTouched = true;
          break;
        }
        case 'delete_entity': {
          const removed = removeEntity(doc, operation.index);
          result = { type: 'delete_entity', ...removed, changed: true };
          changed = true;
          entityTouched = true;
          break;
        }
        default:
          throw new McstructureError(`unsupported operation ${JSON.stringify(operation.type)}`, 'MCSTRUCTURE_INVALID_OPERATION');
      }
      results.push({ operationIndex: index, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new McstructureError(
        `operation ${index + 1} (${operation.type}) failed: ${message}`,
        error && typeof error === 'object' && 'code' in error ? error.code : 'MCSTRUCTURE_OPERATION_FAILED',
        { operationIndex: index, operationType: operation.type, cause: message },
      );
    }
  }

  return {
    results,
    changed,
    paletteTouched,
    commandTouched,
    topologyChanged,
    entityTouched,
    nbtTouched,
  };
}
