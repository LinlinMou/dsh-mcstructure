import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMcstructureTools } from '../src/tools.js';
import { chainOperations, entityListSnbt, makeEmptyStructure } from './helpers.mjs';

let tempDir;
let basePath;
let v2Path;
let chainPath;
let entitiesPath;
let exec;
let tools;

function context(mode, workspaceRoot) {
  return {
    sandboxPolicy: {
      resolve: () => ({ mode, workspaceRoot, sessionId: 'test' }),
    },
  };
}

function makeToolMap(ctx) {
  return new Map(createMcstructureTools(ctx).map((tool) => [tool.name, tool]));
}

function toolMapFor(mode, workspaceRoot = tempDir) {
  return makeToolMap(context(mode, workspaceRoot));
}

function assertPlainJson(value, location = '$') {
  if (value === null) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertPlainJson(item, `${location}[${index}]`));
    return;
  }
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return;
  if (kind === 'number') {
    assert.ok(Number.isFinite(value), `${location} must be finite`);
    return;
  }
  assert.equal(kind, 'object', `${location} must be JSON data`);
  for (const [key, item] of Object.entries(value)) {
    assert.notEqual(item, undefined, `${location}.${key} must not be undefined`);
    assertPlainJson(item, `${location}.${key}`);
  }
}

before(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), 'dsh-mcstructure-test-'));
  basePath = path.join(tempDir, 'base.mcstructure');
  v2Path = path.join(tempDir, 'v2.mcstructure');
  chainPath = path.join(tempDir, 'chain.mcstructure');
  entitiesPath = path.join(tempDir, 'entities.mcstructure');
  await writeFile(basePath, makeEmptyStructure({ version: 1, size: [3, 4, 1], origin: [0, 64, 0] }));
  await writeFile(v2Path, makeEmptyStructure({ version: 2, size: [3, 4, 1], origin: [10, 20, 30], compressed: true }));

  exec = { agent: { session: { header: { cwd: tempDir } } } };
  tools = makeToolMap(context('danger-full-access', tempDir));

  const chainEdit = await tools.get('mcstructure_edit').execute({
    path: basePath,
    operations: chainOperations,
    outputPath: chainPath,
  }, exec);
  assert.equal(chainEdit.saved, true);
  assert.equal(chainEdit.validation.valid, true);
  assert.equal(chainEdit.commandSummary.commandBlockCount, 4);
  assert.equal(chainEdit.commandSummary.chainCount, 1);
  assert.equal(chainEdit.commandSummary.standaloneCount, 1);

  const entityEdit = await tools.get('mcstructure_edit').execute({
    path: basePath,
    operations: [{ type: 'set_nbt', nbtPath: 'structure.entities', value: entityListSnbt }],
    outputPath: entitiesPath,
  }, exec);
  assert.equal(entityEdit.saved, true);
});

