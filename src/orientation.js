/**
 * Yaw-only block-state orientation transforms.
 *
 * Supported transforms are 90/180/270 degree rotations about the vertical
 * axis (clockwise when viewed from above) and mirrors across the X (east/west)
 * or Z (north/south) plane. These match the transforms a Bedrock structure
 * block applies to a saved structure.
 *
 * Directional state keys that are not understood are errors by default because
 * leaving them unchanged would silently change what the transformed block
 * represents. Callers can opt into `unknownOrientation: 'keep'`, which records
 * a warning and preserves those state values.
 */

import { McstructureError } from './errors.js';
import { FACING_DIRECTIONS, FACING_NAMES } from './command-blocks.js';

const CARDINAL_VECTORS = Object.freeze({
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
});

const FACE_VECTORS = Object.freeze({
  ...CARDINAL_VECTORS,
  up: [0, 1, 0],
  down: [0, -1, 0],
});

const VECTOR_TO_NAME = new Map();
for (const [name, vec] of Object.entries(FACE_VECTORS)) VECTOR_TO_NAME.set(vec.join(','), name);

const DIRECTION_NAMES = ['south', 'west', 'north', 'east'];
const WEIRDO_DIRECTION_NAMES = ['east', 'west', 'south', 'north'];

const NOOP_ORIENTATION_KEYS = new Set([
  'attachment',
  'big_dripleaf_head',
  'head_piece_bit',
]);

const VALUE_HANDLERS = new Map([
  ['facing_direction', transformFacingDirectionNumber],
  ['minecraft:facing_direction', (value, transform) => transformDirectionString(value, transform, true, 'minecraft:facing_direction')],
  ['minecraft:cardinal_direction', (value, transform) => transformDirectionString(value, transform, false, 'minecraft:cardinal_direction')],
  ['direction', transformLegacyDirectionNumber],
  ['minecraft:direction', transformLegacyDirectionNumber],
  ['weirdo_direction', transformWeirdoDirectionNumber],
  ['minecraft:weirdo_direction', transformWeirdoDirectionNumber],
  ['pillar_axis', (value, transform) => transformAxis(value, transform, 'pillar_axis')],
  ['minecraft:pillar_axis', (value, transform) => transformAxis(value, transform, 'minecraft:pillar_axis')],
  ['minecraft:portal_axis', (value, transform) => transformAxis(value, transform, 'minecraft:portal_axis')],
  ['minecraft:block_face', (value, transform) => transformDirectionString(value, transform, true, 'minecraft:block_face')],
  ['torch_facing_direction', transformTorchDirection],
  ['minecraft:torch_facing_direction', transformTorchDirection],
  ['lever_direction', transformLeverDirection],
  ['minecraft:lever_direction', transformLeverDirection],
  ['door_hinge_bit', transformDoorHinge],
  ['minecraft:door_hinge_bit', transformDoorHinge],
  ['multi_face_direction_bits', transformMultiFaceDirectionBits],
  ['minecraft:multi_face_direction_bits', transformMultiFaceDirectionBits],
  ['vine_direction_bits', transformVineDirectionBits],
  ['minecraft:vine_direction_bits', transformVineDirectionBits],
  ['minecraft:corner', transformCorner],
]);

const WALL_CONNECTION_KEY = /^(.*wall_connection_type_)(north|south|east|west)$/;
const CONNECTION_KEY = /^(.*connection_)(north|south|east|west)$/;
const ORIENTATION_KEY_HINT = /(facing|direction|axis|rotation|orient|hinge|rail|corner|lever|block_face|head|wall_connection_type|connection)/i;

export function isMirrorTransform(transform) {
  return transform.kind === 'mirror';
}

export function quarterTurns(transform) {
  return transform.kind === 'rotate' ? Math.round(transform.degrees / 90) : 0;
}

/**
 * Validate and normalize a high-level transform descriptor.
 * @param {{kind:'rotate', degrees:number}|{kind:'mirror', axis:'x'|'z'}} transform
 */
export function assertTransform(transform) {
  if (!transform || typeof transform !== 'object') {
    throw new McstructureError('transform must be an object', 'MCSTRUCTURE_INVALID_TRANSFORM');
  }
  if (transform.kind === 'rotate') {
    if (![90, 180, 270].includes(transform.degrees)) {
      throw new McstructureError('rotation degrees must be 90, 180, or 270', 'MCSTRUCTURE_INVALID_TRANSFORM');
    }
    return transform;
  }
  if (transform.kind === 'mirror') {
    if (transform.axis !== 'x' && transform.axis !== 'z') {
      throw new McstructureError('mirror axis must be x or z', 'MCSTRUCTURE_INVALID_TRANSFORM');
    }
    return transform;
  }
  throw new McstructureError(`unknown transform kind ${JSON.stringify(transform.kind)}`, 'MCSTRUCTURE_INVALID_TRANSFORM');
}

/**
 * Transform a direction vector's yaw component. The Y component is unchanged.
 */
