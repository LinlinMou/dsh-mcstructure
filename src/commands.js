/**
 * Command-block discovery, chain topology, and command-specific editing.
 *
 * A chain edge follows Bedrock's rule: a command block (impulse, repeating, or
 * chain) triggers the chain command block it is facing. Conditional mode looks
 * at the command block behind the block (opposite its facing direction), which
 * is why chain topology and conditional diagnostics are modelled separately.
 */

import {
  ByteTag,
  CompoundTag,
  IntArrayTag,
  IntTag,
  ListTag,
  LongTag,
  ShortTag,
  StringTag,
} from './nbt.js';
import { McstructureError } from './errors.js';
import {
  blockCoords,
  getLayerValue,
  setLayerValue,
} from './document.js';
import { createBlockView } from './blocks.js';
import {
  commandBlockKind,
  commandBlockName,
  facingName,
  facingVector,
  parseFacing,
} from './command-blocks.js';
import {
  ensureCommandBlockEntity,
  syncCommandBlockConditional,
} from './command-entity.js';
import {
  normalizeBlockSpec,
  resolveBlockSpec,
} from './palette.js';

const UPDATE_FIELDS = new Set([
  'command',
  'customName',
  'conditional',
  'commandBlockType',
  'facing',
  'tickDelay',
  'executeOnFirstTick',
  'trackOutput',
]);

const COMMAND_TEXT_LIMIT = 32500;
const NBT_STRING_BYTE_LIMIT = 65535;

function positionKey(pos) {
  return `${pos[0]},${pos[1]},${pos[2]}`;
}

function comparePositions(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function compareNodes(a, b) {
  return comparePositions(a.at, b.at);
}

function normalizeLocalPosition(localPos) {
  if (!Array.isArray(localPos) || localPos.length !== 3 || !localPos.every((v) => Number.isInteger(v))) {
    throw new McstructureError('block position must be an array of three integers [x, y, z]', 'MCSTRUCTURE_INVALID_POSITION');
  }
  return localPos;
}

function parseConditionalState(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' && Number.isInteger(value) && (value === 0 || value === 1)) return value;
  return null;
}

function parseConditionalInput(value, fieldName = 'conditional') {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' && Number.isInteger(value) && (value === 0 || value === 1)) return value;
  throw new McstructureError(`${fieldName} must be true/false or 0/1`, 'MCSTRUCTURE_INVALID_COMMAND_FIELD');
}

function parseFacingInput(value) {
  const facing = parseFacing(value);
  if (facing === null) {
    throw new McstructureError('facing must be 0..5 or down/up/north/south/west/east', 'MCSTRUCTURE_INVALID_COMMAND_FIELD');
  }
  return facing;
}

function parseBooleanInput(value, fieldName) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && (value === 0 || value === 1)) return value !== 0;
  throw new McstructureError(`${fieldName} must be true/false or 0/1`, 'MCSTRUCTURE_INVALID_COMMAND_FIELD');
}

function parseCommandBlockTypeInput(value) {
  if (typeof value !== 'string') {
    throw new McstructureError('commandBlockType must be impulse, chain, or repeating', 'MCSTRUCTURE_INVALID_COMMAND_FIELD');
  }
  const kind = commandBlockKind(value) ?? (['impulse', 'chain', 'repeating'].includes(value.trim().toLowerCase()) ? value.trim().toLowerCase() : null);
  if (!kind) {
    throw new McstructureError('commandBlockType must be impulse, chain, or repeating', 'MCSTRUCTURE_INVALID_COMMAND_FIELD');
  }
  return kind;
}

function assertNbtString(value, fieldName) {
  if (typeof value !== 'string') {
    throw new McstructureError(`${fieldName} must be a string`, 'MCSTRUCTURE_INVALID_COMMAND_FIELD');
  }
  if (Buffer.byteLength(value, 'utf8') > NBT_STRING_BYTE_LIMIT) {
    throw new McstructureError(`${fieldName} exceeds the NBT string limit of ${NBT_STRING_BYTE_LIMIT} UTF-8 bytes`, 'MCSTRUCTURE_INVALID_COMMAND_FIELD');
  }
}