after(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

test('mcstructure_inspect reports metadata, command counts and validation', async () => {
  const base = await tools.get('mcstructure_inspect').execute({ path: basePath }, exec);
  assert.equal(base.formatVersion, 1);
  assert.deepEqual(base.size, [3, 4, 1]);
  assert.deepEqual(base.origin, [0, 64, 0]);
  assert.equal(base.valid, true);
  assert.equal(base.commandBlockCount, 0);
  assert.equal(base.compression.compressed, false);
  assert.equal(base.compression.present, false);
  assert.equal(base.layerCount, 2);
  assert.equal(base.paletteEntries, 0);
  assertPlainJson(base);

  const v2 = await tools.get('mcstructure_inspect').execute({ path: v2Path }, exec);
  assert.equal(v2.formatVersion, 2);
  assert.equal(v2.compression.present, true);
  assert.equal(v2.compression.value, 1);
  assert.equal(v2.compression.compressed, true);
  assert.equal(v2.compression.innerFraming, 'root');
  assert.equal(v2.valid, true);
  assert.equal(v2.paletteEntries, 0);
  assertPlainJson(v2);

  const chain = await tools.get('mcstructure_inspect').execute({ path: chainPath }, exec);
  assert.equal(chain.commandBlockCount, 4);
  assert.equal(chain.chainCount, 1);
  assert.equal(chain.standaloneCount, 1);
  assert.equal(chain.blockTypeCounts.repeating, 1);
  assert.equal(chain.blockTypeCounts.chain, 2);
  assert.equal(chain.blockTypeCounts.impulse, 1);
  assertPlainJson(chain);
});

test('mcstructure_commands exposes chain overview, chain details, at selection and errors', async () => {
  const overview = await tools.get('mcstructure_commands').execute({ path: chainPath }, exec);
  assert.equal(overview.chainCount, 1);
  assert.equal(overview.standaloneCount, 1);
  assert.equal(overview.chains[0].id, 'chain@0,0,0');
  assert.equal(overview.chains[0].nodeCount, 3);
  assert.equal(overview.chains[0].linear, true);
  assert.equal(overview.chains[0].rootType, 'repeating');
  assert.equal(overview.standalone.total, 1);
  assert.equal(overview.standalone.items[0].at[0], 2);
  assert.equal(overview.standalone.items[0].command, 'say standalone');
  assertPlainJson(overview);

  const chain = await tools.get('mcstructure_commands').execute({
    path: chainPath,
    chainId: 'chain@0,0,0',
  }, exec);
  assert.equal(chain.selection, 'chain');
  assert.equal(chain.selectedChain.returned, 3);
  assert.deepEqual(chain.selectedChain.nodes.map((node) => node.command), [
    'say chain root',
    'say chain second',
    'say chain third',
  ]);
  assert.deepEqual(chain.selectedChain.nodes.map((node) => node.indexInChain), [0, 1, 2]);
  assert.deepEqual(chain.selectedChain.nodes[1].worldAt, [0, 65, 0]);
  assert.match(chain.selectedChain.nodes[1].nbtPath, /^structure\.palette\.default\.block_position_data\["\d+"\]\.block_entity_data$/);
  assertPlainJson(chain);

  const atLocal = await tools.get('mcstructure_commands').execute({ path: chainPath, at: [0, 1, 0] }, exec);
  assert.equal(atLocal.selection, 'node');
  assert.equal(atLocal.matchedChainId, 'chain@0,0,0');
  assert.equal(atLocal.matchedNode.command, 'say chain second');
  assert.equal(atLocal.matchedNode.indexInChain, 1);
  assert.equal(atLocal.selectedChain.nodeCount, 3);
  assertPlainJson(atLocal);

  const atWorld = await tools.get('mcstructure_commands').execute({
    path: chainPath,
    at: [0, 65, 0],
    frame: 'world',
  }, exec);
  assert.equal(atWorld.matchedNode.command, 'say chain second');

  const atStandalone = await tools.get('mcstructure_commands').execute({ path: chainPath, at: [2, 0, 0] }, exec);
  assert.equal(atStandalone.selection, 'node');
  assert.equal(atStandalone.selectedNode.command, 'say standalone');
  assert.equal(atStandalone.selectedNode.standaloneIndex, 0);
  assert.equal(atStandalone.matchedNode.command, 'say standalone');

  const noCommands = await tools.get('mcstructure_commands').execute({
    path: chainPath,
    chainId: 'chain@0,0,0',
    includeCommands: false,
  }, exec);
  assert.equal(noCommands.selectedChain.nodes[0].command, undefined);
  assert.equal(noCommands.selectedChain.nodes[0].customName, undefined);

  await assert.rejects(
    tools.get('mcstructure_commands').execute({ path: chainPath, chainId: 'missing' }, exec),
    (error) => error.code === 'MCSTRUCTURE_CHAIN_NOT_FOUND',
  );
  await assert.rejects(
    tools.get('mcstructure_commands').execute({ path: chainPath, at: [1, 3, 0] }, exec),
    (error) => error.code === 'MCSTRUCTURE_COMMAND_BLOCK_NOT_FOUND',
  );
});

test('mcstructure_blocks lists, filters and paginates blocks and palette entries', async () => {
  const chain = await tools.get('mcstructure_blocks').execute({
    path: chainPath,
    filter: 'minecraft:chain_command_block',
    limit: 1,
  }, exec);
  assert.equal(chain.total, 2);
  assert.equal(chain.returned, 1);
  assert.equal(chain.nextOffset, 1);
  assert.deepEqual(chain.items[0].at, [0, 1, 0]);
  assert.equal(chain.items[0].blockEntityPresent, true);
  assert.equal(chain.items[0].layer, 0);
  assertPlainJson(chain);

  const allBlocks = await tools.get('mcstructure_blocks').execute({ path: chainPath, limit: 100 }, exec);
  assert.equal(allBlocks.total, 12);
  assert.equal(allBlocks.items.length, 12);
  assert.equal(allBlocks.items.filter((item) => item.kind === 'void').length, 7);
  const impulse = allBlocks.items.find((item) => item.name === 'minecraft:impulse_command_block');
  assert.equal(impulse.paletteIndex, 2);
  assert.equal(impulse.blockEntityPresent, true);

  const withEntityFilter = await tools.get('mcstructure_blocks').execute({
    path: chainPath,
    filter: { hasBlockEntity: true },
    limit: 100,
  }, exec);
  assert.equal(withEntityFilter.total, 4);
  assert.equal(withEntityFilter.items.every((item) => item.blockEntityPresent), true);

  const noEntity = await tools.get('mcstructure_blocks').execute({
    path: chainPath,
    filter: { hasBlockEntity: false },
    limit: 100,
  }, exec);
  assert.equal(noEntity.total, 8);

  const stone = await tools.get('mcstructure_blocks').execute({
    path: chainPath,
    filter: { name: 'minecraft:stone', hasBlockEntity: false },
  }, exec);
  assert.equal(stone.total, 1);
  assert.equal(stone.items[0].at[0], 1);

  const layerOne = await tools.get('mcstructure_blocks').execute({
    path: chainPath,
    layer: 1,
    filter: { void: true },
  }, exec);
  assert.equal(layerOne.total, 12);

  const be = await tools.get('mcstructure_blocks').execute({
    path: chainPath,
    filter: { name: 'minecraft:chain_command_block' },
    includeBlockEntities: true,
    limit: 1,
  }, exec);
  assert.equal(be.items[0].blockEntity.id, 'CommandBlock');
  assert.match(be.items[0].blockEntity.snbt, /Command:"say chain second"/);
  assert.ok(be.items[0].tickQueue === null || typeof be.items[0].tickQueue === 'string');

  const palette = await tools.get('mcstructure_blocks').execute({
    path: chainPath,
    mode: 'palette',
    filter: { name: 'minecraft:chain_command_block' },
    includeRaw: true,
  }, exec);
  assert.equal(palette.total, 1);
  assert.equal(palette.paletteEntryCount, 4);
  assert.equal(palette.items[0].name, 'minecraft:chain_command_block');
  assert.equal(palette.items[0].commandBlockKind, 'chain');
  assert.equal(palette.items[0].usage.total, 2);
  assert.equal(palette.items[0].usage.layers[0], 2);
  assert.equal(palette.items[0].usage.layers[1], 0);
  assert.match(palette.items[0].raw, /^\{name:"minecraft:chain_command_block"/);
  assertPlainJson(palette);

  await assert.rejects(
    tools.get('mcstructure_blocks').execute({ path: chainPath, layer: 2 }, exec),
    (error) => error.code === 'MCSTRUCTURE_LAYER_OUT_OF_RANGE',
  );
});

test('mcstructure_entities reads and edits entities by world positions', async () => {
  const all = await tools.get('mcstructure_entities').execute({ path: entitiesPath }, exec);
  assert.equal(all.total, 2);
  assert.equal(all.items[0].identifier, 'minecraft:armor_stand');
  assert.deepEqual(all.items[0].pos, [1.5, 65, 2.5]);
  assert.deepEqual(all.items[0].localPos, [1.5, 1, 2.5]);
  assert.deepEqual(all.items[1].localBlock, [2, 1, 1]);
  assert.equal(all.items[0].uniqueId, '1');
  assert.deepEqual(all.items[0].tags, ['test']);
  assert.equal(all.items[0].nbtPath, 'structure.entities[0]');
  assertPlainJson(all);

  const filtered = await tools.get('mcstructure_entities').execute({
    path: entitiesPath,
    identifier: 'item',
  }, exec);
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].identifier, 'minecraft:item');

  const editedPath = path.join(tempDir, 'entities-edited.mcstructure');
  const edited = await tools.get('mcstructure_edit').execute({
    path: entitiesPath,
    operations: [
      { type: 'set_entity_position', index: 1, pos: [2.5, 66.5, 1.5] },
      { type: 'set_entity_rotation', index: 1, rotation: [-45, 10] },
      { type: 'delete_entity', index: 0 },
    ],
    outputPath: editedPath,
  }, exec);
  assert.equal(edited.saved, true);
  assert.equal(edited.entityTouched, true);
  assertPlainJson(edited);

  const afterEdit = await tools.get('mcstructure_entities').execute({ path: editedPath }, exec);
  assert.equal(afterEdit.total, 1);
  assert.equal(afterEdit.items[0].identifier, 'minecraft:item');
  assert.deepEqual(afterEdit.items[0].pos, [2.5, 66.5, 1.5]);
  assert.deepEqual(afterEdit.items[0].localPos, [2.5, 2.5, 1.5]);
  assert.deepEqual(afterEdit.items[0].rotation, [-45, 10]);
});