export function transformYawVector(x, z, transform) {
  if (transform.kind === 'mirror') {
    return transform.axis === 'x' ? [-x, z] : [x, -z];
  }
  switch (transform.degrees) {
    case 90: return [-z, x];
    case 180: return [-x, -z];
    case 270: return [z, -x];
    default: throw new McstructureError('rotation degrees must be 90, 180, or 270', 'MCSTRUCTURE_INVALID_TRANSFORM');
  }
}

/**
 * Transform a yaw angle in degrees. North is -Z, south +Z, east +X, west -X;
 * yaw 0 faces south and yaw increases clockwise when viewed from above.
 */
export function transformYawDegrees(yaw, transform) {
  let result = yaw;
  if (transform.kind === 'mirror') {
    result = transform.axis === 'x' ? -yaw : 180 - yaw;
  } else {
    result = yaw + transform.degrees;
  }
  result %= 360;
  if (result < 0) result += 360;
  return result;
}

/**
 * Transform a direction name. `allowVertical` controls whether up/down are
 * accepted.
 */
export function transformDirectionName(name, transform, allowVertical = true) {
  if (typeof name !== 'string') return null;
  const key = name.trim().toLowerCase();
  const vector = FACE_VECTORS[key];
  if (!vector) return null;
  if (!allowVertical && (key === 'up' || key === 'down')) return null;
  const [nx, nz] = transformYawVector(vector[0], vector[2], transform);
  return VECTOR_TO_NAME.get(`${nx},${vector[1]},${nz}`) ?? null;
}

function transformDirectionString(value, transform, allowVertical, key) {
  const direction = transformDirectionName(value, transform, allowVertical);
  if (direction === null) {
    throw new McstructureError(
      `orientation state ${key} has unsupported value ${JSON.stringify(value)}`,
      'MCSTRUCTURE_UNKNOWN_ORIENTATION',
    );
  }
  return direction;
}