function integerTagValue(tag) {
  if (tag instanceof ByteTag || tag instanceof ShortTag || tag instanceof IntTag) return tag.value;
  if (tag instanceof LongTag) {
    const value = typeof tag.value === 'bigint' ? tag.value : BigInt(tag.value);
    if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
    return null;
  }
  return null;
}

function readIntegerField(be, key, warnings) {
  const tag = be.get(key);
  if (tag === undefined) return null;
  const value = integerTagValue(tag);
  if (value === null) warnings.push(`${key} is not an integer tag`);
  return value;
}

function readBooleanField(be, key, warnings) {
  const value = readIntegerField(be, key, warnings);
  if (value === null) return null;
  return value !== 0;
}

function readStringField(be, key, warnings, { optional = true, warnWhenMissing = false } = {}) {
  const tag = be.get(key);
  if (tag === undefined) {
    if (warnWhenMissing) warnings.push(`block entity is missing ${key}`);
    return null;
  }
  if (tag instanceof StringTag) return tag.value;
  if (!optional) warnings.push(`${key} is not a TAG_String`);
  else warnings.push(`${key} is not a TAG_String`);
  return null;
}

function buildCommandNode(doc, view, flatIndex, layerIndex, paletteIndex, info, options = {}) {
  const local = blockCoords(flatIndex, view.size);
  const warnings = [];
  const states = info.states ?? {};

  let conditionalBit = parseConditionalState(states.conditional_bit);
  if (states.conditional_bit === undefined) warnings.push('conditional_bit state is missing');
  else if (conditionalBit === null) warnings.push('conditional_bit state is not 0 or 1');
  if (conditionalBit === null) conditionalBit = null;

  let facingDirection = parseFacing(states.facing_direction);
  if (states.facing_direction === undefined) warnings.push('facing_direction state is missing');
  else if (facingDirection === null) warnings.push('facing_direction state is invalid');
  if (facingDirection === null) facingDirection = null;

  const entry = view.bpd instanceof CompoundTag ? view.bpd.get(String(flatIndex)) : undefined;
  const blockEntityTag = entry instanceof CompoundTag ? entry.get('block_entity_data') : undefined;
  const be = blockEntityTag instanceof CompoundTag ? blockEntityTag : null;
  if (!be) {
    if (entry !== undefined && !(entry instanceof CompoundTag)) warnings.push('block_position_data entry is not a TAG_Compound');
    else if (blockEntityTag !== undefined && !(blockEntityTag instanceof CompoundTag)) warnings.push('block_entity_data is not a TAG_Compound');
    else warnings.push('missing block_entity_data');
  }

  let command = null;
  let customName = null;
  let tickDelay = null;
  let executeOnFirstTick = null;
  let trackOutput = null;
  let lastOutput = null;
  let conditionalMode = null;

  if (be) {
    command = readStringField(be, 'Command', warnings, { warnWhenMissing: true });
    customName = readStringField(be, 'CustomName', warnings);
    tickDelay = readIntegerField(be, 'TickDelay', warnings);
    executeOnFirstTick = readBooleanField(be, 'ExecuteOnFirstTick', warnings);
    trackOutput = readBooleanField(be, 'TrackOutput', warnings);
    conditionalMode = readIntegerField(be, 'conditionalMode', warnings);
    if (options.includeLastOutput) lastOutput = readStringField(be, 'LastOutput', warnings);

    if (conditionalBit !== null && conditionalMode !== null && conditionalBit !== conditionalMode) {
      warnings.push(`block state conditional_bit is ${conditionalBit} but block entity conditionalMode is ${conditionalMode}`);
    }
  }

  if (options.extraWarnings?.length) warnings.push(...options.extraWarnings);

  const node = {
    at: local,
    layer: layerIndex,
    paletteIndex,
    blockType: info.commandBlockKind,
    blockName: info.name,
    facing: facingDirection === null ? null : facingName(facingDirection),
    facingDirection,
    conditional: conditionalBit === null ? null : conditionalBit !== 0,
    conditionalBit,
    tickDelay,
    executeOnFirstTick,
    trackOutput,
    blockEntityPresent: be !== null,
    warnings,
  };

  if (options.includeCommands) {
    node.command = command;
    node.customName = customName;
  }
  if (options.includeLastOutput) node.lastOutput = lastOutput;

  Object.defineProperty(node, '_flatIndex', {
    value: flatIndex,
    enumerable: false,
    configurable: true,
  });
  return node;
}