test('mcstructure_nbt reads compressed v2 paths and generic typed/snbt values', async () => {
  const summary = await tools.get('mcstructure_nbt').execute({
    path: chainPath,
    nbtPath: 'structure.palette',
    format: 'summary',
    limit: 2,
  }, exec);
  assert.equal(summary.type, 'compound');
  assert.equal(summary.summary.type, 'compound');
  assert.equal(summary.summary.count, 1);
  assertPlainJson(summary);

  const name = await tools.get('mcstructure_nbt').execute({
    path: chainPath,
    nbtPath: 'structure.palette.default.block_palette[0].name',
    format: 'snbt',
  }, exec);
  assert.equal(name.snbt, '"minecraft:repeating_command_block"');

  const typed = await tools.get('mcstructure_nbt').execute({
    path: chainPath,
    nbtPath: 'structure.entities',
    format: 'typed',
  }, exec);
  assert.equal(typed.type, 'list');
  assert.equal(typed.value.type, 'list');

  const root = await tools.get('mcstructure_nbt').execute({ path: v2Path, nbtPath: '$' }, exec);
  assert.match(root.note, /compressed v2/);
  assert.equal(root.summary.type, 'compound');

  const inner = await tools.get('mcstructure_nbt').execute({ path: v2Path, nbtPath: 'structure' }, exec);
  assert.equal(inner.summary.type, 'compound');
  assert.equal(inner.summary.entries.some((entry) => entry.name === 'block_indices'), true);

  await assert.rejects(
    tools.get('mcstructure_nbt').execute({ path: chainPath, nbtPath: 'structure.no_such_key' }, exec),
    (error) => error.code === 'NBT_PATH_NOT_FOUND',
  );
});

