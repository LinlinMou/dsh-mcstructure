/**
 * DSH tool definitions for the mcstructure plugin.
 *
 * Read tools return JSON-safe views only: raw NBT tags never cross the tool
 * boundary. Write tools edit a document in memory, validate it, serialize it,
 * validate the bytes, and only then go through the atomic/policy-aware save
 * flow in io.js. A dry-run still performs all validation and serialization.
 */

import { McstructureError } from './errors.js';
import { readStructureInput } from './io.js';
import { finishDocumentWrite, projectValidation } from './save.js';
import {
  getOrigin,
  getSize,
  getLayers,
  getLayerValues,
  getPaletteList,
  getBlockPositionData,
  getEntitiesTag,
  blockIndex,
  blockCoords,
} from './document.js';
import { createBlockView } from './blocks.js';
import { resolveBlockFilter } from './palette.js';
import { analyzeCommandChains } from './commands.js';
import { applyEditOperations } from './edit.js';
import {
  rotateStructure,
  mirrorStructure,
  translateStructure,
  cropStructure,
} from './transforms.js';
import { listEntities } from './entities.js';
import {
  summarizeTag,
  typedJson,
  nbtTypeName,
  estimateTagOutputSize,
} from './nbt-view.js';
import { stringifySnbt } from './snbt.js';
import { validateDocument } from './validate.js';
import { CompoundTag, StringTag } from './nbt.js';

const OUTPUT_SCHEMA = { type: 'object', additionalProperties: true };
const JSON_RENDER = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }];
const DEFAULT_PAGE = 100;
const MAX_PAGE = 1000;

/* -------------------------------------------------------------------------- */
/* Result hygiene and argument helpers                                        */
/* -------------------------------------------------------------------------- */

function toJsonSafe(value, stack = new Set()) {
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (stack.has(value)) {
    throw new McstructureError('tool result contains a cycle', 'MCSTRUCTURE_INTERNAL');
  }
  stack.add(value);
  let result;
  if (Array.isArray(value)) {
    result = value.map((item) => (item === undefined ? null : toJsonSafe(item, stack)));
  } else {
    result = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) result[key] = toJsonSafe(item, stack);
    }
  }
  stack.delete(value);
  return result;
}

function makeTool(definition) {
  const execute = definition.execute;
  return {
    ...definition,
    async execute(args, exec) {
      return toJsonSafe(await execute(args, exec));
    },
  };
}

function requirePath(args) {
  if (!args || typeof args.path !== 'string' || args.path.trim() === '') {
    throw new McstructureError('path must be a non-empty string', 'MCSTRUCTURE_INVALID_ARGUMENT');
  }
  return args.path;
}

function requireInteger(value, label) {
  if (!Number.isInteger(value)) {
    throw new McstructureError(`${label} must be an integer`, 'MCSTRUCTURE_INVALID_ARGUMENT');
  }
  return value;
}

function integerTuple(value, length, label) {
  if (!Array.isArray(value) || value.length !== length || !value.every((entry) => Number.isInteger(entry))) {
    throw new McstructureError(`${label} must be an array of ${length} integers`, 'MCSTRUCTURE_INVALID_ARGUMENT');
  }
  return value.slice();
}

function numberTuple(value, length, label) {
  if (!Array.isArray(value) || value.length !== length || !value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))) {
    throw new McstructureError(`${label} must be an array of ${length} finite numbers`, 'MCSTRUCTURE_INVALID_ARGUMENT');
  }
  return value.slice();
}

function pagination(args, defaultLimit = DEFAULT_PAGE, maxLimit = MAX_PAGE) {
  const offset = args.offset === undefined ? 0 : args.offset;
  const limit = args.limit === undefined ? defaultLimit : args.limit;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new McstructureError('offset must be a non-negative integer', 'MCSTRUCTURE_INVALID_ARGUMENT');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new McstructureError(`limit must be an integer from 1 to ${maxLimit}`, 'MCSTRUCTURE_INVALID_ARGUMENT');
  }
  return { offset, limit };
}

function parseFrame(value) {
  if (value === undefined) return 'local';
  if (value === 'local' || value === 'world') return value;
  throw new McstructureError('frame must be "local" or "world"', 'MCSTRUCTURE_INVALID_ARGUMENT');
}

function worldPoint(origin, local) {
  return [origin[0] + local[0], origin[1] + local[1], origin[2] + local[2]];
}

function worldToLocal(origin, world) {
  return [world[0] - origin[0], world[1] - origin[1], world[2] - origin[2]];
}

function attempt(issues, label, fn) {
  try {
    return fn();
  } catch (error) {
    issues.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Parameter schema fragments                                                 */
/* -------------------------------------------------------------------------- */

function positionSchema(description) {
  return { type: 'array', items: { type: 'integer' }, description };
}

function numberPositionSchema(description) {
  return { type: 'array', items: { type: 'number' }, description };
}

function blockSpecSchema(description = '目标方块：名称字符串、{name, states}、{paletteIndex} 或 {void:true}。命令方块缺少的状态会自动补齐；states 建议给全。') {
  return {
    description,
    oneOf: [
      { type: 'string' },
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', description: '方块 ID，可省略 minecraft: 前缀。' },
          states: { type: 'object', additionalProperties: true, description: '状态名到值的对象。' },
          paletteIndex: { type: 'integer', description: '直接使用调色板条目。' },
          void: { type: 'boolean', description: 'true 表示 void（调色板索引 -1）。' },
        },
      },
    ],
  };
}

function blockFilterSchema(description, { allowHasBlockEntity = false } = {}) {
  return {
    description,
    oneOf: [
      { type: 'string', description: '只按方块 ID 过滤，可省略 minecraft: 前缀。' },
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', description: '方块 ID。' },
          states: { type: 'object', additionalProperties: true, description: '状态子集；只比较给出的键。' },
          paletteIndex: { type: 'integer', description: '按调色板索引过滤。' },
          void: { type: 'boolean', description: 'true 只匹配 void（索引 -1）。' },
          ...(allowHasBlockEntity
            ? { hasBlockEntity: { type: 'boolean', description: '按该位置是否存在 block_entity_data 过滤。' } }
            : {}),
        },
      },
    ],
  };
}

function commandUpdatesSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    description: '要修改的命令方块字段；字段都可选，但至少给一个。未给出的字段保持不变。',
    properties: {
      command: { type: 'string', description: '命令文本。' },
      customName: {
        description: '命令方块的自定义名称；传 null 删除 CustomName。',
        oneOf: [{ type: 'string' }, { type: 'null' }],
      },
      conditional: { type: 'boolean', description: '是否条件执行；同步 conditional_bit 与 conditionalMode。' },
      commandBlockType: { type: 'string', description: 'impulse / chain / repeating，或对应方块 ID。' },
      facing: {
        description: '朝向：0..5 或 down/up/north/south/west/east。',
        oneOf: [{ type: 'integer' }, { type: 'string' }],
      },
      tickDelay: { type: 'integer', description: 'TickDelay，0..2147483647。' },
      executeOnFirstTick: { type: 'boolean', description: 'ExecuteOnFirstTick。' },
      trackOutput: { type: 'boolean', description: 'TrackOutput。' },
    },
  };
}

function pageParameters() {
  return {
    offset: { type: 'integer', description: '起始偏移，默认 0。' },
    limit: { type: 'integer', description: `最多返回多少项，默认 ${DEFAULT_PAGE}，范围 1..${MAX_PAGE}。` },
  };
}

function editOperationSchema() {
  const branch = (type, properties, required) => ({
    type: 'object',
    additionalProperties: false,
    properties: { type: { type: 'string', const: type }, ...properties },
    required: ['type', ...required],
  });
  return {
    oneOf: [
      branch(
        'set_block',
        {
          at: positionSchema('local/世界坐标（由 frame 决定）的方块位置。'),
          block: blockSpecSchema(),
          layer: { type: 'integer', description: '方块层，默认 0。' },
        },
        ['at', 'block'],
      ),
      branch(
        'fill',
        {
          from: positionSchema('矩形一角，含端点。'),
          to: positionSchema('对角，含端点。'),
          block: blockSpecSchema(),
          layer: { type: 'integer', description: '方块层，默认 0。' },
          match: blockFilterSchema('只替换命中的方块；省略则填充矩形内全部位置。'),
        },
        ['from', 'to', 'block'],
      ),
      branch(
        'set_command_block',
        {
          at: positionSchema('命令方块位置；与 frame 一致。'),
          updates: commandUpdatesSchema(),
        },
        ['at', 'updates'],
      ),
      branch(
        'set_nbt',
        {
          nbtPath: { type: 'string', description: 'NBT 路径，例如 structure.entities[0].Pos。' },
          value: { type: 'string', description: 'SNBT 值字符串，例如 "\\"say hi\\""、123 或 {foo:1b}。' },
        },
        ['nbtPath', 'value'],
      ),
      branch(
        'delete_nbt',
        { nbtPath: { type: 'string', description: '要删除的 NBT 路径。' } },
        ['nbtPath'],
      ),
      branch(
        'set_entity_position',
        {
          index: { type: 'integer', description: 'structure.entities 中的索引。' },
          pos: numberPositionSchema('绝对世界坐标 [x, y, z]。'),
        },
        ['index', 'pos'],
      ),
      branch(
        'set_entity_rotation',
        {
          index: { type: 'integer', description: 'structure.entities 中的索引。' },
          rotation: numberPositionSchema('Rotation [yaw, pitch]；只有两个分量。'),
        },
        ['index', 'rotation'],
      ),
      branch(
        'delete_entity',
        { index: { type: 'integer', description: 'structure.entities 中的索引。' } },
        ['index'],
      ),
    ],
  };
}

function transformOperationSchema() {
  const branch = (type, properties, required) => ({
    type: 'object',
    additionalProperties: false,
    properties: { type: { type: 'string', const: type }, ...properties },
    required: ['type', ...required],
  });
  return {
    oneOf: [
      branch(
        'rotate',
        { degrees: { type: 'integer', enum: [90, 180, 270], description: '从上方看顺时针旋转的度数。' } },
        ['degrees'],
      ),
      branch(
        'mirror',
        { axis: { type: 'string', enum: ['x', 'z'], description: 'x 为东西镜像，z 为南北镜像。' } },
        ['axis'],
      ),
      branch(
        'translate',
        { delta: positionSchema('世界坐标偏移量 [dx, dy, dz]；会移动结构原点及实体/方块实体绝对坐标。') },
        ['delta'],
      ),
      branch(
        'crop',
        {
          from: positionSchema('裁剪区域一角，含端点；坐标系由工具参数 frame 决定。'),
          to: positionSchema('裁剪区域对角，含端点。'),
        },
        ['from', 'to'],
      ),
    ],
  };
}

function saveParameters() {
  return {
    outputPath: { type: 'string', description: '保存目标。省略时保存为 <原名>_edited.mcstructure；已存在则自动加 _2、_3。' },
    overwrite: { type: 'boolean', description: '是否允许覆盖。省略 outputPath 时设为 true 会覆盖原文件；显式 outputPath 指向已存在文件时需为 true。默认 false。' },
    dryRun: { type: 'boolean', description: 'true 时只做编辑、序列化和校验，不写入文件。默认 false。' },
  };
}

/* -------------------------------------------------------------------------- */
/* Command helpers                                                            */
/* -------------------------------------------------------------------------- */

function commandChainSummary(chain, origin) {
  const warningNodes = chain.nodes.filter((node) => node.warnings.length > 0);
  return {
    id: chain.id,
    anchor: chain.anchor,
    anchorWorld: worldPoint(origin, chain.anchor),
    nodeCount: chain.nodeCount,
    linear: chain.linear,
    rootType: chain.nodes[0]?.blockType ?? null,
    warnings: chain.warnings,
    nodeWarningCount: warningNodes.length,
    nodeWarningSamples: warningNodes.slice(0, 5).map((node) => ({
      at: node.at,
      worldAt: worldPoint(origin, node.at),
      warnings: node.warnings,
    })),
  };
}

