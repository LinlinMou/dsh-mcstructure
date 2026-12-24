# dsh-mcstructure

[![tests](https://github.com/LinlinMou/dsh-mcstructure/actions/workflows/tests.yml/badge.svg)](https://github.com/LinlinMou/dsh-mcstructure/actions/workflows/tests.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

DeepSeek Harness (DSH) plugin for Minecraft Bedrock `.mcstructure` files. It exposes read, edit and transform tools only; there is no GUI.

- Parse and validate v1 and v2 structures, including optional compressed v2 payloads.
- Read blocks, palettes, block entities, entities and arbitrary NBT.
- Edit blocks, command blocks, entities and NBT in batches, with validation before and after saving.
- Analyze command blocks and command chains, including commands, conditions, facing and node warnings.
- Rotate, mirror, translate and crop around the bounding-box center while keeping entities and block-entity data in sync.
- Return the original bytes when nothing changed. Save as a new file by default; overwriting requires an explicit request.

## 安装到 DSH

本仓库以 DSH bundle 形式提供工具，在 DSH Desktop 2.0.18 上开发与验证。工具需要 DSH 的 `tools` 与 `sandboxPolicy` 服务（`dsh-base` 提供）。

推荐在 DSH Desktop 的插件管理页面安装本地目录。手动集成时，在目标 profile 中做两件事：

1. 将 `@local/dsh-mcstructure` 加入 `dsh.profile.bundles`，并在 `dependencies` 中把它链接到本仓库：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["...", "@local/dsh-mcstructure"]
    }
  },
  "dependencies": {
    "@local/dsh-mcstructure": "link:<本仓库绝对路径>"
  }
}
```

2. 让 profile 能解析这个包：执行 profile 的 `pnpm install`，或把 profile 的 `node_modules/@local/dsh-mcstructure` 链接到本仓库。Windows 上可以使用目录联接。

启用 HMR 的 profile 会自动重新组合；首次添加新 bundle 后如果工具没有出现，重启 DSH Desktop。包名中的 `@local` 是本地链接用途；如果要发布到 npm，请改成自己的 scope。

## 工具

| 工具 | 作用 |
| --- | --- |
| `mcstructure_inspect` | 文件概况：版本、压缩、尺寸/原点、层数、调色板、方块实体、实体、命令统计、校验。只读。 |
| `mcstructure_blocks` | 列出方块或调色板；支持名称/状态子集/调色板索引/void/是否有方块实体过滤与分页。 |
| `mcstructure_entities` | 列出 `structure.entities`，返回世界 Pos、localPos、Rotation、UniqueID、Tags、nbtPath。 |
| `mcstructure_nbt` | 按 NBT 路径读取 summary、SNBT 或带类型 JSON；支持 v2 压缩结构。 |
| `mcstructure_commands` | 命令链概览、链节点详情、按坐标定位命令方块、孤立命令方块分页。 |
| `mcstructure_edit` | 批量编辑方块、命令方块、实体、NBT，保存并返回命令链新状态。 |
| `mcstructure_transform` | 旋转、镜像、平移、裁剪，保存并返回命令链新状态。 |

所有读取工具都只返回 JSON 安全的数据，不把原始 NBT 标签直接暴露给模型。

## 命令链

`mcstructure_commands` 的命令链模型：

- 任意命令方块朝向所指的 `chain_command_block` 会被触发。
- 链执行方向跟随 `facing_direction`。
- 条件模式（`conditional_bit`/`conditionalMode`）检查的是当前命令方块朝向反方向的“后方”方块。
- 链节点包含 local `at`、`worldAt`、方块类型、朝向、条件、`command`、`customName`、`LastOutput`（可选）、`nbtPath` 和警告。
- 链概览包含 `id`、锚点、节点数、是否线性、链级警告和节点警告摘要。

推荐先调用不带 `chainId` 的 `mcstructure_commands`，从 `chains[].id` 取链 id；再用 `chainId` 和 `offset`/`limit` 读取节点，或用 `at` 定位某个命令方块。命令修改用 `mcstructure_edit` 的 `set_command_block`，结果会带上命令链的新统计。

示例：把 `[0,1,0]` 的命令方块改成条件执行并改命令文本：

```json
{
  "path": "C:/path/菜单.mcstructure",
  "operations": [
    {
      "type": "set_command_block",
      "at": [0, 1, 0],
      "updates": {
        "command": "say edited",
        "conditional": true,
        "facing": "up",
        "customName": "Edited"
      }
    }
  ]
}
```

`updates` 字段：

- `command`: 命令文本。
- `customName`: 字符串；传 `null` 删除 CustomName。
- `conditional`: 布尔值，同步 `conditional_bit` 与 `conditionalMode`。
- `commandBlockType`: `impulse`、`chain`、`repeating`，或对应方块 ID。
- `facing`: `0..5` 或 `down/up/north/south/west/east`。
- `tickDelay`: 0..2147483647。
- `executeOnFirstTick`、`trackOutput`: 布尔值。

## 编辑操作

`mcstructure_edit.operations` 按顺序执行，最多 1000 条：

| `type` | 字段 | 说明 |
| --- | --- | --- |
| `set_block` | `at`, `block`, `layer?` | 设置单个方块。`block` 可为名称、`{name,states}`、`{paletteIndex}` 或 `{void:true}`。 |
| `fill` | `from`, `to`, `block`, `layer?`, `match?` | 填充矩形。`match` 按名称/状态子集/调色板索引/void 过滤，只替换命中位置。 |
| `set_command_block` | `at`, `updates` | 修改命令方块。方块必须是命令方块。 |
| `set_nbt` | `nbtPath`, `value` | 用 SNBT 字符串设置 NBT。 |
| `delete_nbt` | `nbtPath` | 删除 NBT 路径。 |
| `set_entity_position` | `index`, `pos` | 修改 `structure.entities[index].Pos`，世界坐标。 |
| `set_entity_rotation` | `index`, `rotation` | 修改 `Rotation`，格式 `[yaw, pitch]`。 |
| `delete_entity` | `index` | 删除实体。 |

块坐标默认是结构 local 坐标；`frame: "world"` 时使用世界坐标。实体位置和旋转始终使用世界坐标。

NBT 路径中的 `structure` 对 v2 压缩文件会自动映射到解压后的结构，例如：

```text
structure.palette.default.block_position_data["0"].block_entity_data.Command
structure.entities[0].Pos
```

`set_nbt` 要求父路径已存在；添加新的嵌套字段前先用一次 `set_nbt` 写入父 compound。`format_version`、`compression` 等格式控制字段不能通过 NBT 路径修改。

## 保存策略

`mcstructure_edit` 和 `mcstructure_transform` 都遵守以下规则：

- 默认保存为同目录下的 `<原名>_edited.mcstructure`。已存在时自动使用 `_2`、`_3` 等后缀。
- 传 `outputPath` 指定目标。目标已存在时必须显式 `overwrite: true`。
- 不传 `outputPath` 且 `overwrite: true` 时覆盖原文件。
- `dryRun: true` 会完整执行编辑、序列化与校验，但不写文件。
- 写入前校验内存结构，并再次解析/校验序列化后的字节；写入后读回并逐字节比对。
- 保存采用同目录临时文件加 rename 的原子发布方式。
- 受 DSH 文件策略约束：`read-only` 拒绝写入；`workspace-write` 只允许写入会话工作区根目录内；`danger-full-access` 不限制。

未发生实际改动时，生成字节与输入字节完全一致（包括 v2 压缩文件）。发生改动的 v2 压缩文件会按原内层框架重新压缩；结构语义和未改动字段的内容保持不变。

## 坐标与变换

- 结构原点为 `structure_world_origin`；方块列表中的坐标是 local 坐标。
- 变换始终围绕包围盒中心：
  - `rotate`: 绕世界 Y 轴旋转 90/180/270 度，从上方看顺时针。
  - `mirror`: `x` 为东西镜像（东↔西），`z` 为南北镜像（北↔南）。
  - `translate`: 只移动世界原点，并同步实体/方块实体绝对坐标。
  - `crop`: 裁剪并用新的最小角更新世界原点。
- 90/270 度旋转交换 `sizeX`/`sizeZ`，原点按包围盒中心取整调整。
- 朝向状态会同步：`facing_direction`、`minecraft:cardinal_direction`、`direction`、`weirdo_direction`、`pillar_axis`、`minecraft:portal_axis`、`torch_facing_direction`、`lever_direction`、`multi_face_direction_bits`、`vine_direction_bits`、连接状态等。
- 方块实体坐标、Chest 配对坐标、ShulkerBox/Bell 朝向、Skull 偏航角、实体 Pos/Rotation 和 bound origin 会同步。
- 无法确定含义的方向状态默认报错；`unknownOrientation: "keep"` 允许继续并在警告中列出。StructureBlock 的 `rotation`/`mirror` 配置、ItemFrame 的 ItemRotation、PistonArm 的位置列表会保留并警告，需要人工确认。

## 校验与限制

- 支持 v1；支持 v2 的非压缩与 `compression: 1` 压缩结构，压缩内层兼容完整 root framing 和裸 compound payload。
- 不支持绕 X/Z 轴的旋转、复制粘贴区域、命令链自动重排。
- `mcstructure_commands` 默认只给链概览；读取大链命令时请用 `chainId` + `offset`/`limit`。
- 全量 SNBT/typed 读取有大小上限，过大时会要求缩小路径或改用 summary。
- 方块实体并非所有游戏解释字段都会被变换；只同步能够明确解释的坐标/朝向字段，并对其余字段给出警告。
- 读取和保存受文件大小、NBT 节点数和取消信号约束。

## 验证

```bash
npm test
node scripts/verify-local-samples.mjs /path/to/mcstructure-directory
```

`npm test` 使用确定性合成夹具覆盖 v1/v2、压缩 v2、读取、编辑、变换、保存策略与文件策略。GitHub Actions 在 Node.js 20、22、24 上运行这组测试。`verify-local-samples.mjs` 是可选的本地语料烟测，会执行解析、校验、无改动回写以及旋转/镜像后的校验。

开发环境额外验证（2026-12）：74 个社区 v1 结构加 4 个 v2 夹具，共 78 个文件、202,965 个命令方块、61 条命令链；全部通过解析、校验、字节级无改动回写以及旋转/镜像后的校验。这些本地样本不随仓库分发。

## 许可

[MIT](LICENSE) © 2026 LinlinMou.

本项目与 Mojang Studios、Microsoft 无关。结构格式细节参考 Minecraft Bedrock 社区文档（Bedrock Wiki）及公开测试夹具（HoloPrint）。