test('mcstructure_edit saves as a new file, suffixes duplicates and overwrites only on request', async () => {
  const saveAsSource = path.join(tempDir, 'save-as.mcstructure');
  await copyFile(basePath, saveAsSource);
  const original = await readFile(saveAsSource);

  const noop = await tools.get('mcstructure_edit').execute({
    path: saveAsSource,
    operations: [{ type: 'set_block', at: [0, 0, 0], block: { void: true } }],
  }, exec);
  assert.equal(noop.saved, true);
  assert.equal(noop.changed, false);
  assert.equal(noop.paletteTouched, false);
  assert.equal(noop.byteIdenticalToInput, true);
  assert.equal(path.basename(noop.targetPath), 'save-as_edited.mcstructure');
  assert.ok(Buffer.compare(await readFile(saveAsSource), original) === 0);
  assert.ok(Buffer.compare(await readFile(noop.targetPath), original) === 0);
  assertPlainJson(noop);

  const again = await tools.get('mcstructure_edit').execute({
    path: saveAsSource,
    operations: [{ type: 'set_block', at: [0, 0, 0], block: { void: true } }],
  }, exec);
  assert.equal(path.basename(again.targetPath), 'save-as_edited_2.mcstructure');

  const editExisting = [
    { type: 'set_block', at: [0, 0, 0], block: 'minecraft:stone' },
  ];
  await assert.rejects(
    tools.get('mcstructure_edit').execute({
      path: saveAsSource,
      operations: editExisting,
      outputPath: noop.targetPath,
    }, exec),
    (error) => error.code === 'MCSTRUCTURE_OUTPUT_EXISTS',
  );

  const overwrittenOutput = await tools.get('mcstructure_edit').execute({
    path: saveAsSource,
    operations: editExisting,
    outputPath: noop.targetPath,
    overwrite: true,
  }, exec);
  assert.equal(overwrittenOutput.saved, true);
  assert.equal(overwrittenOutput.overwritten, true);
  assert.equal(overwrittenOutput.outputMode, 'explicit');

  const overwriteInputSource = path.join(tempDir, 'overwrite-input.mcstructure');
  await copyFile(basePath, overwriteInputSource);
  const overwriteInput = await tools.get('mcstructure_edit').execute({
    path: overwriteInputSource,
    operations: editExisting,
    overwrite: true,
  }, exec);
  assert.equal(overwriteInput.saved, true);
  assert.equal(overwriteInput.outputMode, 'overwrite-input');
  assert.equal(path.resolve(overwriteInput.targetPath), path.resolve(overwriteInputSource));
  assert.equal(overwriteInput.overwritten, true);
  const stone = await tools.get('mcstructure_blocks').execute({
    path: overwriteInputSource,
    filter: { name: 'minecraft:stone' },
  }, exec);
  assert.equal(stone.total, 1);
});

