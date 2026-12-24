/**
 * File-system boundary for mcstructure tools.
 *
 * Reads resolve relative to the current DSH session workspace. Writes are
 * fenced through the DSH sandbox-policy service: read-only denies, workspace-write
 * permits only paths contained in the policy's workspace root, and
 * danger-full-access delegates. Writes themselves go through a same-directory
 * temporary file plus rename so a crash cannot leave a half-written structure.
 */

import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { McstructureError } from './errors.js';
import { parseMcstructure } from './document.js';

const MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

export function resolveRuntimePolicy(ctx, exec) {
  const service = ctx?.sandboxPolicy;
  if (service && typeof service.resolve === 'function') {
    const session = exec?.agent?.session;
    const resolved = service.resolve(session === undefined ? {} : { session });
    if (resolved && MODES.has(resolved.mode)) {
      return {
        mode: resolved.mode,
        workspaceRoot: path.resolve(resolved.workspaceRoot ?? process.cwd()),
        sessionId: resolved.sessionId,
      };
    }
  }
  return { mode: 'read-only', workspaceRoot: path.resolve(process.cwd()), unavailable: true };
}

export function expandHome(inputPath) {
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function resolveUserPath(ctx, exec, inputPath) {
  if (typeof inputPath !== 'string' || inputPath.trim() === '') {
    throw new McstructureError('file path must be a non-empty string', 'MCSTRUCTURE_INVALID_PATH');
  }
  const policy = resolveRuntimePolicy(ctx, exec);
  const base = policy.workspaceRoot;
  return path.resolve(base, expandHome(inputPath.trim()));
}

function wrapFileError(action, targetPath, error) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const detail = error instanceof Error ? error.message : String(error);
  return new McstructureError(`${action} ${JSON.stringify(targetPath)} failed${code ? ` (${code})` : ''}: ${detail}`, 'MCSTRUCTURE_FILE_IO');
}

async function statOrNull(targetPath) {
  try {
    return await fs.stat(targetPath);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw wrapFileError('stat', targetPath, error);
  }
}