function decorateCommandNode(node, origin, size) {
  const decorated = { ...node, worldAt: worldPoint(origin, node.at) };
  if (node.blockEntityPresent) {
    const flat = blockIndex(node.at[0], node.at[1], node.at[2], size);
    decorated.nbtPath = `structure.palette.default.block_position_data["${flat}"].block_entity_data`;
  }
  return decorated;
}

function commandWarningStats(analysis, sampleLimit = 8) {
  let count = 0;
  const samples = [];
  const add = (message) => {
    count++;
    if (samples.length < sampleLimit) samples.push(message);
  };
  for (const warning of analysis.warnings) add(warning);
  for (const chain of analysis.chains) {
    for (const warning of chain.warnings) add(`chain ${chain.id}: ${warning}`);
    for (const node of chain.nodes) {
      for (const warning of node.warnings) add(`at [${node.at.join(', ')}]: ${warning}`);
    }
  }
  for (const node of analysis.standalone) {
    for (const warning of node.warnings) add(`at [${node.at.join(', ')}]: ${warning}`);
  }
  return { count, samples };
}

function commandSummaryForWrite(doc, origin, size) {
  const analysis = analyzeCommandChains(doc, { includeCommands: false });
  const stats = commandWarningStats(analysis, 5);
  return {
    commandBlockCount: analysis.commandBlockCount,
    chainCount: analysis.chainCount,
    standaloneCount: analysis.standaloneCount,
    blockTypeCounts: analysis.blockTypeCounts,
    chains: analysis.chains.map((chain) => commandChainSummary(chain, origin)),
    warningCount: stats.count,
    warningSamples: stats.samples,
  };
}

function summarizeWarningList(warnings) {
  const unique = [...new Set(warnings)];
  if (unique.length <= 20) {
    return { total: warnings.length, unique: unique.length, items: unique };
  }
  const categories = new Map();
  const categoryFor = (warning) => {
    if (/created without val/i.test(warning)) return 'palette_val_missing';
    if (/(omits|uses) state keys/i.test(warning)) return 'palette_state_keys';
    if (/cannot be orientation-transformed/i.test(warning)) return 'orientation_kept';
    if (/StructureBlock/i.test(warning)) return 'structure_block_config_preserved';
    if (/ItemFrame|ItemRotation/i.test(warning)) return 'item_frame_rotation_preserved';
    if (/PistonArm/i.test(warning)) return 'piston_arm_preserved';
    if (/ShulkerBox|Bell\.Direction/i.test(warning)) return 'block_entity_facing_preserved';
    if (/block entity record .* has incomplete|entity .* has no valid Pos|bound origin/i.test(warning)) {
      return 'entity_or_block_entity_position_unchanged';
    }
    return 'other';
  };
  for (const warning of unique) {
    const category = categoryFor(warning);
    categories.set(category, (categories.get(category) ?? 0) + 1);
  }
  return {
    total: warnings.length,
    unique: unique.length,
    categories: [...categories.entries()].map(([category, count]) => ({ category, count })),
    examples: unique.slice(0, 5),
  };
}

/* -------------------------------------------------------------------------- */
/* Tool: mcstructure_inspect                                                  */
/* -------------------------------------------------------------------------- */