test('mcstructure_edit validates before writing and never writes invalid structures', async () => {
  const invalidSource = path.join(tempDir, 'invalid-source.mcstructure');
  const invalidOutput = path.join(tempDir, 'invalid-output.mcstructure');
  await copyFile(basePath, invalidSource);
  const result = await tools.get('mcstructure_edit').execute({
    path: invalidSource,
    operations: [{ type: 'set_nbt', nbtPath: 'structure.palette.default.block_palette', value: '1' }],
    outputPath: invalidOutput,
  }, exec);
  assert.equal(result.saved, false);
  assert.equal(result.reason, 'validation_failed');
  assert.equal(result.validation.valid, false);
  assert.equal(result.targetPath, undefined);
  assert.equal(result.operations[0].changed, true);
  assert.equal(existsSync(invalidOutput), false);
  assertPlainJson(result);
});

test('a filtered fill that matches nothing creates no palette entry', async () => {
  const output = path.join(tempDir, 'no-match.mcstructure');
  const result = await tools.get('mcstructure_edit').execute({
    path: chainPath,
    operations: [{
      type: 'fill',
      from: [0, 0, 0],
      to: [0, 3, 0],
      block: 'minecraft:diamond_block',
      match: { name: 'minecraft:no_such_block' },
    }],
    outputPath: output,
  }, exec);
  assert.equal(result.saved, true);
  assert.equal(result.changed, false);
  assert.equal(result.paletteTouched, false);
  assert.equal(result.byteIdenticalToInput, true);
  assert.equal(result.operations[0].changed, false);
  assert.equal(result.operations[0].paletteCreated, false);
  assert.equal(result.operations[0].cellsChanged, 0);
  assertPlainJson(result);
});

