import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEmptyStructure } from './helpers.mjs';
import {
  parseMcstructure,
  serializeDocument,
  getOrigin,
  getSize,
} from '../src/document.js';
import { validateDocument } from '../src/validate.js';

test('synthetic v1 structure parses, validates and round-trips byte-for-byte', () => {
  const bytes = makeEmptyStructure({ version: 1, size: [3, 4, 1], origin: [1, 64, -2] });
  const doc = parseMcstructure(bytes);
  assert.equal(doc.formatVersion, 1);
  assert.deepEqual(getSize(doc), [3, 4, 1]);
  assert.deepEqual(getOrigin(doc), [1, 64, -2]);
  assert.equal(validateDocument(doc).valid, true);
  assert.ok(Buffer.compare(serializeDocument(doc), bytes) === 0);
});

test('synthetic v2 structure parses, validates and round-trips byte-for-byte', () => {
  const bytes = makeEmptyStructure({ version: 2, size: [2, 2, 2], origin: [10, 20, 30] });
  const doc = parseMcstructure(bytes);
  assert.equal(doc.formatVersion, 2);
  assert.deepEqual(getSize(doc), [2, 2, 2]);
  assert.equal(doc.compressed, false);
  assert.equal(validateDocument(doc).valid, true);
  assert.ok(Buffer.compare(serializeDocument(doc), bytes) === 0);
});

test('synthetic compressed v2 structure uses root inner framing and round-trips', () => {
  const bytes = makeEmptyStructure({ version: 2, size: [3, 4, 1], origin: [5, 6, 7], compressed: true });
  const doc = parseMcstructure(bytes);
  assert.equal(doc.formatVersion, 2);
  assert.equal(doc.compressed, true);
  assert.equal(doc.innerFraming, 'root');
  assert.equal(validateDocument(doc).valid, true);
  assert.ok(Buffer.compare(serializeDocument(doc), bytes) === 0);
});