function locateCommandBlock(doc, localPos) {
  const local = normalizeLocalPosition(localPos);
  const view = createBlockView(doc);
  if (local[0] < 0 || local[1] < 0 || local[2] < 0 || local[0] >= view.size[0] || local[1] >= view.size[1] || local[2] >= view.size[2]) {
    throw new McstructureError(
      `block position ${JSON.stringify(local)} is outside structure bounds ${JSON.stringify(view.size)}`,
      'MCSTRUCTURE_INDEX_OUT_OF_RANGE',
    );
  }
  const flatIndex = (local[0] * view.size[1] + local[1]) * view.size[2] + local[2];
  const matches = [];
  for (let layerIndex = 0; layerIndex < view.layers.length; layerIndex++) {
    const value = getLayerValue(view.layers[layerIndex], flatIndex);
    const info = value >= 0 ? view.palette[value] : undefined;
    if (info?.commandBlockKind) {
      matches.push({ layerIndex, paletteIndex: value, info });
    }
  }
  if (matches.length === 0) {
    throw new McstructureError(
      `there is no command block at local position ${JSON.stringify(local)}`,
      'MCSTRUCTURE_NOT_COMMAND_BLOCK',
    );
  }
  const warnings = [];
  if (matches.length > 1) {
    warnings.push(
      `multiple command blocks occupy local position ${JSON.stringify(local)} in layers ${matches.map((m) => m.layerIndex).join(', ')}; using layer ${matches[0].layerIndex}`,
    );
  }
  return { view, local, flatIndex, ...matches[0], warnings };
}

/**
 * Read one command block by local position. Throws when the position does not
 * contain a command block.
 */
export function getCommandBlockAt(doc, localPos, options = {}) {
  const found = locateCommandBlock(doc, localPos);
  return buildCommandNode(doc, found.view, found.flatIndex, found.layerIndex, found.paletteIndex, found.info, {
    includeCommands: options.includeCommands !== false,
    includeLastOutput: options.includeLastOutput === true,
    extraWarnings: found.warnings,
  });
}

function layerArrayLength(layerTag) {
  if (layerTag instanceof ListTag) return layerTag.items.length;
  if (layerTag instanceof IntArrayTag) return layerTag.value.length;
  throw new McstructureError('block_indices layer is neither a TAG_List nor a TAG_Int_Array', 'MCSTRUCTURE_INVALID_BLOCK_INDICES');
}

function layerArrayValueAt(layerTag, index) {
  if (layerTag instanceof ListTag) {
    const tag = layerTag.items[index];
    if (tag instanceof IntTag) return tag.value;
    throw new McstructureError('block_indices list contains a non-integer tag', 'MCSTRUCTURE_INVALID_BLOCK_INDICES');
  }
  return layerTag.value[index];
}

/**
 * Scan the whole structure and return every command block grouped into chains
 * and standalone blocks. All coordinates are local to the structure.
 */