test('command edits are reflected in the chain summary and chain reader', async () => {
  const editedPath = path.join(tempDir, 'chain-edited.mcstructure');
  const result = await tools.get('mcstructure_edit').execute({
    path: chainPath,
    operations: [{
      type: 'set_command_block',
      at: [0, 1, 0],
      updates: { command: 'say chain second edited', customName: 'Edited', conditional: true },
    }],
    outputPath: editedPath,
  }, exec);
  assert.equal(result.saved, true);
  assert.equal(result.changed, true);
  assert.equal(result.commandTouched, true);
  assert.equal(result.commandSummary.chainCount, 1);
  assert.deepEqual(result.commandSummary.chains.map((chain) => chain.nodeCount), [3]);

  const chain = await tools.get('mcstructure_commands').execute({
    path: editedPath,
    chainId: 'chain@0,0,0',
  }, exec);
  const node = chain.selectedChain.nodes.find((entry) => entry.at[0] === 0 && entry.at[1] === 1);
  assert.equal(node.command, 'say chain second edited');
  assert.equal(node.customName, 'Edited');
  assert.equal(node.conditional, true);
});

test('mcstructure_transform rotates, crops, updates the origin and keeps chain topology', async () => {
  const rotatedPath = path.join(tempDir, 'chain-rotated.mcstructure');
  const rotated = await tools.get('mcstructure_transform').execute({
    path: chainPath,
    operations: [{ type: 'rotate', degrees: 90 }],
    outputPath: rotatedPath,
  }, exec);
  assert.equal(rotated.saved, true);
  assert.equal(rotated.validation.valid, true);
  assert.equal(rotated.operations[0].kind, 'rotate');
  assert.equal(rotated.operations[0].degrees, 90);
  assert.equal(Object.hasOwn(rotated.operations[0], 'axis'), false);
  assert.deepEqual(rotated.operations[0].newSize, [1, 4, 3]);
  assert.deepEqual(rotated.operations[0].newOrigin, [1, 64, -1]);
  assertPlainJson(rotated);

  const overview = await tools.get('mcstructure_commands').execute({ path: rotatedPath }, exec);
  assert.equal(overview.chainCount, 1);
  assert.equal(overview.standaloneCount, 1);
  assert.deepEqual(overview.chains[0].anchor, [0, 0, 0]);
  assert.equal(overview.chains[0].nodeCount, 3);

  const impulse = await tools.get('mcstructure_blocks').execute({
    path: rotatedPath,
    filter: { name: 'minecraft:impulse_command_block' },
  }, exec);
  assert.deepEqual(impulse.items[0].at, [0, 0, 2]);
  assert.deepEqual(impulse.items[0].worldAt, [1, 64, 1]);

  const croppedPath = path.join(tempDir, 'chain-cropped.mcstructure');
  const cropped = await tools.get('mcstructure_transform').execute({
    path: chainPath,
    operations: [{ type: 'crop', from: [0, 64, 0], to: [0, 65, 0] }],
    frame: 'world',
    outputPath: croppedPath,
  }, exec);
  assert.equal(cropped.saved, true);
  assert.equal(cropped.operations[0].kind, 'crop');
  assert.deepEqual(cropped.operations[0].newSize, [1, 2, 1]);
  assert.deepEqual(cropped.operations[0].newOrigin, [0, 64, 0]);
  assert.equal(cropped.operations[0].droppedBlockEntityRecords, 2);
  assert.equal(cropped.commandSummary.chainCount, 1);
  assert.equal(cropped.commandSummary.standaloneCount, 0);
  assert.deepEqual(cropped.commandSummary.chains.map((chain) => chain.nodeCount), [2]);
  assertPlainJson(cropped);

  const croppedOverview = await tools.get('mcstructure_commands').execute({ path: croppedPath }, exec);
  assert.equal(croppedOverview.chainCount, 1);
  assert.equal(croppedOverview.standaloneCount, 0);
  assert.equal(croppedOverview.chains[0].nodeCount, 2);
});