function transformFacingDirectionNumber(value, transform) {
  if (!Number.isInteger(value) || value < 0 || value > 5) {
    throw new McstructureError(`orientation state facing_direction has unsupported value ${String(value)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
  }
  const direction = transformDirectionName(FACING_NAMES[value], transform, true);
  return FACING_DIRECTIONS[direction];
}

function transformLegacyDirectionNumber(value, transform) {
  if (!Number.isInteger(value) || value < 0 || value > 3) {
    throw new McstructureError(`orientation state direction has unsupported value ${String(value)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
  }
  const direction = transformDirectionName(DIRECTION_NAMES[value], transform, false);
  return DIRECTION_NAMES.indexOf(direction);
}

function transformWeirdoDirectionNumber(value, transform) {
  if (!Number.isInteger(value) || value < 0 || value > 3) {
    throw new McstructureError(`orientation state weirdo_direction has unsupported value ${String(value)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
  }
  const direction = transformDirectionName(WEIRDO_DIRECTION_NAMES[value], transform, false);
  return WEIRDO_DIRECTION_NAMES.indexOf(direction);
}

export {
  transformFacingDirectionNumber,
  transformLegacyDirectionNumber,
  transformWeirdoDirectionNumber,
};

function transformAxis(value, transform, key) {
  if (value !== 'x' && value !== 'y' && value !== 'z') {
    throw new McstructureError(`orientation state ${key} has unsupported value ${JSON.stringify(value)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
  }
  if (transform.kind === 'mirror' || transform.degrees === 180) return value;
  if (value === 'y') return value;
  return value === 'x' ? 'z' : 'x';
}

function transformTorchDirection(value, transform) {
  if (value === 'top' || value === 'bottom' || value === 'unknown') return value;
  const direction = transformDirectionName(value, transform, true);
  if (direction === null) {
    throw new McstructureError(`orientation state torch_facing_direction has unsupported value ${JSON.stringify(value)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
  }
  return direction;
}

function transformLeverDirection(value, transform) {
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (FACE_VECTORS[lowered] && lowered !== 'up' && lowered !== 'down') {
      return transformDirectionName(lowered, transform, false);
    }
    const match = /^(up|down)_(north_south|east_west)$/.exec(lowered);
    if (match) {
      let axis = match[2];
      if (transform.kind === 'rotate' && transform.degrees !== 180) {
        axis = axis === 'north_south' ? 'east_west' : 'north_south';
      }
      return `${match[1]}_${axis}`;
    }
  }
  throw new McstructureError(`orientation state lever_direction has unsupported value ${JSON.stringify(value)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
}

function transformDoorHinge(value, transform) {
  if (!Number.isInteger(value) || (value !== 0 && value !== 1)) {
    throw new McstructureError(`orientation state door_hinge_bit has unsupported value ${String(value)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
  }
  if (transform.kind !== 'mirror') return value;
  return 1 - value;
}

function transformDirectionBits(value, bitDirections, transform, label) {
  const maxBits = bitDirections.length;
  if (!Number.isInteger(value) || value < 0 || value > (1 << maxBits) - 1) {
    throw new McstructureError(`orientation state ${label} has unsupported value ${String(value)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
  }
  let out = 0;
  for (let bit = 0; bit < maxBits; bit++) {
    if ((value & (1 << bit)) === 0) continue;
    const direction = bitDirections[bit];
    const next = transformDirectionName(direction, transform, true);
    if (next === null) {
      throw new McstructureError(`orientation state ${label} contains unsupported direction ${JSON.stringify(direction)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
    }
    const nextBit = bitDirections.indexOf(next);
    if (nextBit === -1) {
      throw new McstructureError(`orientation state ${label} cannot represent transformed direction ${JSON.stringify(next)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
    }
    out |= 1 << nextBit;
  }
  return out;
}

function transformMultiFaceDirectionBits(value, transform) {
  // Bit order used by glow lichen and sculk vein.
  return transformDirectionBits(
    value,
    ['down', 'up', 'south', 'west', 'north', 'east'],
    transform,
    'multi_face_direction_bits',
  );
}

function transformVineDirectionBits(value, transform) {
  // Vines use the legacy four-direction bit order (S, W, N, E).
  return transformDirectionBits(value, ['south', 'west', 'north', 'east'], transform, 'vine_direction_bits');
}

function transformCorner(value, transform) {
  if (typeof value !== 'string') {
    throw new McstructureError(`orientation state corner has unsupported value ${JSON.stringify(value)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
  }
  const lowered = value.toLowerCase();
  if (lowered === 'none') return value;
  const match = /^(inner|outer)_(left|right)$/.exec(lowered);
  if (!match) {
    throw new McstructureError(`orientation state corner has unsupported value ${JSON.stringify(value)}`, 'MCSTRUCTURE_UNKNOWN_ORIENTATION');
  }
  if (transform.kind !== 'mirror') return value;
  return `${match[1]}_${match[2] === 'left' ? 'right' : 'left'}`;
}

function unsupportedOrientation(blockName, key, value, mode, warnings) {
  const detail = `block ${blockName}: state ${key}=${JSON.stringify(value)} cannot be orientation-transformed`;
  if (mode === 'keep') {
    warnings.push(`${detail}; left unchanged`);
    return { keep: true };
  }
  throw new McstructureError(
    `${detail}. Use unknownOrientation="keep" to proceed and leave it unchanged`,
    'MCSTRUCTURE_UNKNOWN_ORIENTATION',
  );
}

/**
 * Transform one block palette entry's states.
 * @returns {{ states: Record<string, unknown>, changed: boolean, warnings: string[] }}
 */
export function transformBlockState(blockName, states, transform, options = {}) {
  const mode = options.unknownOrientation === 'keep' ? 'keep' : 'error';
  assertTransform(transform);
  const warnings = [];
  if (!states || typeof states !== 'object' || Array.isArray(states)) {
    return { states, changed: false, warnings };
  }

  const keys = Object.keys(states);
  let relevant = false;
  for (const key of keys) {
    if (VALUE_HANDLERS.has(key)) {
      relevant = true;
      break;
    }
    if (WALL_CONNECTION_KEY.test(key) || CONNECTION_KEY.test(key)) {
      relevant = true;
      break;
    }
    if (!NOOP_ORIENTATION_KEYS.has(key) && ORIENTATION_KEY_HINT.test(key)) {
      relevant = true;
      break;
    }
  }
  if (!relevant) return { states, changed: false, warnings };

  const out = {};
  let changed = false;
  for (const [key, value] of Object.entries(states)) {
    const connectionMatch = WALL_CONNECTION_KEY.exec(key) ?? CONNECTION_KEY.exec(key);
    if (connectionMatch) {
      const newDirection = transformDirectionName(connectionMatch[2], transform, false);
      if (newDirection === null) {
        const decision = unsupportedOrientation(blockName, key, value, mode, warnings);
        if (decision.keep) out[key] = value;
        continue;
      }
      const newKey = `${connectionMatch[1]}${newDirection}`;
      out[newKey] = value;
      if (newKey !== key) changed = true;
      continue;
    }
    if (NOOP_ORIENTATION_KEYS.has(key)) {
      out[key] = value;
      continue;
    }
    const handler = VALUE_HANDLERS.get(key);
    if (handler) {
      try {
        const next = handler(value, transform);
        out[key] = next;
        if (next !== value) changed = true;
      } catch (error) {
        if (!(error instanceof McstructureError) || error.code !== 'MCSTRUCTURE_UNKNOWN_ORIENTATION') throw error;
        const decision = unsupportedOrientation(blockName, key, value, mode, warnings);
        if (decision.keep) out[key] = value;
        else throw error;
      }
      continue;
    }
    if (ORIENTATION_KEY_HINT.test(key)) {
      const decision = unsupportedOrientation(blockName, key, value, mode, warnings);
      if (decision.keep) out[key] = value;
      continue;
    }
    out[key] = value;
  }

  return { states: changed ? out : states, changed, warnings };
}

export { NOOP_ORIENTATION_KEYS };