function inspectTool(ctx) {
  return makeTool({
    name: 'mcstructure_inspect',
    description:
      '读取 .mcstructure 文件概况：格式版本、压缩信息、尺寸/世界原点、层数、调色板、方块实体、实体、命令方块/命令链数量与警告，以及完整结构校验。只读。适合先确认文件结构和版本，再用其他工具读取或编辑。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'mcstructure 文件路径；相对路径相对于当前 DSH 会话工作区。' },
        diagnosticLimit: { type: 'integer', description: '校验错误/警告最多返回多少条，默认 50，0 表示只要计数。' },
      },
      required: ['path'],
    },
    output: { schema: OUTPUT_SCHEMA, render: JSON_RENDER },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const diagnosticLimit = args.diagnosticLimit === undefined ? 50 : args.diagnosticLimit;
      if (!Number.isInteger(diagnosticLimit) || diagnosticLimit < 0 || diagnosticLimit > 500) {
        throw new McstructureError('diagnosticLimit must be an integer from 0 to 500', 'MCSTRUCTURE_INVALID_ARGUMENT');
      }
      const input = await readStructureInput(ctx, exec, requirePath(args));
      const doc = input.doc;
      const issues = [];
      const size = attempt(issues, 'size', () => getSize(doc));
      const origin = attempt(issues, 'origin', () => getOrigin(doc));
      const layerCount = attempt(issues, 'layers', () => getLayers(doc).layers.length);
      const paletteEntries = attempt(issues, 'palette', () => getPaletteList(doc).items.length);
      const blockEntityPositions = attempt(issues, 'block_position_data', () => {
        const data = getBlockPositionData(doc);
        return data ? data.entries.length : 0;
      });
      const entityCount = attempt(issues, 'entities', () => getEntitiesTag(doc).items.length);

      let commandBlockCount = null;
      let chainCount = null;
      let standaloneCount = null;
      let blockTypeCounts = null;
      let commandWarningCount = null;
      let commandWarningSamples = [];
      try {
        const analysis = analyzeCommandChains(doc, { includeCommands: false });
        commandBlockCount = analysis.commandBlockCount;
        chainCount = analysis.chainCount;
        standaloneCount = analysis.standaloneCount;
        blockTypeCounts = analysis.blockTypeCounts;
        const stats = commandWarningStats(analysis, 8);
        commandWarningCount = stats.count;
        commandWarningSamples = stats.samples;
      } catch (error) {
        issues.push(`command analysis: ${error instanceof Error ? error.message : String(error)}`);
      }

      let validation;
      try {
        validation = projectValidation(validateDocument(doc), diagnosticLimit);
      } catch (error) {
        validation = {
          valid: false,
          errorCount: 1,
          warningCount: 0,
          errors: [
            {
              code: 'MCSTRUCTURE_VALIDATION_ERROR',
              path: '$',
              message: error instanceof Error ? error.message : String(error),
            },
          ],
          warnings: [],
          errorsTruncated: false,
          warningsTruncated: false,
        };
      }

      const compressionTag = doc.root.get('compression');
      const compressionValue = compressionTag && typeof compressionTag.value === 'number' ? compressionTag.value : null;
      const volume = size ? size[0] * size[1] * size[2] : null;
      return {
        path: input.absolutePath,
        bytes: input.bytes.length,
        formatVersion: doc.formatVersion,
        compression: {
          present: compressionTag !== undefined,
          value: compressionValue,
          compressed: doc.compressed,
          innerFraming: doc.innerFraming,
        },
        size,
        origin,
        volume,
        layerCount,
        paletteEntries,
        blockEntityPositions,
        entityCount,
        commandBlockCount,
        chainCount,
        standaloneCount,
        blockTypeCounts,
        commandWarningCount,
        commandWarningSamples,
        valid: validation.valid,
        validation,
        metadataIssues: issues,
      };
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Tool: mcstructure_blocks                                                   */
/* -------------------------------------------------------------------------- */

function getBpdEntry(bpd, flat) {
  if (!(bpd instanceof CompoundTag)) return null;
  const entry = bpd.get(String(flat));
  return entry instanceof CompoundTag ? entry : null;
}

function readBlockEntity(entry) {
  const tag = entry ? entry.get('block_entity_data') : undefined;
  return tag instanceof CompoundTag ? tag : null;
}

function blockEntityId(be) {
  const id = be.get('id');
  return id instanceof StringTag ? id.value : null;
}

function blocksTool(ctx) {
  return makeTool({
    name: 'mcstructure_blocks',
    description:
      '读取方块或调色板。mode=list 按方块层与坐标列出方块，可按名称/状态/调色板索引/void/是否有方块实体过滤，并返回 local 坐标、world 坐标、方块实体摘要；mode=palette 列出调色板条目（名称、状态、val、version、命令方块类型、每层使用次数、可选原始 SNBT）。方块索引 -1 表示 void。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'mcstructure 文件路径。' },
        mode: { type: 'string', enum: ['list', 'palette'], description: 'list（默认）列出方块；palette 列出调色板。' },
        layer: { type: 'integer', description: 'list 模式的方块层，默认 0（第二层通常为 1）。' },
        filter: blockFilterSchema('过滤条件；palette 模式不支持 hasBlockEntity。', { allowHasBlockEntity: true }),
        includeBlockEntities: { type: 'boolean', description: 'list 模式是否返回方块实体的 SNBT 与 tick_queue_data。默认 false。' },
        includeRaw: { type: 'boolean', description: 'palette 模式是否同时返回条目的原始 SNBT。默认 false。' },
        includeUsage: { type: 'boolean', description: 'palette 模式是否统计各层使用次数。默认 true。' },
        ...pageParameters(),
      },
      required: ['path'],
    },
    output: { schema: OUTPUT_SCHEMA, render: JSON_RENDER },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = await readStructureInput(ctx, exec, requirePath(args));
      const doc = input.doc;
      const mode = args.mode === undefined ? 'list' : args.mode;
      if (mode !== 'list' && mode !== 'palette') {
        throw new McstructureError('mode must be "list" or "palette"', 'MCSTRUCTURE_INVALID_ARGUMENT');
      }
      const { offset, limit } = pagination(args);
      const rawFilter = args.filter;
      let paletteFilter = null;
      let hasBlockEntityFilter;
      if (rawFilter !== undefined && rawFilter !== null) {
        if (typeof rawFilter === 'string') {
          paletteFilter = rawFilter;
        } else if (typeof rawFilter === 'object' && !Array.isArray(rawFilter)) {
          const { hasBlockEntity, ...rest } = rawFilter;
          if (hasBlockEntity !== undefined && typeof hasBlockEntity !== 'boolean') {
            throw new McstructureError('filter.hasBlockEntity must be a boolean', 'MCSTRUCTURE_INVALID_ARGUMENT');
          }
          hasBlockEntityFilter = hasBlockEntity;
          paletteFilter = Object.keys(rest).length > 0 ? rest : null;
        } else {
          throw new McstructureError('filter must be a string or an object', 'MCSTRUCTURE_INVALID_ARGUMENT');
        }
      }

      const view = createBlockView(doc);
      const origin = getOrigin(doc);
      const size = view.size;
      const volume = size[0] * size[1] * size[2];

      if (mode === 'palette') {
        if (hasBlockEntityFilter !== undefined) {
          throw new McstructureError('filter.hasBlockEntity is only supported in list mode', 'MCSTRUCTURE_INVALID_ARGUMENT');
        }
        const paletteSet = paletteFilter === null ? null : resolveBlockFilter(doc, paletteFilter);
        if (paletteSet !== null && paletteSet.size === 0) {
          return {
            path: input.absolutePath,
            mode,
            total: 0,
            offset,
            limit,
            returned: 0,
            nextOffset: null,
            paletteEntryCount: view.palette.length,
            items: [],
            filter: rawFilter ?? null,
          };
        }
        let usageByLayer = null;
        if (args.includeUsage !== false) {
          usageByLayer = view.layers.map((layerTag) => {
            const values = getLayerValues(layerTag);
            if (values.length !== volume) {
              throw new McstructureError('layer data length does not match structure volume', 'MCSTRUCTURE_INVALID_LAYER');
            }
            const counts = new Array(view.palette.length).fill(0);
            for (const value of values) {
              if (value >= 0 && value < counts.length) counts[value]++;
            }
            return counts;
          });
        }
        const matchingIndices = [];
        for (let index = 0; index < view.palette.length; index++) {
          if (paletteSet === null || paletteSet.has(index)) matchingIndices.push(index);
        }
        const page = matchingIndices.slice(offset, offset + limit);
        const items = page.map((index) => {
          const info = view.palette[index];
          const item = {
            index,
            name: info.name,
            states: info.states,
            val: info.val ?? null,
            version: info.version ?? null,
            commandBlockKind: info.commandBlockKind ?? null,
          };
          if (usageByLayer !== null) {
            const counts = usageByLayer.map((layerCounts) => layerCounts[index]);
            item.usage = {
              layers: counts,
              total: counts.reduce((sum, count) => sum + count, 0),
            };
          }
          if (args.includeRaw === true) item.raw = stringifySnbt(info.entry);
          return item;
        });
        const nextOffset = offset + page.length < matchingIndices.length ? offset + page.length : null;
        return {
          path: input.absolutePath,
          mode,
          total: matchingIndices.length,
          offset,
          limit,
          returned: items.length,
          nextOffset,
          paletteEntryCount: view.palette.length,
          items,
          filter: rawFilter ?? null,
        };
      }

      const layer = args.layer === undefined ? 0 : args.layer;
      if (!Number.isInteger(layer) || layer < 0 || layer >= view.layers.length) {
        throw new McstructureError(`layer ${layer} does not exist; this file has ${view.layers.length} layer(s)`, 'MCSTRUCTURE_LAYER_OUT_OF_RANGE');
      }
      const values = getLayerValues(view.layers[layer]);
      if (values.length !== volume) {
        throw new McstructureError('layer data length does not match structure volume', 'MCSTRUCTURE_INVALID_LAYER');
      }
      const paletteSet = paletteFilter === null ? null : resolveBlockFilter(doc, paletteFilter);
      if (paletteSet !== null && paletteSet.size === 0) {
        return {
          path: input.absolutePath,
          mode,
          layer,
          origin,
          size,
          total: 0,
          offset,
          limit,
          returned: 0,
          nextOffset: null,
          items: [],
          filter: rawFilter ?? null,
        };
      }
      const bpd = getBlockPositionData(doc);
      const hasEntityAt = (flat) => readBlockEntity(getBpdEntry(bpd, flat)) !== null;
      const pageFlats = [];
      let total = 0;
      for (let flat = 0; flat < volume; flat++) {
        const value = values[flat];
        if (paletteSet !== null && !paletteSet.has(value)) continue;
        if (hasBlockEntityFilter !== undefined && hasEntityAt(flat) !== hasBlockEntityFilter) continue;
        if (total >= offset && pageFlats.length < limit) pageFlats.push(flat);
        total++;
      }
      const items = pageFlats.map((flat) => {
        const at = blockCoords(flat, size);
        const paletteIndex = values[flat];
        const info = paletteIndex >= 0 ? view.palette[paletteIndex] : undefined;
        const kind = paletteIndex === -1 ? 'void' : info !== undefined ? 'block' : 'invalid';
        const entry = getBpdEntry(bpd, flat);
        const be = readBlockEntity(entry);
        const item = {
          at,
          worldAt: worldPoint(origin, at),
          layer,
          paletteIndex,
          kind,
          name: info ? info.name : null,
          states: info ? info.states : null,
          blockEntityPresent: be !== null,
        };
        if (be !== null) {
          item.nbtPath = `structure.palette.default.block_position_data["${flat}"].block_entity_data`;
        }
        if (args.includeBlockEntities === true) {
          const tickQueue = entry ? entry.get('tick_queue_data') : undefined;
          item.blockEntity = be ? { id: blockEntityId(be), snbt: stringifySnbt(be) } : null;
          item.tickQueue = tickQueue !== undefined ? stringifySnbt(tickQueue) : null;
        }
        return item;
      });
      const nextOffset = offset + pageFlats.length < total ? offset + pageFlats.length : null;
      return {
        path: input.absolutePath,
        mode,
        layer,
        origin,
        size,
        total,
        offset,
        limit,
        returned: items.length,
        nextOffset,
        items,
        filter: rawFilter ?? null,
      };
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Tool: mcstructure_entities                                                 */
/* -------------------------------------------------------------------------- */

function entitiesTool(ctx) {
  return makeTool({
    name: 'mcstructure_entities',
    description:
      '读取 structure.entities。返回实体索引、identifier、世界坐标 Pos、相对当前世界原点的 localPos/localBlock、Rotation、UniqueID、Tags 和 nbtPath。可以按 identifier 过滤（可省略 minecraft: 前缀）。实体的 Pos 是绝对世界坐标。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'mcstructure 文件路径。' },
        identifier: { type: 'string', description: '只返回该 identifier 的实体，可省略 minecraft: 前缀。' },
        ...pageParameters(),
      },
      required: ['path'],
    },
    output: { schema: OUTPUT_SCHEMA, render: JSON_RENDER },
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (args.identifier !== undefined && typeof args.identifier !== 'string') {
        throw new McstructureError('identifier must be a string', 'MCSTRUCTURE_INVALID_ARGUMENT');
      }
      const { offset, limit } = pagination(args, 50, 500);
      const input = await readStructureInput(ctx, exec, requirePath(args));
      const listed = listEntities(input.doc, { identifier: args.identifier, offset, limit });
      return {
        path: input.absolutePath,
        origin: listed.origin,
        total: listed.total,
        offset: listed.offset,
        limit: listed.limit,
        returned: listed.returned,
        nextOffset: listed.nextOffset,
        items: listed.items,
      };
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Tool: mcstructure_nbt                                                      */
/* -------------------------------------------------------------------------- */

function nbtTool(ctx) {
  return makeTool({
    name: 'mcstructure_nbt',
    description:
      '按 NBT 路径读取原始 NBT。format=summary（默认）返回带类型、截断与子项摘要；format=snbt 返回完整 SNBT；format=typed 返回带类型信息的 JSON。路径示例：$、structure、structure.entities[0]、structure.palette.default.block_position_data["0"].block_entity_data.Command。对于压缩的 v2 文件，structure 路径会自动映射到解压后的结构；$ 仍指外层根。完整输出过大会被拒绝，改用更小的路径或 summary。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'mcstructure 文件路径。' },
        nbtPath: { type: 'string', description: 'NBT 路径，默认 $（根）。' },
        format: { type: 'string', enum: ['summary', 'snbt', 'typed'], description: '输出格式，默认 summary。' },
        limit: { type: 'integer', description: 'summary 模式每个 compound/list 最多展示多少子项，默认 50。' },
      },
      required: ['path'],
    },
    output: { schema: OUTPUT_SCHEMA, render: JSON_RENDER },
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const format = args.format === undefined ? 'summary' : args.format;
      if (!['summary', 'snbt', 'typed'].includes(format)) {
        throw new McstructureError('format must be "summary", "snbt", or "typed"', 'MCSTRUCTURE_INVALID_ARGUMENT');
      }
      const limit = args.limit === undefined ? 50 : args.limit;
      if (!Number.isInteger(limit) || limit < 0 || limit > 500) {
        throw new McstructureError('limit must be an integer from 0 to 500', 'MCSTRUCTURE_INVALID_ARGUMENT');
      }
      const input = await readStructureInput(ctx, exec, requirePath(args));
      const nbtPath = args.nbtPath === undefined ? '$' : args.nbtPath;
      if (typeof nbtPath !== 'string' || nbtPath.trim() === '') {
        throw new McstructureError('nbtPath must be a non-empty string', 'MCSTRUCTURE_INVALID_ARGUMENT');
      }
      const tag = input.doc.getPath(nbtPath);
      const result = {
        path: input.absolutePath,
        nbtPath,
        format,
        type: nbtTypeName(tag.type),
        typeId: tag.type,
      };
      if (input.doc.compressed && nbtPath === '$') {
        result.note = 'This is a compressed v2 file. Use nbtPath "structure" to read the decompressed structure compound; "$" is the outer root where structure is a ByteArray.';
      }
      if (format === 'summary') {
        result.summary = summarizeTag(tag, { limit, stringLimit: 120 });
      } else if (format === 'snbt') {
        const estimated = estimateTagOutputSize(tag, 200_000);
        if (estimated > 200_000) {
          throw new McstructureError(
            'NBT subtree is too large for full SNBT rendering (over 200000 estimated characters); use format=summary or a narrower nbtPath',
            'MCSTRUCTURE_NBT_OUTPUT_LIMIT',
          );
        }
        result.snbt = stringifySnbt(tag);
      } else {
        const estimated = estimateTagOutputSize(tag, 100_000);
        if (estimated > 100_000) {
          throw new McstructureError(
            'NBT subtree is too large for full typed rendering (over 100000 estimated characters); use format=summary or a narrower nbtPath',
            'MCSTRUCTURE_NBT_OUTPUT_LIMIT',
          );
        }
        result.value = typedJson(tag);
      }
      return result;
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Tool: mcstructure_commands                                                 */
/* -------------------------------------------------------------------------- */

function commandsTool(ctx) {
  return makeTool({
    name: 'mcstructure_commands',
    description:
      '分析并读取命令方块与命令链。命令链按“命令方块朝向所指的 chain_command_block”建立触发关系；conditional 检查的是朝向反方向的方块。默认只返回链概览（id、锚点、节点数、是否线性、链警告、节点警告摘要）和分页的孤立命令方块；传入 chainId 返回该链的节点与命令文本，可按 offset/limit 分页；传入 at 返回包含该方块的链（含分页节点）或单个孤立节点。链节点包含 local at、worldAt、方块层、方块类型、朝向、conditional、命令、LastOutput（可选）、警告和可选的 nbtPath。命令修改请使用 mcstructure_edit 的 set_command_block。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'mcstructure 文件路径。' },
        chainId: { type: 'string', description: '要读取的链 id，来自概览中的 chains[].id（形如 chain@x,y,z）。' },
        at: positionSchema('要定位的命令方块坐标。单独使用时返回该方块所在链；frame 决定 local/world。'),
        includeCommands: { type: 'boolean', description: '是否在节点中包含 command 与 customName，默认 true。' },
        includeLastOutput: { type: 'boolean', description: '是否包含 LastOutput，默认 false。' },
        offset: { type: 'integer', description: '起始偏移。默认概览时作用于孤立命令方块列表；选中链时作用于链节点。默认 0。' },
        limit: { type: 'integer', description: '最多返回多少项，默认 100，范围 1..1000。默认概览时作用于孤立命令方块；选中链时作用于链节点。' },
        frame: { type: 'string', enum: ['local', 'world'], description: 'at 坐标的坐标系，默认 local。' },
      },
      required: ['path'],
    },
    output: { schema: OUTPUT_SCHEMA, render: JSON_RENDER },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const includeCommands = args.includeCommands !== false;
      const includeLastOutput = args.includeLastOutput === true;
      const frame = parseFrame(args.frame);
      const { offset, limit } = pagination(args);
      const chainId = args.chainId;
      const at = args.at;
      if (chainId !== undefined && at !== undefined) {
        throw new McstructureError('chainId and at cannot be used together', 'MCSTRUCTURE_INVALID_ARGUMENT');
      }
      if (chainId !== undefined && (typeof chainId !== 'string' || chainId.trim() === '')) {
        throw new McstructureError('chainId must be a non-empty string', 'MCSTRUCTURE_INVALID_ARGUMENT');
      }
      const atInput = at === undefined ? null : integerTuple(at, 3, 'at');
      const input = await readStructureInput(ctx, exec, requirePath(args));
      const doc = input.doc;
      const origin = getOrigin(doc);
      const size = getSize(doc);
      const analysis = analyzeCommandChains(doc, { includeCommands, includeLastOutput });
      const chains = analysis.chains.map((chain) => commandChainSummary(chain, origin));
      const result = {
        path: input.absolutePath,
        size,
        origin,
        commandBlockCount: analysis.commandBlockCount,
        chainCount: analysis.chainCount,
        standaloneCount: analysis.standaloneCount,
        blockTypeCounts: analysis.blockTypeCounts,
        chains,
        analysisWarnings: analysis.warnings,
        selection: 'overview',
      };

      const chainPage = (chain) => {
        const nodes = chain.nodes.slice(offset, offset + limit).map((node) => decorateCommandNode(node, origin, size));
        return {
          ...commandChainSummary(chain, origin),
          nodes,
          offset,
          limit,
          returned: nodes.length,
          nextOffset: offset + nodes.length < chain.nodeCount ? offset + nodes.length : null,
        };
      };

      if (chainId !== undefined) {
        const chain = analysis.chains.find((entry) => entry.id === chainId);
        if (!chain) {
          const available = analysis.chains.slice(0, 20).map((entry) => entry.id);
          throw new McstructureError(
            `command chain ${JSON.stringify(chainId)} was not found${available.length ? `; available: ${available.join(', ')}` : ''}`,
            'MCSTRUCTURE_CHAIN_NOT_FOUND',
          );
        }
        result.selection = 'chain';
        result.selectedChain = chainPage(chain);
        return result;
      }

      if (atInput !== null) {
        const localAt = frame === 'world' ? worldToLocal(origin, atInput) : atInput;
        let containingChain = null;
        let matched = null;
        for (const chain of analysis.chains) {
          const node = chain.nodes.find((entry) => entry.at[0] === localAt[0] && entry.at[1] === localAt[1] && entry.at[2] === localAt[2]);
          if (node) {
            containingChain = chain;
            matched = node;
            break;
          }
        }
        if (!matched) {
          matched = analysis.standalone.find((entry) => entry.at[0] === localAt[0] && entry.at[1] === localAt[1] && entry.at[2] === localAt[2]) ?? null;
        }
        if (!matched) {
          throw new McstructureError(
            `no command block at ${JSON.stringify(localAt)} in this structure`,
            'MCSTRUCTURE_COMMAND_BLOCK_NOT_FOUND',
          );
        }
        result.selection = 'node';
        result.matchedNode = decorateCommandNode(matched, origin, size);
        if (containingChain) {
          result.selectedChain = chainPage(containingChain);
          result.matchedChainId = containingChain.id;
        } else {
          const standaloneIndex = analysis.standalone.indexOf(matched);
          result.selectedNode = {
            ...decorateCommandNode(matched, origin, size),
            standaloneIndex,
          };
        }
        return result;
      }

      const standaloneNodes = analysis.standalone
        .slice(offset, offset + limit)
        .map((node, index) => ({
          ...decorateCommandNode(node, origin, size),
          standaloneIndex: offset + index,
        }));
      result.standalone = {
        total: analysis.standaloneCount,
        offset,
        limit,
        returned: standaloneNodes.length,
        nextOffset: offset + standaloneNodes.length < analysis.standaloneCount ? offset + standaloneNodes.length : null,
        items: standaloneNodes,
      };
      result.hint = analysis.chainCount > 0
        ? 'Use chainId (from chains[].id) to read that chain\'s nodes and commands; standalone lists isolated command blocks.'
        : 'No command chains in this file; standalone lists isolated command blocks.';
      return result;
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Tool: mcstructure_edit                                                     */
/* -------------------------------------------------------------------------- */

function editTool(ctx) {
  return makeTool({
    name: 'mcstructure_edit',
    description:
      '对单个 .mcstructure 做批量编辑。操作按顺序执行：set_block（按方块名/状态、paletteIndex 或 void 设置单个方块）；fill（矩形填充，可带 match 过滤器，只替换命中的方块）；set_command_block（改命令文本、customName、conditional、类型、朝向、tickDelay、executeOnFirstTick、trackOutput）；set_nbt / delete_nbt（SNBT 与 NBT 路径）；set_entity_position / set_entity_rotation / delete_entity（实体索引，位置/旋转用世界坐标）。块操作默认 local 坐标，frame="world" 时使用世界坐标。写入前校验结构，序列化后再解析校验，原子写入保存；默认另存为 <原名>_edited.mcstructure，不覆盖原文件。dryRun=true 只预览不写入。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'mcstructure 文件路径。' },
        operations: {
          type: 'array',
          items: editOperationSchema(),
          description: '按顺序执行的编辑操作，非空。',
        },
        frame: { type: 'string', enum: ['local', 'world'], description: '块操作坐标坐标系，默认 local；实体位置始终是世界坐标。' },
        ...saveParameters(),
      },
      required: ['path', 'operations'],
    },
    output: { schema: OUTPUT_SCHEMA, render: JSON_RENDER },
    timeoutMs: 120_000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (!Array.isArray(args.operations) || args.operations.length === 0) {
        throw new McstructureError('operations must be a non-empty array', 'MCSTRUCTURE_INVALID_OPERATION');
      }
      const frame = parseFrame(args.frame);
      const overwrite = args.overwrite === true;
      const dryRun = args.dryRun === true;
      const input = await readStructureInput(ctx, exec, requirePath(args));
      const doc = input.doc;
      const applied = applyEditOperations(doc, args.operations, { frame, signal: exec?.signal });
      const finish = await finishDocumentWrite({
        ctx,
        exec,
        input,
        doc,
        outputPath: args.outputPath,
        overwrite,
        dryRun,
      });
      let commandSummary;
      if (finish.validation && finish.validation.valid) {
        try {
          commandSummary = commandSummaryForWrite(doc, getOrigin(doc), getSize(doc));
        } catch (error) {
          commandSummary = { error: error instanceof Error ? error.message : String(error) };
        }
      }
      return {
        path: input.absolutePath,
        dryRun,
        saved: finish.saved,
        reason: finish.reason,
        targetPath: finish.targetPath,
        outputMode: finish.outputMode,
        overwrite: finish.overwrite,
        overwritten: finish.overwritten,
        bytes: finish.bytes,
        byteIdenticalToInput: finish.byteIdenticalToInput,
        changed: applied.changed,
        paletteTouched: applied.paletteTouched,
        commandTouched: applied.commandTouched,
        topologyChanged: applied.topologyChanged,
        entityTouched: applied.entityTouched,
        nbtTouched: applied.nbtTouched,
        operationCount: applied.results.length,
        operations: applied.results,
        validation: finish.validation,
        commandSummary,
        verification: finish.verification,
      };
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Tool: mcstructure_transform                                                */
/* -------------------------------------------------------------------------- */

function transformTool(ctx) {
  return makeTool({
    name: 'mcstructure_transform',
    description:
      '对整份结构做变换，操作按顺序执行：rotate（绕包围盒中心、世界 Y 轴旋转 90/180/270 度，从上方看顺时针）；mirror（沿 x 或 z 轴镜像，x 为东西镜像，z 为南北镜像）；translate（移动世界原点并同步实体、方块实体的绝对坐标）；crop（裁剪，更新尺寸、世界原点、方块层、方块实体记录和实体）。方块朝向状态、命令方块朝向、方块实体坐标/朝向、实体 Pos/Rotation 会随变换同步；未识别的方向状态默认报错，可 unknownOrientation="keep" 保留并警告。保存规则与 mcstructure_edit 相同：默认另存、dryRun、overwrite/outputPath。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'mcstructure 文件路径。' },
        operations: {
          type: 'array',
          items: transformOperationSchema(),
          description: '按顺序执行的变换，非空。',
        },
        frame: { type: 'string', enum: ['local', 'world'], description: 'crop 坐标的坐标系，默认 local。' },
        unknownOrientation: {
          type: 'string',
          enum: ['error', 'keep'],
          description: '遇到未识别的方向状态时：error（默认）报错；keep 保留状态并给出警告。',
        },
        cropEntities: { type: 'boolean', description: 'crop 时是否删除范围外实体，默认 true。设为 false 时保留实体。' },
        ...saveParameters(),
      },
      required: ['path', 'operations'],
    },
    output: { schema: OUTPUT_SCHEMA, render: JSON_RENDER },
    timeoutMs: 120_000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (!Array.isArray(args.operations) || args.operations.length === 0) {
        throw new McstructureError('operations must be a non-empty array', 'MCSTRUCTURE_TRANSFORM_EMPTY');
      }
      if (args.operations.length > 100) {
        throw new McstructureError('at most 100 transform operations are allowed in one call', 'MCSTRUCTURE_TOO_MANY_OPERATIONS');
      }
      const frame = parseFrame(args.frame);
      const unknownOrientation = args.unknownOrientation === undefined ? 'error' : args.unknownOrientation;
      if (unknownOrientation !== 'error' && unknownOrientation !== 'keep') {
        throw new McstructureError('unknownOrientation must be "error" or "keep"', 'MCSTRUCTURE_INVALID_ARGUMENT');
      }
      const cropEntities = args.cropEntities !== false;
      const overwrite = args.overwrite === true;
      const dryRun = args.dryRun === true;
      const input = await readStructureInput(ctx, exec, requirePath(args));
      const doc = input.doc;
      const summaries = [];
      const warnings = [];
      for (let index = 0; index < args.operations.length; index++) {
        const operation = args.operations[index];
        if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
          throw new McstructureError(`operation ${index} must be an object`, 'MCSTRUCTURE_INVALID_TRANSFORM');
        }
        if (exec?.signal?.aborted) {
          throw new McstructureError('operation cancelled', 'MCSTRUCTURE_ABORTED');
        }
        const type = operation.type;
        let result;
        try {
          switch (type) {
            case 'rotate':
              if (![90, 180, 270].includes(operation.degrees)) {
                throw new McstructureError('rotate degrees must be 90, 180, or 270', 'MCSTRUCTURE_INVALID_TRANSFORM');
              }
              result = rotateStructure(doc, operation.degrees, { unknownOrientation });
              break;
            case 'mirror':
              result = mirrorStructure(doc, operation.axis, { unknownOrientation });
              break;
            case 'translate':
              result = translateStructure(doc, operation.delta, { unknownOrientation });
              break;
            case 'crop': {
              let from = integerTuple(operation.from, 3, 'crop.from');
              let to = integerTuple(operation.to, 3, 'crop.to');
              if (frame === 'world') {
                const origin = getOrigin(doc);
                from = worldToLocal(origin, from);
                to = worldToLocal(origin, to);
              }
              result = cropStructure(doc, [...from, ...to], { cropEntities });
              break;
            }
            default:
              throw new McstructureError(`unsupported transform operation type ${JSON.stringify(type)}`, 'MCSTRUCTURE_INVALID_TRANSFORM');
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new McstructureError(
            `transform operation ${index} (${String(type)}) failed: ${message}`,
            error && typeof error === 'object' && 'code' in error ? error.code : 'MCSTRUCTURE_TRANSFORM_FAILED',
          );
        }
        const { warnings: operationWarnings, ...summary } = result;
        warnings.push(...operationWarnings);
        summaries.push({
          operationIndex: index,
          ...summary,
          warningCount: operationWarnings.length,
        });
      }

      const finish = await finishDocumentWrite({
        ctx,
        exec,
        input,
        doc,
        outputPath: args.outputPath,
        overwrite,
        dryRun,
      });
      let commandSummary;
      if (finish.validation && finish.validation.valid) {
        try {
          commandSummary = commandSummaryForWrite(doc, getOrigin(doc), getSize(doc));
        } catch (error) {
          commandSummary = { error: error instanceof Error ? error.message : String(error) };
        }
      }
      return {
        path: input.absolutePath,
        dryRun,
        saved: finish.saved,
        reason: finish.reason,
        targetPath: finish.targetPath,
        outputMode: finish.outputMode,
        overwrite: finish.overwrite,
        overwritten: finish.overwritten,
        bytes: finish.bytes,
        byteIdenticalToInput: finish.byteIdenticalToInput,
        unknownOrientation,
        cropEntities,
        operationCount: summaries.length,
        operations: summaries,
        warningSummary: summarizeWarningList(warnings),
        validation: finish.validation,
        commandSummary,
        verification: finish.verification,
      };
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

export function createMcstructureTools(ctx) {
  return [
    inspectTool(ctx),
    blocksTool(ctx),
    entitiesTool(ctx),
    nbtTool(ctx),
    commandsTool(ctx),
    editTool(ctx),
    transformTool(ctx),
  ];
}