export function analyzeCommandChains(doc, options = {}) {
  const view = createBlockView(doc);
  const size = view.size;
  const volume = size[0] * size[1] * size[2];
  const commandPalette = new Map();
  for (const info of view.palette) {
    if (info.commandBlockKind) commandPalette.set(info.index, info);
  }

  const nodes = [];
  const byFlat = new Map();
  const byPos = new Map();
  const analysisWarnings = [];
  const includeCommands = options.includeCommands === true;
  const includeLastOutput = options.includeLastOutput === true;

  for (let layerIndex = 0; layerIndex < view.layers.length; layerIndex++) {
    const layerTag = view.layers[layerIndex];
    const length = layerArrayLength(layerTag);
    if (length !== volume) {
      throw new McstructureError(
        `block_indices layer ${layerIndex} has ${length} entries but size implies ${volume}`,
        'MCSTRUCTURE_INVALID_BLOCK_INDICES',
      );
    }
    for (let flatIndex = 0; flatIndex < volume; flatIndex++) {
      const paletteIndex = layerArrayValueAt(layerTag, flatIndex);
      const info = commandPalette.get(paletteIndex);
      if (!info) continue;
      if (byFlat.has(flatIndex)) {
        const existing = byFlat.get(flatIndex);
        analysisWarnings.push(
          `duplicate command block at local ${JSON.stringify(existing.at)} in layer ${layerIndex}; keeping the first layer`,
        );
        continue;
      }
      const node = buildCommandNode(doc, view, flatIndex, layerIndex, paletteIndex, info, {
        includeCommands,
        includeLastOutput,
      });
      nodes.push(node);
      byFlat.set(flatIndex, node);
      byPos.set(positionKey(node.at), node);
    }
  }

  const nextByFlat = new Map();
  const prevByFlat = new Map(nodes.map((node) => [node._flatIndex, []]));
  for (const node of nodes) {
    const vector = facingVector(node.facingDirection);
    if (!vector) continue;
    const nextPos = [node.at[0] + vector[0], node.at[1] + vector[1], node.at[2] + vector[2]];
    const target = byPos.get(positionKey(nextPos));
    if (!target) continue;
    // Only chain command blocks are triggered by the block pointing at them.
    if (target.blockType !== 'chain') continue;
    nextByFlat.set(node._flatIndex, target._flatIndex);
    prevByFlat.get(target._flatIndex).push(node._flatIndex);
  }

  for (const node of nodes) {
    const previous = prevByFlat.get(node._flatIndex);
    if (previous.length > 1) {
      node.warnings.push(`${previous.length} command blocks point into this command block`);
    }
    if (node.blockType === 'chain' && previous.length === 0) {
      node.warnings.push('chain command block has no incoming command block within this structure');
    }
    if (node.conditional === true) {
      const vector = facingVector(node.facingDirection);
      if (vector) {
        const behind = [node.at[0] - vector[0], node.at[1] - vector[1], node.at[2] - vector[2]];
        if (!byPos.has(positionKey(behind))) {
          node.warnings.push('conditional command block has no command block behind it within this structure');
        }
      }
    }
  }

  // Union-find over trigger edges.
  const parent = new Map(nodes.map((node) => [node._flatIndex, node._flatIndex]));
  const find = (flat) => {
    let root = flat;
    while (parent.get(root) !== root) root = parent.get(root);
    let current = flat;
    while (parent.get(current) !== current) {
      const next = parent.get(current);
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent.set(rootB, rootA);
  };
  for (const [from, to] of nextByFlat) union(from, to);

  const groups = new Map();
  for (const node of nodes) {
    const root = find(node._flatIndex);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(node._flatIndex);
  }

  const chains = [];
  const standalone = [];

  for (const flatMembers of groups.values()) {
    const members = flatMembers.map((flat) => byFlat.get(flat));
    const edgeCount = flatMembers.reduce((count, flat) => count + (nextByFlat.has(flat) ? 1 : 0), 0);
    const roots = flatMembers.filter((flat) => prevByFlat.get(flat).length === 0);
    const hasMerge = flatMembers.some((flat) => prevByFlat.get(flat).length > 1);
    const hasCycle = edgeCount >= flatMembers.length;

    if (members.length === 1 && edgeCount === 0) {
      standalone.push(members[0]);
      continue;
    }

    const chainWarnings = [];
    if (roots.length > 1) chainWarnings.push('multiple command blocks start this chain');
    if (hasCycle) chainWarnings.push('cycle detected in command chain');
    if (hasMerge) chainWarnings.push('multiple command blocks point into the same block');
    const linear = roots.length === 1 && !hasCycle && !hasMerge && edgeCount === members.length - 1;

    // Kahn-style ordering: all upstream blocks come before the blocks they
    // trigger. For linear chains this is exactly execution order. Nodes left
    // over after a cycle are appended in coordinate order with a warning.
    const indegree = new Map(flatMembers.map((flat) => [flat, prevByFlat.get(flat).length]));
    const ready = flatMembers
      .filter((flat) => indegree.get(flat) === 0)
      .sort((a, b) => compareNodes(byFlat.get(a), byFlat.get(b)));
    const orderFlats = [];
    const orderSet = new Set();
    let readyHead = 0;
    while (readyHead < ready.length) {
      const flat = ready[readyHead++];
      if (orderSet.has(flat)) continue;
      orderSet.add(flat);
      orderFlats.push(flat);
      const target = nextByFlat.get(flat);
      if (target !== undefined && indegree.has(target)) {
        const remaining = indegree.get(target) - 1;
        indegree.set(target, remaining);
        if (remaining === 0) ready.push(target);
      }
    }
    const leftovers = flatMembers
      .filter((flat) => !orderSet.has(flat))
      .sort((a, b) => compareNodes(byFlat.get(a), byFlat.get(b)));
    orderFlats.push(...leftovers);

    const orderedNodes = orderFlats.map((flat) => byFlat.get(flat));
    for (let index = 0; index < orderedNodes.length; index++) {
      orderedNodes[index].indexInChain = index;
    }
    const anchor = orderedNodes[0].at.slice();
    chains.push({
      anchor,
      linear,
      warnings: chainWarnings,
      nodes: orderedNodes,
    });
  }

  chains.sort((a, b) => comparePositions(a.anchor, b.anchor));
  standalone.sort(compareNodes);
  for (let index = 0; index < chains.length; index++) {
    const chain = chains[index];
    chain.id = `chain@${chain.anchor.join(',')}`;
    chain.nodeCount = chain.nodes.length;
    chain.indexInChains = index;
  }
  for (const node of standalone) {
    if (node.warnings.length === 0) {
      // Nothing to add: standalone impulse/repeating blocks are legitimate.
    }
  }

  const blockTypeCounts = { impulse: 0, repeating: 0, chain: 0 };
  for (const node of nodes) blockTypeCounts[node.blockType]++;

  return {
    commandBlockCount: nodes.length,
    chainCount: chains.length,
    standaloneCount: standalone.length,
    blockTypeCounts,
    chains,
    standalone,
    warnings: analysisWarnings,
  };
}

function currentCommandTarget(info) {
  return {
    kind: info.commandBlockKind,
    name: info.name,
    states: { ...info.states },
    conditionalBit: parseConditionalState(info.states.conditional_bit),
    facingDirection: parseFacing(info.states.facing_direction),
  };
}

function setByteField(be, key, value) {
  const existing = be.get(key);
  if (existing instanceof ByteTag) {
    if (existing.value === value) return false;
    existing.value = value;
    return true;
  }
  be.set(key, new ByteTag(value));
  return true;
}

function setIntField(be, key, value) {
  const existing = be.get(key);
  if (existing instanceof IntTag) {
    if (existing.value === value) return false;
    existing.value = value;
    return true;
  }
  be.set(key, new IntTag(value));
  return true;
}

function setStringField(be, key, value) {
  const existing = be.get(key);
  if (existing instanceof StringTag) {
    if (existing.value === value) return false;
    existing.value = value;
    return true;
  }
  be.set(key, new StringTag(value));
  return true;
}

function removeField(be, key) {
  if (be.get(key) === undefined) return false;
  be.remove(key);
  return true;
}

/**
 * Apply command-block edits at one local coordinate.
 *
 * Fields not present in `updates` are left untouched. Missing block entity data
 * is created (using a same-file command-block template when available) because
 * a command block cannot be meaningfully edited without it.
 */
export function updateCommandBlockAt(doc, localPos, updates, options = {}) {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new McstructureError('command block updates must be an object', 'MCSTRUCTURE_INVALID_COMMAND_FIELD');
  }
  const keys = Object.keys(updates);
  if (keys.length === 0) {
    throw new McstructureError('command block updates cannot be empty', 'MCSTRUCTURE_INVALID_COMMAND_FIELD');
  }
  for (const key of keys) {
    if (!UPDATE_FIELDS.has(key)) {
      throw new McstructureError(`unsupported command block update field ${JSON.stringify(key)}`, 'MCSTRUCTURE_INVALID_COMMAND_FIELD');
    }
  }

  const warnings = [];
  const found = locateCommandBlock(doc, localPos);
  const { view, flatIndex, layerIndex, paletteIndex, info } = found;
  warnings.push(...found.warnings);

  const includeCommandsForResult = options.includeCommands !== false;
  const before = buildCommandNode(doc, view, flatIndex, layerIndex, paletteIndex, info, {
    includeCommands: includeCommandsForResult,
    includeLastOutput: options.includeLastOutput === true,
    extraWarnings: found.warnings,
  });

  const parsed = {};
  if (Object.hasOwn(updates, 'command')) {
    assertNbtString(updates.command, 'command');
    parsed.command = updates.command;
    if (updates.command.length > COMMAND_TEXT_LIMIT) {
      warnings.push(`command is ${updates.command.length} characters, above the in-game ${COMMAND_TEXT_LIMIT}-character limit`);
    }
  }
  if (Object.hasOwn(updates, 'customName')) {
    if (updates.customName !== null) assertNbtString(updates.customName, 'customName');
    parsed.customName = updates.customName;
  }
  if (Object.hasOwn(updates, 'conditional')) {
    parsed.conditional = parseConditionalInput(updates.conditional);
  }
  if (Object.hasOwn(updates, 'commandBlockType')) {
    parsed.commandBlockType = parseCommandBlockTypeInput(updates.commandBlockType);
  }
  if (Object.hasOwn(updates, 'facing')) {
    parsed.facing = parseFacingInput(updates.facing);
  }
  if (Object.hasOwn(updates, 'tickDelay')) {
    if (!Number.isInteger(updates.tickDelay) || updates.tickDelay < 0 || updates.tickDelay > 2147483647) {
      throw new McstructureError('tickDelay must be an integer from 0 to 2147483647', 'MCSTRUCTURE_INVALID_COMMAND_FIELD');
    }
    parsed.tickDelay = updates.tickDelay;
  }
  if (Object.hasOwn(updates, 'executeOnFirstTick')) {
    parsed.executeOnFirstTick = parseBooleanInput(updates.executeOnFirstTick, 'executeOnFirstTick');
  }
  if (Object.hasOwn(updates, 'trackOutput')) {
    parsed.trackOutput = parseBooleanInput(updates.trackOutput, 'trackOutput');
  }

  const current = currentCommandTarget(info);
  const targetKind = parsed.commandBlockType ?? current.kind;
  const newFacing = parsed.facing ?? current.facingDirection ?? 1;
  const newConditional = parsed.conditional ?? current.conditionalBit ?? 0;
  if (current.facingDirection === null && (parsed.commandBlockType !== undefined || parsed.facing !== undefined || parsed.conditional !== undefined)) {
    warnings.push('facing_direction state was missing; using up (1)');
  }
  if (current.conditionalBit === null && (parsed.commandBlockType !== undefined || parsed.facing !== undefined || parsed.conditional !== undefined)) {
    warnings.push('conditional_bit state was missing; using 0 (unconditional)');
  }

  const stateTouched = parsed.commandBlockType !== undefined || parsed.facing !== undefined || parsed.conditional !== undefined;
  const newName = targetKind === current.kind ? current.name : commandBlockName(targetKind);
  const semanticStateChanged = targetKind !== current.kind
    || (parsed.facing !== undefined && newFacing !== current.facingDirection)
    || (parsed.conditional !== undefined && newConditional !== current.conditionalBit)
    || (stateTouched && (current.facingDirection === null || current.conditionalBit === null));

  let targetPaletteIndex = paletteIndex;
  let workingKind = current.kind;
  let workingName = current.name;
  let workingStates = { ...current.states };
  let paletteCreated = false;

  if (stateTouched) {
    const nextStates = {
      ...current.states,
      conditional_bit: newConditional,
      facing_direction: newFacing,
    };
    const spec = normalizeBlockSpec({ name: newName, states: nextStates });
    const resolved = resolveBlockSpec(doc, spec, { warnings });
    targetPaletteIndex = resolved.index;
    paletteCreated = resolved.created;
    workingKind = spec.name === current.name ? current.kind : commandBlockName(targetKind);
    workingName = spec.name;
    workingStates = spec.states;
  }

  // Locate or create the block entity before applying fields.
  let bpdEntry = view.bpd instanceof CompoundTag ? view.bpd.get(String(flatIndex)) : undefined;
  let be = bpdEntry instanceof CompoundTag ? bpdEntry.get('block_entity_data') : undefined;
  let createdBlockEntity = false;
  if (!(be instanceof CompoundTag)) {
    be = ensureCommandBlockEntity(doc, found.local, workingStates, workingKind);
    createdBlockEntity = true;
    warnings.push('block_entity_data was missing and a new command block entity was created');
  }

  let changed = false;
  if (semanticStateChanged) {
    if (targetPaletteIndex !== paletteIndex) {
      const layerTag = view.layers[layerIndex];
      const existingValue = getLayerValue(layerTag, flatIndex);
      if (existingValue !== targetPaletteIndex) {
        setLayerValue(layerTag, flatIndex, targetPaletteIndex);
        changed = true;
      }
    }
  }

  const shouldSyncConditional = semanticStateChanged || createdBlockEntity || parsed.conditional !== undefined;
  if (shouldSyncConditional) {
    if (syncCommandBlockConditional(be, workingStates)) changed = true;
  }

  if (parsed.command !== undefined) {
    if (setStringField(be, 'Command', parsed.command)) changed = true;
  }
  if (parsed.customName !== undefined) {
    if (parsed.customName === null) {
      if (removeField(be, 'CustomName')) changed = true;
    } else if (setStringField(be, 'CustomName', parsed.customName)) {
      changed = true;
    }
  }
  if (parsed.tickDelay !== undefined) {
    if (setIntField(be, 'TickDelay', parsed.tickDelay)) changed = true;
  }
  if (parsed.executeOnFirstTick !== undefined) {
    if (setByteField(be, 'ExecuteOnFirstTick', parsed.executeOnFirstTick ? 1 : 0)) changed = true;
  }
  if (parsed.trackOutput !== undefined) {
    if (setByteField(be, 'TrackOutput', parsed.trackOutput ? 1 : 0)) changed = true;
  }

  if (changed || paletteCreated || createdBlockEntity) doc.markStructureDirty();

  const after = getCommandBlockAt(doc, found.local, {
    includeCommands: includeCommandsForResult,
    includeLastOutput: options.includeLastOutput === true,
  });

  const changedFields = [];
  for (const field of ['command', 'customName', 'conditional', 'facingDirection', 'tickDelay', 'executeOnFirstTick', 'trackOutput']) {
    if (before[field] !== after[field]) changedFields.push(field);
  }
  if (before.blockType !== after.blockType) changedFields.unshift('commandBlockType');

  return {
    at: found.local,
    layer: layerIndex,
    changed: changed || changedFields.length > 0 || before.paletteIndex !== after.paletteIndex || createdBlockEntity || paletteCreated,
    changedFields,
    topologyChanged: before.blockType !== after.blockType || before.facingDirection !== after.facingDirection,
    paletteIndex: after.paletteIndex,
    paletteCreated,
    createdBlockEntity,
    before,
    after,
    warnings,
  };
}

export { facingVector };
