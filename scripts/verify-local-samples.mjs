/**
 * Optional local-corpus smoke test.
 *
 * Usage:
 *   node scripts/verify-local-samples.mjs [file-or-directory ...]
 *   MCSTRUCTURE_SAMPLES="dir1;dir2" node scripts/verify-local-samples.mjs
 *   node scripts/verify-local-samples.mjs --no-transform
 *
 * Without positional paths it scans ~/Downloads and the development v2 fixture
 * directory when they exist. Nothing is written; transformations run on
 * in-memory documents.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseMcstructure, serializeDocument } from '../src/document.js';
import { validateDocument } from '../src/validate.js';
import { analyzeCommandChains } from '../src/commands.js';
import { rotateStructure, mirrorStructure } from '../src/transforms.js';

const args = process.argv.slice(2);
const options = { transform: true };
const roots = [];
for (const arg of args) {
  if (arg === '--no-transform') options.transform = false;
  else if (arg === '--transform') options.transform = true;
  else roots.push(arg);
}
if (roots.length === 0) {
  const fromEnv = process.env.MCSTRUCTURE_SAMPLES;
  if (fromEnv) roots.push(...fromEnv.split(path.delimiter).filter(Boolean));
  else {
    roots.push(path.join(os.homedir(), 'Downloads'));
    roots.push(path.join(os.tmpdir(), 'dsh-v2-fixtures'));
  }
}

async function collect(target, seen) {
  let stat;
  try {
    stat = await fs.stat(target);
  } catch (error) {
    if (error && error.code === 'ENOENT' && target.includes('dsh-v2-fixtures')) return;
    throw error;
  }
  if (stat.isFile()) {
    if (target.toLowerCase().endsWith('.mcstructure')) seen.add(path.resolve(target));
    return;
  }
  if (!stat.isDirectory()) return;
  for (const entry of await fs.readdir(target, { withFileTypes: true })) {
    const child = path.join(target, entry.name);
    if (entry.isDirectory()) await collect(child, seen);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.mcstructure')) seen.add(path.resolve(child));
  }
}

const files = new Set();
for (const root of roots) await collect(root, files);
const ordered = [...files].sort((left, right) => left.localeCompare(right));
if (ordered.length === 0) {
  console.error('No .mcstructure files found. Pass directories or set MCSTRUCTURE_SAMPLES.');
  process.exit(2);
}

let failures = 0;
const totals = {
  files: 0,
  bytes: 0,
  v1: 0,
  v2: 0,
  compressed: 0,
  commands: 0,
  chains: 0,
  warnings: 0,
  transformed: 0,
};

function fail(file, reason) {
  failures++;
  console.log(`FAIL ${file}: ${reason}`);
}

for (const file of ordered) {
  totals.files++;
  let bytes;
  try {
    bytes = await fs.readFile(file);
  } catch (error) {
    fail(file, `read: ${error.message}`);
    continue;
  }
  totals.bytes += bytes.length;
  let doc;
  try {
    doc = parseMcstructure(bytes);
  } catch (error) {
    fail(file, `parse: ${error.message}`);
    continue;
  }
  if (doc.formatVersion === 1) totals.v1++;
  else totals.v2++;
  if (doc.compressed) totals.compressed++;

  const validation = validateDocument(doc);
  totals.warnings += validation.warningCount;
  if (!validation.valid) {
    fail(file, `validate: ${validation.errorCount} error(s), first: ${validation.errors[0]?.message ?? 'unknown'}`);
    continue;
  }
  let serialized;
  try {
    serialized = serializeDocument(doc);
  } catch (error) {
    fail(file, `serialize: ${error.message}`);
    continue;
  }
  if (Buffer.compare(serialized, bytes) !== 0) {
    fail(file, 'no-op serialize did not reproduce the original bytes');
    continue;
  }

  let commandBlocks = 0;
  let chains = 0;
  try {
    const analysis = analyzeCommandChains(doc, { includeCommands: false });
    commandBlocks = analysis.commandBlockCount;
    chains = analysis.chainCount;
    totals.commands += commandBlocks;
    totals.chains += chains;
  } catch (error) {
    fail(file, `command analysis: ${error.message}`);
    continue;
  }

  if (options.transform) {
    const checks = [];
    for (const [label, apply] of [
      ['rotate90', (d) => rotateStructure(d, 90)],
      ['mirrorX', (d) => mirrorStructure(d, 'x')],
    ]) {
      try {
        const transformed = parseMcstructure(bytes);
        apply(transformed);
        const result = validateDocument(transformed);
        if (!result.valid) throw new Error(`${result.errorCount} validation error(s), first: ${result.errors[0]?.message ?? 'unknown'}`);
        checks.push(label);
      } catch (error) {
        fail(file, `${label}: ${error.message}`);
      }
    }
    totals.transformed += checks.length;
  }

  console.log(`OK   ${file} | v${doc.formatVersion}${doc.compressed ? ' compressed' : ''} | ${bytes.length} bytes | commands ${commandBlocks} | chains ${chains} | warnings ${validation.warningCount}`);
}

console.log('');
console.log(JSON.stringify(totals, null, 2));
console.log(failures === 0 ? 'All checks passed.' : `${failures} file/check failure(s).`);
process.exit(failures === 0 ? 0 : 1);
