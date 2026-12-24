/**
 * DSH plugin entry point.
 *
 * Registers seven mcstructure tools: inspect, blocks, entities, nbt, commands,
 * edit and transform. File writes are fenced through the host's sandbox policy
 * and never touch the input file unless overwrite is explicitly requested.
 */
import { createMcstructureTools } from './tools.js';

export const inject = ['tools', 'sandboxPolicy'];

export function apply(ctx) {
  for (const tool of createMcstructureTools(ctx)) {
    ctx.effect(() => ctx.tools.register(tool));
  }
}