test('mcstructure_transform and mcstructure_edit preserve compressed v2 framing', async () => {
  const rotatedPath = path.join(tempDir, 'v2-rotated.mcstructure');
  const rotated = await tools.get('mcstructure_transform').execute({
    path: v2Path,
    operations: [{ type: 'rotate', degrees: 90 }],
    outputPath: rotatedPath,
  }, exec);
  assert.equal(rotated.saved, true);
  assert.equal(rotated.validation.valid, true);
  const rotatedInspect = await tools.get('mcstructure_inspect').execute({ path: rotatedPath }, exec);
  assert.equal(rotatedInspect.formatVersion, 2);
  assert.equal(rotatedInspect.compression.compressed, true);
  assert.equal(rotatedInspect.compression.innerFraming, 'root');
  assert.equal(rotatedInspect.valid, true);
  assert.deepEqual(rotatedInspect.size, [1, 4, 3]);
  assert.deepEqual(rotatedInspect.origin, [11, 20, 29]);

  const editedPath = path.join(tempDir, 'v2-edited.mcstructure');
  const edited = await tools.get('mcstructure_edit').execute({
    path: v2Path,
    operations: [{ type: 'set_block', at: [0, 0, 0], block: 'minecraft:stone' }],
    outputPath: editedPath,
  }, exec);
  assert.equal(edited.saved, true);
  assert.equal(edited.validation.valid, true);
  const editedInspect = await tools.get('mcstructure_inspect').execute({ path: editedPath }, exec);
  assert.equal(editedInspect.compression.compressed, true);
  assert.equal(editedInspect.compression.innerFraming, 'root');
  assert.equal(editedInspect.valid, true);
  assert.equal(editedInspect.paletteEntries, 1);
  const name = await tools.get('mcstructure_nbt').execute({
    path: editedPath,
    nbtPath: 'structure.palette.default.block_palette[0].name',
    format: 'snbt',
  }, exec);
  assert.equal(name.snbt, '"minecraft:stone"');
});

test('DSH file policy denies writes in read-only mode while dry-run still works', async () => {
  const readOnlyTools = toolMapFor('read-only');
  const inspect = await readOnlyTools.get('mcstructure_inspect').execute({ path: basePath }, exec);
  assert.equal(inspect.valid, true);

  const blockedOutput = path.join(tempDir, 'read-only-blocked.mcstructure');
  await assert.rejects(
    readOnlyTools.get('mcstructure_edit').execute({
      path: basePath,
      operations: [{ type: 'set_block', at: [0, 0, 0], block: 'minecraft:stone' }],
      outputPath: blockedOutput,
    }, exec),
    (error) => error.code === 'DSH_FILE_POLICY_DENIED',
  );
  assert.equal(existsSync(blockedOutput), false);

  const dry = await readOnlyTools.get('mcstructure_edit').execute({
    path: basePath,
    operations: [{ type: 'set_block', at: [0, 0, 0], block: 'minecraft:stone' }],
    outputPath: path.join(tempDir, 'read-only-dry.mcstructure'),
    dryRun: true,
  }, exec);
  assert.equal(dry.saved, false);
  assert.equal(dry.reason, 'dry_run');
  assert.equal(existsSync(path.join(tempDir, 'read-only-dry.mcstructure')), false);
});

test('workspace-write policy permits output inside the workspace but not outside it', async () => {
  const workspaceTools = toolMapFor('workspace-write', tempDir);
  const insidePath = path.join(tempDir, 'workspace-inside.mcstructure');
  const inside = await workspaceTools.get('mcstructure_edit').execute({
    path: basePath,
    operations: [{ type: 'set_block', at: [0, 0, 0], block: 'minecraft:stone' }],
    outputPath: insidePath,
  }, exec);
  assert.equal(inside.saved, true);
  assert.equal(existsSync(insidePath), true);

  const outsidePath = path.join(tmpdir(), `dsh-mcstructure-outside-${process.pid}-${Date.now()}.mcstructure`);
  await assert.rejects(
    workspaceTools.get('mcstructure_edit').execute({
      path: basePath,
      operations: [{ type: 'set_block', at: [0, 0, 0], block: 'minecraft:stone' }],
      outputPath: outsidePath,
    }, exec),
    (error) => error.code === 'DSH_FILE_POLICY_DENIED',
  );
  assert.equal(existsSync(outsidePath), false);
});