export async function readStructureInput(ctx, exec, inputPath) {
  const absolutePath = resolveUserPath(ctx, exec, inputPath);
  let stat;
  try {
    stat = await fs.stat(absolutePath);
  } catch (error) {
    throw wrapFileError('cannot read structure file', absolutePath, error);
  }
  if (!stat.isFile()) {
    throw new McstructureError(`structure path ${JSON.stringify(absolutePath)} is not a regular file`, 'MCSTRUCTURE_NOT_FILE');
  }
  let bytes;
  try {
    bytes = await fs.readFile(absolutePath);
  } catch (error) {
    throw wrapFileError('cannot read structure file', absolutePath, error);
  }
  let doc;
  try {
    doc = parseMcstructure(bytes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new McstructureError(
      `cannot parse structure file ${JSON.stringify(absolutePath)}: ${message}`,
      error && typeof error === 'object' && 'code' in error ? error.code : 'MCSTRUCTURE_PARSE',
    );
  }
  return { absolutePath, bytes, doc, stat };
}

function defaultOutputName(inputPath) {
  const parsed = path.parse(inputPath);
  const stem = `${parsed.name || 'structure'}_edited`;
  let candidate = path.join(parsed.dir, `${stem}.mcstructure`);
  let counter = 2;
  while (existsSync(candidate)) {
    candidate = path.join(parsed.dir, `${stem}_${counter}.mcstructure`);
    counter++;
    if (counter > 10000) {
      throw new McstructureError('could not find a free save-as filename', 'MCSTRUCTURE_OUTPUT_NAME');
    }
  }
  return candidate;
}

/**
 * Decide where a save would go. It does not create files or enforce the final
 * write policy; saveOutputBytes does that just before writing.
 * @returns {Promise<{inputPath:string,targetPath:string,mode:string,overwrite:boolean,explicitPath:boolean}>}
 */
export async function planOutputTarget(ctx, exec, { inputPath, outputPath, overwrite = false }) {
  const explicit = typeof outputPath === 'string' && outputPath.trim() !== '';
  if (explicit) {
    const targetPath = resolveUserPath(ctx, exec, outputPath);
    const targetStat = await statOrNull(targetPath);
    if (targetStat && targetStat.isDirectory()) {
      throw new McstructureError(`output path ${JSON.stringify(targetPath)} is a directory`, 'MCSTRUCTURE_OUTPUT_IS_DIRECTORY');
    }
    if (targetStat && overwrite !== true) {
      throw new McstructureError(
        `output file ${JSON.stringify(targetPath)} already exists; pass overwrite=true to replace it or choose another outputPath`,
        'MCSTRUCTURE_OUTPUT_EXISTS',
      );
    }
    return {
      inputPath,
      targetPath,
      mode: 'explicit',
      overwrite: overwrite === true,
      explicitPath: true,
    };
  }
  if (overwrite === true) {
    return {
      inputPath,
      targetPath: inputPath,
      mode: 'overwrite-input',
      overwrite: true,
      explicitPath: false,
    };
  }
  const targetPath = defaultOutputName(inputPath);
  return {
    inputPath,
    targetPath,
    mode: 'auto-save-as',
    overwrite: false,
    explicitPath: false,
  };
}

function isInside(root, target) {
  const caseFold = process.platform === 'win32';
  const normalizedRoot = caseFold ? root.toLowerCase() : root;
  const normalizedTarget = caseFold ? target.toLowerCase() : target;
  const relative = path.relative(normalizedRoot, normalizedTarget);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

async function canonicalPath(targetPath) {
  let current = path.resolve(targetPath);
  const suffix = [];
  while (true) {
    try {
      const real = await fs.realpath(current);
      return suffix.length === 0 ? real : path.join(real, ...suffix.reverse());
    } catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) {
        throw wrapFileError('resolve path', targetPath, error);
      }
      const parent = path.dirname(current);
      if (parent === current) return current;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

export async function assertWriteAllowed(ctx, exec, targetPath) {
  const policy = resolveRuntimePolicy(ctx, exec);
  if (policy.mode === 'read-only') {
    throw new McstructureError(
      `DSH file policy is read-only, refusing to write ${JSON.stringify(targetPath)}; pass dryRun=true to inspect changes without saving`,
      'DSH_FILE_POLICY_DENIED',
    );
  }
  if (policy.mode === 'workspace-write') {
    const workspaceRoot = await canonicalPath(policy.workspaceRoot);
    const target = await canonicalPath(targetPath);
    if (!isInside(workspaceRoot, target)) {
      throw new McstructureError(
        `DSH file policy is workspace-write; target ${JSON.stringify(target)} is outside the workspace root ${JSON.stringify(workspaceRoot)}`,
        'DSH_FILE_POLICY_DENIED',
      );
    }
    return target;
  }
  if (policy.mode === 'danger-full-access') {
    return canonicalPath(targetPath);
  }
  throw new McstructureError(
    `unsupported DSH file policy mode ${JSON.stringify(policy.mode)}; refusing write`,
    'DSH_FILE_POLICY_DENIED',
  );
}

export async function saveOutputBytes(ctx, exec, targetPath, bytes, options = {}) {
  const overwrite = options.overwrite === true;
  if (!Buffer.isBuffer(bytes)) throw new McstructureError('saveOutputBytes expects a Buffer', 'MCSTRUCTURE_INTERNAL');
  const actualPath = await assertWriteAllowed(ctx, exec, targetPath);
  let targetStat;
  try {
    targetStat = await fs.stat(actualPath);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') targetStat = null;
    else throw wrapFileError('stat', actualPath, error);
  }
  if (targetStat && targetStat.isDirectory()) {
    throw new McstructureError(`output path ${JSON.stringify(actualPath)} is a directory`, 'MCSTRUCTURE_OUTPUT_IS_DIRECTORY');
  }
  if (targetStat && !overwrite) {
    throw new McstructureError(
      `output file ${JSON.stringify(actualPath)} already exists; pass overwrite=true to replace it or choose another outputPath`,
      'MCSTRUCTURE_OUTPUT_EXISTS',
    );
  }

  const directory = path.dirname(actualPath);
  try {
    await fs.mkdir(directory, { recursive: true });
  } catch (error) {
    throw wrapFileError('cannot create output directory', directory, error);
  }
  const temporaryPath = path.join(
    directory,
    `.${path.basename(actualPath)}.tmp-${process.pid}-${randomUUID()}`,
  );
  const mode = targetStat && targetStat.isFile() ? targetStat.mode & 0o777 : 0o666;
  let handle;
  try {
    handle = await fs.open(temporaryPath, 'wx', mode);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporaryPath, actualPath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fs.unlink(temporaryPath).catch(() => {});
    throw wrapFileError('cannot write output file', actualPath, error);
  }
  return {
    path: actualPath,
    bytesWritten: bytes.length,
    overwrote: targetStat !== null,
  };
}

export async function verifySavedFile(savedPath, expectedBytes) {
  let bytes;
  try {
    bytes = await fs.readFile(savedPath);
  } catch (error) {
    throw wrapFileError('cannot read back saved file', savedPath, error);
  }
  if (Buffer.compare(bytes, expectedBytes) !== 0) {
    throw new McstructureError(
      `saved file ${JSON.stringify(savedPath)} does not match the generated bytes`,
      'MCSTRUCTURE_VERIFY_MISMATCH',
    );
  }
  let doc;
  try {
    doc = parseMcstructure(bytes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new McstructureError(
      `saved file ${JSON.stringify(savedPath)} cannot be parsed back: ${message}`,
      'MCSTRUCTURE_VERIFY_PARSE',
    );
  }
  return { bytes, doc };
}

export async function fileExists(targetPath) {
  const stat = await statOrNull(targetPath);
  return stat !== null;
}

export function isPathInsideWorkspace(root, target) {
  return isInside(root, target);
}
