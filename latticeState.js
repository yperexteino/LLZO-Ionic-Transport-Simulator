/* eslint-disable no-undef */
/* ============================================================
 * LLZO TRANSPORT LAB — LATTICE STATE (FINAL v5.4)
 * ============================================================
 * Goals:
 * - Deterministic state generation
 * - Vacancy-based ion initialization (mobility preserved)
 * - Runtime RNG isolated from serializable state
 * - Lightweight snapshots with optional static payload
 * - Safe restore / replay / comparison support
 * - Strong validation and strict restore rejection
 * ============================================================ */

import {
  clamp,
  MODEL_PARAMS,
  normalizeDoping,
  normalizeTemperature,
} from '../constants';
import { deriveLlzoModel } from '../llzoModel';

export const MODULE_VERSION = '5.4.0';
export const SNAPSHOT_VERSION = 5;

export const MAX_NEIGHBORS = 4;

export const PHASE = Object.freeze({
  BURN_IN: 0,
  PRODUCTION: 1,
});

export const SITE_TYPE = Object.freeze({
  NORMAL: 0,
  DOPANT: 1,
});

export const SITE_FLAGS = Object.freeze({
  DOPANT: 1 << 0,
  ASSOCIATION_TRAP: 1 << 1,
  CLUSTER: 1 << 2,
  BOUNDARY: 1 << 3,
});

export const DEFAULT_BURN_IN_STEPS = 5000;
export const DEFAULT_GRID_SPACING = 1;

/* =========================
 * RUNTIME STORE
 * ======================= */

const runtimeStore = new WeakMap();

function setRuntime(state, runtime) {
  runtimeStore.set(state, runtime);
  return state;
}

export function getRuntime(state) {
  return runtimeStore.get(state) || null;
}

export function getRuntimeRng(state) {
  return runtimeStore.get(state)?.rng ?? null;
}

export function setRuntimeRng(state, rng) {
  if (!state || typeof state !== 'object') return state;
  const current = runtimeStore.get(state) || {};
  runtimeStore.set(state, { ...current, rng });
  return state;
}

/* =========================
 * HELPERS
 * ======================= */

function createRunId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }

  // ID only; never used for simulation determinism.
  return `run_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

function createPRNG(seed) {
  let t = seed >>> 0;

  const rng = function () {
    t += 0x6D2B79F5;
    let r = Math.imul(t ^ (t >>> 15), t | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    r = (r ^ (r >>> 14)) >>> 0;
    rng._state = t >>> 0;
    return r / 4294967296;
  };

  rng._state = t >>> 0;
  rng.getState = () => t >>> 0;
  rng.setState = (nextState) => {
    t = nextState >>> 0;
    rng._state = t >>> 0;
    return rng._state;
  };
  rng.next = rng;

  return rng;
}

function getRngState(rng) {
  if (!rng) return 0;
  if (typeof rng.getState === 'function') return rng.getState() >>> 0;
  if (typeof rng._state === 'number') return rng._state >>> 0;
  return 0;
}

function cloneSerializable(value) {
  if (value == null) return value;

  if (typeof globalThis.structuredClone === 'function') {
    try {
      return globalThis.structuredClone(value);
    } catch {
      // fall through
    }
  }

  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function cloneTypedArray(array) {
  return new array.constructor(array);
}

function wrap(value, max) {
  return ((value % max) + max) % max;
}

function index(x, y, width) {
  return y * width + x;
}

function shuffle(values, rng) {
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = values[i];
    values[i] = values[j];
    values[j] = t;
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function ensureTypedArray(name, source, Ctor, expectedLength, fillValue = 0) {
  let out;

  if (source == null) {
    out = new Ctor(expectedLength);
  } else if (source instanceof Ctor) {
    out = new Ctor(source);
  } else {
    out = new Ctor(source);
  }

  if (expectedLength != null && out.length !== expectedLength) {
    throw new Error(
      `${name} length mismatch: expected ${expectedLength}, got ${out.length}`
    );
  }

  if (fillValue !== 0) {
    out.fill(fillValue);
  }

  return out;
}

function stableStringify(value) {
  const seen = new WeakSet();

  const walk = (input) => {
    if (input === null || typeof input !== 'object') {
      return JSON.stringify(input);
    }

    if (seen.has(input)) {
      return '"[Circular]"';
    }

    seen.add(input);

    if (Array.isArray(input)) {
      return `[${input.map(walk).join(',')}]`;
    }

    const keys = Object.keys(input).sort();
    const parts = [];
    for (const key of keys) {
      parts.push(`${JSON.stringify(key)}:${walk(input[key])}`);
    }
    return `{${parts.join(',')}}`;
  };

  return walk(value);
}

function fnv1a32(seed = 0x811c9dc5) {
  let hash = seed >>> 0;
  return (chunk) => {
    const str = String(chunk);
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
      hash >>>= 0;
    }
    return hash >>> 0;
  };
}

function computeChecksum(snapshot) {
  const hash = fnv1a32();
  hash(snapshot.kind || '');
  hash(snapshot.version || '');
  hash(stableStringify(snapshot.meta || {}));

  const arrays = [
    snapshot.positions,
    snapshot.neighbors,
    snapshot.siteType,
    snapshot.siteFlags,
    snapshot.occupancy,
    snapshot.ionIndex,
    snapshot.ionPositions,
    snapshot.energyBarrier,
    snapshot.mobilityField,
    snapshot.heatmap,
  ];

  for (const arr of arrays) {
    if (!arr) continue;
    const len = arr.length;
    hash(len);
    const step = Math.max(1, Math.floor(len / 2048));
    for (let i = 0; i < len; i += step) {
      hash(arr[i]);
    }
  }

  if (snapshot.physics) {
    hash(stableStringify(snapshot.physics));
  }

  return hash();
}

function syncMetaFromRuntime(state) {
  const rng = getRuntimeRng(state);
  if (state?.meta) {
    state.meta.rngState = getRngState(rng) || state.meta.rngState || state.meta.seed || 0;
  }
}

/* =========================
 * INITIALIZATION
 * ======================= */

function initPositions(state) {
  const { width, height, spacing, positions } = state;
  let p = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      positions[p++] = (x + 0.5) * spacing;
      positions[p++] = (y + 0.5) * spacing;
    }
  }
}

function initNeighbors(state) {
  const { width, height, neighbors } = state;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = index(x, y, width);
      const b = i * MAX_NEIGHBORS;

      neighbors[b + 0] = index(wrap(x - 1, width), y, width);
      neighbors[b + 1] = index(wrap(x + 1, width), y, width);
      neighbors[b + 2] = index(x, wrap(y - 1, height), width);
      neighbors[b + 3] = index(x, wrap(y + 1, height), width);
    }
  }
}

function initDopants(state, rng) {
  const { numSites, doping, siteType, siteFlags, meta } = state;

  const count = Math.floor(numSites * doping);
  const order = new Int32Array(numSites);

  for (let i = 0; i < numSites; i++) {
    order[i] = i;
  }

  shuffle(order, rng);

  for (let i = 0; i < count; i++) {
    const idx = order[i];
    siteType[idx] = SITE_TYPE.DOPANT;
    siteFlags[idx] |= SITE_FLAGS.DOPANT;
  }

  meta.numDopants = count;
}

function initOccupancyWithVacancies(state, rng, vacancyCountOverride = null) {
  const {
    numSites,
    siteType,
    occupancy,
    ionIndex,
    ionPositions,
    meta,
  } = state;

  const availableSites = new Int32Array(numSites - meta.numDopants);
  let aIdx = 0;

  for (let i = 0; i < numSites; i++) {
    if (siteType[i] !== SITE_TYPE.DOPANT) {
      availableSites[aIdx++] = i;
    }
  }

  shuffle(availableSites, rng);

  const requestedVacancyCount =
    Number.isInteger(vacancyCountOverride) && vacancyCountOverride >= 0
      ? vacancyCountOverride
      : null;

  const derivedVacancyCount =
    requestedVacancyCount ??
    Math.floor(availableSites.length * clamp(state.physics?.lattice?.vacancyFraction ?? meta.doping, 0, 1));

  const vacancyCount = clamp(
    derivedVacancyCount,
    0,
    availableSites.length
  );

  occupancy.fill(0);
  ionIndex.fill(-1);
  ionPositions.fill(-1);

  let ionCount = 0;

  for (let i = 0; i < availableSites.length; i++) {
    const siteIdx = availableSites[i];

    if (i >= vacancyCount) {
      occupancy[siteIdx] = 1;
      ionIndex[siteIdx] = ionCount;
      ionPositions[ionCount] = siteIdx;
      ionCount++;
    }
  }

  meta.numIons = ionCount;
  meta.numVacancies = vacancyCount;
  meta.vacancyRatio = availableSites.length > 0 ? vacancyCount / availableSites.length : 0;
}

function initPhysicsFields(state, model = null) {
  const {
    numSites,
    siteType,
    siteFlags,
    neighbors,
    energyBarrier,
    mobilityField,
  } = state;

  const lattice = model?.lattice ?? null;
  const baseBarrier = clamp(
    lattice?.baseBarrier ?? 0.30,
    0.02,
    4
  );
  const associationPenalty = clamp(
    lattice?.associationBarrierPenalty ?? 0.02,
    0,
    1
  );
  const clusteringPenalty = clamp(
    lattice?.clusteringBarrierPenalty ?? 0.04,
    0,
    1
  );
  const barrierSpread = clamp(
    lattice?.barrierSpread ?? 0.02,
    0.001,
    0.5
  );
  const mobilityScale = clamp(
    lattice?.mobilityScale ?? 1,
    1e-12,
    1.5
  );
  const siteMobilityFloor = clamp(
    lattice?.siteMobilityFloor ?? 1e-12,
    1e-12,
    0.25
  );
  const trapStrength = clamp(
    lattice?.trapStrength ?? 0,
    0,
    1
  );
  const clusterStrength = clamp(
    lattice?.clusterStrength ?? 0,
    0,
    1
  );

  for (let i = 0; i < numSites; i++) {
    energyBarrier[i] = 0;
    mobilityField[i] = 1;
    siteFlags[i] &= SITE_FLAGS.DOPANT;
  }

  for (let i = 0; i < numSites; i++) {
    if (siteType[i] === SITE_TYPE.DOPANT) {
      mobilityField[i] = 0;
      continue;
    }

    let adj = 0;
    const offset = i * MAX_NEIGHBORS;

    for (let n = 0; n < MAX_NEIGHBORS; n++) {
      if (siteType[neighbors[offset + n]] === SITE_TYPE.DOPANT) adj++;
    }

    if (adj >= 1 && trapStrength > 0.05) siteFlags[i] |= SITE_FLAGS.ASSOCIATION_TRAP;
    if (adj >= 2 && clusterStrength > 0.05) siteFlags[i] |= SITE_FLAGS.CLUSTER;

    const localBarrier =
      baseBarrier +
      associationPenalty * Math.min(1, adj) +
      clusteringPenalty * Math.max(0, adj - 1) +
      barrierSpread * adj;

    energyBarrier[i] = clamp(localBarrier, 0.02, 6);

    const localMobility =
      mobilityScale *
      Math.exp(-(trapStrength * 0.55 + clusterStrength * 0.85) * adj);

    mobilityField[i] = clamp(localMobility, siteMobilityFloor, 1.0);
  }
}

function initHeatmap(state) {
  state.heatmap.fill(0);
}

function buildGeometry(state) {
  initPositions(state);
  initNeighbors(state);
}

function reconcileCounts(state) {
  const { siteType, occupancy, meta } = state;

  let dopants = 0;
  let ions = 0;
  let vacancies = 0;

  for (let i = 0; i < meta.numSites; i++) {
    if (siteType[i] === SITE_TYPE.DOPANT) {
      dopants++;
      continue;
    }

    if (occupancy[i] === 1) ions++;
    else vacancies++;
  }

  meta.numDopants = dopants;
  meta.numIons = ions;
  meta.numVacancies = vacancies;
  meta.vacancyRatio = meta.numSites > dopants ? vacancies / (meta.numSites - dopants) : 0;

  return meta;
}

function rebuildAllDerived(state) {
  initPhysicsFields(state, state.physics);
  reconcileCounts(state);
}

/* =========================
 * MAIN FACTORY
 * ======================= */

export function createLatticeState(config = {}) {
  const width = Math.max(1, config.width || 64);
  const height = Math.max(1, config.height || 64);

  const doping = normalizeDoping(config.doping ?? 0.03, 0.03);
  const temperature = normalizeTemperature(config.temperature ?? 300, 300);

  const seed = (config.seed ?? 12345) >>> 0;
  const spacing = isFiniteNumber(config.spacing) && config.spacing > 0
    ? config.spacing
    : DEFAULT_GRID_SPACING;

  const numSites = width * height;
  const runId = config.runId || createRunId();

  const state = {
    positions: new Float32Array(numSites * 2),
    neighbors: new Int32Array(numSites * MAX_NEIGHBORS),

    siteType: new Uint8Array(numSites),
    siteFlags: new Uint8Array(numSites),

    occupancy: new Int8Array(numSites),
    ionIndex: new Int32Array(numSites),
    ionPositions: new Int32Array(numSites),

    energyBarrier: new Float32Array(numSites),
    mobilityField: new Float32Array(numSites),

    heatmap: new Float32Array(numSites),

    physics: null,
    spacing,

    meta: {
      version: MODULE_VERSION,
      snapshotVersion: SNAPSHOT_VERSION,
      model: 'llzo-transport-lab',
      runId,

      width,
      height,
      numSites,

      numDopants: 0,
      numIons: 0,
      numVacancies: 0,
      vacancyRatio: 0,

      temperature,
      doping,

      simulationTime: 0,
      stepCount: 0,
      phase: PHASE.BURN_IN,

      seed,
      rngState: seed,
    },
  };

  const rng = createPRNG(seed);
  setRuntime(state, { rng });

  buildGeometry(state);
  initDopants(state, rng);

  // Default vacancy mechanism:
  // 1 vacancy per dopant, capped by the number of available non-dopant sites.
  // Override with config.vacancyCount or config.vacancyRatio if needed.
  const availableSites = numSites - state.meta.numDopants;
  let vacancyCountOverride = null;

  if (Number.isInteger(config.vacancyCount)) {
    vacancyCountOverride = config.vacancyCount;
  } else if (isFiniteNumber(config.vacancyRatio)) {
    const ratio = clamp(config.vacancyRatio, 0, 1);
    vacancyCountOverride = Math.floor(availableSites * ratio);
  }

  initOccupancyWithVacancies(state, rng, vacancyCountOverride);

  const model = deriveLlzoModel({
    temperature,
    doping,
    calibration: config.calibration || MODEL_PARAMS,
  });

  state.physics = model;
  rebuildAllDerived(state);
  initHeatmap(state);

  state.meta.rngState = getRngState(rng);
  return state;
}

/* =========================
 * SNAPSHOT / RESTORE
 * ======================= */

export function createSnapshot(state, options = {}) {
  if (!state || !state.meta) {
    throw new Error('createSnapshot: invalid lattice state');
  }

  const {
    mode = 'light',          // 'light' | 'full' | 'minimal'
    includeStatic = false,    // positions, neighbors, siteType, siteFlags
    includeDerived = false,   // energyBarrier, mobilityField
    includePhysics = true,
    includeHash = true,
  } = options;

  syncMetaFromRuntime(state);

  const meta = cloneSerializable(state.meta) || {};
  meta.version = meta.version || MODULE_VERSION;
  meta.snapshotVersion = SNAPSHOT_VERSION;
  meta.rngState = getRngState(getRuntimeRng(state)) || meta.rngState || meta.seed || 0;

  const snapshot = {
    kind: 'llzo-lattice-snapshot',
    version: SNAPSHOT_VERSION,
    mode,
    meta,
  };

  // Always keep the mutable, simulation-defining state.
  snapshot.occupancy = cloneTypedArray(state.occupancy);
  snapshot.ionIndex = cloneTypedArray(state.ionIndex);
  snapshot.ionPositions = cloneTypedArray(state.ionPositions);
  snapshot.heatmap = cloneTypedArray(state.heatmap);

  // Static/derived data is optional because it can be reconstructed from the seed.
  const saveStatic = mode === 'full' || includeStatic;
  const saveDerived = mode === 'full' || includeDerived;

  if (saveStatic) {
    snapshot.positions = cloneTypedArray(state.positions);
    snapshot.neighbors = cloneTypedArray(state.neighbors);
    snapshot.siteType = cloneTypedArray(state.siteType);
    snapshot.siteFlags = cloneTypedArray(state.siteFlags);
  }

  if (saveDerived) {
    snapshot.energyBarrier = cloneTypedArray(state.energyBarrier);
    snapshot.mobilityField = cloneTypedArray(state.mobilityField);
  }

  if (includePhysics) {
    snapshot.physics = cloneSerializable(state.physics);
  }

  if (includeHash) {
    snapshot.checksum = computeChecksum(snapshot);
  }

  return snapshot;
}

export function isSnapshotCompatible(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  if (snapshot.kind !== 'llzo-lattice-snapshot') return false;
  if (!snapshot.meta || typeof snapshot.meta !== 'object') return false;

  const width = Number(snapshot.meta.width);
  const height = Number(snapshot.meta.height);
  const numSites = Number(snapshot.meta.numSites);

  return (
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    Number.isFinite(numSites) &&
    width > 0 &&
    height > 0 &&
    width * height === numSites
  );
}

export function restoreLatticeState(snapshot, options = {}) {
  if (!isSnapshotCompatible(snapshot)) {
    throw new Error('restoreLatticeState: invalid or incompatible snapshot');
  }

  const {
    rebuildDerived = false,
    verifyChecksum = false,
  } = options;

  if (verifyChecksum && Number.isFinite(snapshot.checksum)) {
    const computed = computeChecksum(snapshot);
    if (computed !== snapshot.checksum) {
      throw new Error('restoreLatticeState: snapshot checksum mismatch');
    }
  }

  const metaIn = cloneSerializable(snapshot.meta) || {};

  const width = Math.max(1, metaIn.width || 1);
  const height = Math.max(1, metaIn.height || 1);
  const numSites = width * height;
  const spacing = isFiniteNumber(metaIn.spacing) && metaIn.spacing > 0
    ? metaIn.spacing
    : DEFAULT_GRID_SPACING;

  // Rebuild the deterministic baseline from seed + configuration.
  const state = createLatticeState({
    width,
    height,
    doping: metaIn.doping ?? 0.03,
    temperature: metaIn.temperature ?? 300,
    seed: (metaIn.seed ?? 12345) >>> 0,
    spacing,
    runId: metaIn.runId,
    vacancyCount: Number.isInteger(metaIn.numVacancies) ? metaIn.numVacancies : undefined,
    vacancyRatio: isFiniteNumber(metaIn.vacancyRatio) ? metaIn.vacancyRatio : undefined,
  });

  // Restore meta first, but keep normalized dimensions / version fields.
  state.meta = {
    ...state.meta,
    ...metaIn,
    version: metaIn.version || MODULE_VERSION,
    snapshotVersion: metaIn.snapshotVersion || SNAPSHOT_VERSION,
    model: metaIn.model || 'llzo-transport-lab',
    width,
    height,
    numSites,
    seed: (metaIn.seed ?? 12345) >>> 0,
    rngState: (metaIn.rngState ?? metaIn.seed ?? 12345) >>> 0,
  };

  // Reapply mutable simulation state.
  if (snapshot.occupancy) {
    state.occupancy.set(ensureTypedArray('occupancy', snapshot.occupancy, Int8Array, numSites));
  }

  if (snapshot.ionIndex) {
    state.ionIndex.set(ensureTypedArray('ionIndex', snapshot.ionIndex, Int32Array, numSites, -1));
  }

  if (snapshot.ionPositions) {
    state.ionPositions.set(
      ensureTypedArray('ionPositions', snapshot.ionPositions, Int32Array, numSites, -1)
    );
  }

  if (snapshot.heatmap) {
    state.heatmap.set(ensureTypedArray('heatmap', snapshot.heatmap, Float32Array, numSites));
  }

  // Optional static payload for full snapshots.
  if (snapshot.positions) {
    state.positions.set(
      ensureTypedArray('positions', snapshot.positions, Float32Array, numSites * 2)
    );
  }

  if (snapshot.neighbors) {
    state.neighbors.set(
      ensureTypedArray('neighbors', snapshot.neighbors, Int32Array, numSites * MAX_NEIGHBORS)
    );
  }

  if (snapshot.siteType) {
    state.siteType.set(
      ensureTypedArray('siteType', snapshot.siteType, Uint8Array, numSites)
    );
  }

  if (snapshot.siteFlags) {
    state.siteFlags.set(
      ensureTypedArray('siteFlags', snapshot.siteFlags, Uint8Array, numSites)
    );
  }

  if (snapshot.energyBarrier) {
    state.energyBarrier.set(
      ensureTypedArray('energyBarrier', snapshot.energyBarrier, Float32Array, numSites)
    );
  }

  if (snapshot.mobilityField) {
    state.mobilityField.set(
      ensureTypedArray('mobilityField', snapshot.mobilityField, Float32Array, numSites)
    );
  }

  if (snapshot.physics != null) {
    state.physics = cloneSerializable(snapshot.physics);
  }

  if (rebuildDerived) {
    rebuildAllDerived(state);
  } else {
    reconcileCounts(state);
  }

  // Attach runtime RNG with restored state.
  const rng = createPRNG(state.meta.seed);
  rng.setState(state.meta.rngState);
  setRuntime(state, { rng });

  // Final safety gate: a tampered snapshot must never hydrate into runtime.
  const validation = validateLatticeState(state);
  if (!validation.ok) {
    runtimeStore.delete(state);
    throw new Error(
      `restoreLatticeState: invalid snapshot rejected (${validation.issues.slice(0, 5).join('; ') || 'unknown issues'})`
    );
  }

  return state;
}

export function cloneLatticeState(state, options = {}) {
  return restoreLatticeState(createSnapshot(state, options), {
    rebuildDerived: false,
    verifyChecksum: false,
  });
}

/* =========================
 * DERIVED FIELD REBUILD API
 * ======================= */

export function rebuildDerivedFields(state, defect = null) {
  if (!state || typeof state !== 'object') return state;

  const nextModel =
    defect && defect.transport && defect.lattice
      ? defect
      : deriveLlzoModel({
          temperature: state.meta?.temperature ?? 300,
          doping: state.meta?.doping ?? 0.03,
          calibration:
            defect && !defect.transport && !defect.lattice
              ? defect
              : state.calibration || MODEL_PARAMS,
        });

  state.physics = cloneSerializable(nextModel);

  initPhysicsFields(state, state.physics);
  reconcileCounts(state);
  return state;
}

/* =========================
 * RUNTIME HELPERS
 * ======================= */

export function updatePhase(state) {
  if (
    state?.meta?.phase === PHASE.BURN_IN &&
    state.meta.stepCount >= DEFAULT_BURN_IN_STEPS
  ) {
    state.meta.phase = PHASE.PRODUCTION;
  }
}

export function setPhase(state, phase) {
  if (!state?.meta) return;
  state.meta.phase = phase;
}

export function updateHeatmap(state, siteIndex, decay = 0.995) {
  if (!state?.meta || state.meta.phase === PHASE.BURN_IN) return;
  if (!state?.heatmap || siteIndex < 0 || siteIndex >= state.heatmap.length) return;

  state.heatmap[siteIndex] = state.heatmap[siteIndex] * decay + 1;
}

export function incrementSimulationTime(state, dt = 1) {
  if (!state?.meta) return;
  state.meta.simulationTime += dt;
  state.meta.stepCount += 1;
  updatePhase(state);
}

export function syncRngState(state) {
  const rng = getRuntimeRng(state);
  if (rng && state?.meta) {
    state.meta.rngState = getRngState(rng);
  }
}

/* =========================
 * VALIDATION
 * ======================= */

export function validateLatticeState(state) {
  const issues = [];

  if (!state) {
    return {
      ok: false,
      counts: { dopants: 0, ions: 0, vacancies: 0 },
      issues: ['State is null or undefined'],
      meta: null,
    };
  }

  const {
    occupancy,
    siteType,
    siteFlags,
    ionIndex,
    ionPositions,
    positions,
    neighbors,
    energyBarrier,
    mobilityField,
    heatmap,
    meta,
  } = state;

  if (!meta) {
    issues.push('Missing meta');
  }

  const expectedSites = meta?.numSites ?? 0;
  const expectedWidth = meta?.width ?? 0;
  const expectedHeight = meta?.height ?? 0;

  if (expectedWidth * expectedHeight !== expectedSites) {
    issues.push('meta.width * meta.height does not match meta.numSites');
  }

  if (positions && positions.length !== expectedSites * 2) {
    issues.push('positions length mismatch');
  }

  if (neighbors && neighbors.length !== expectedSites * MAX_NEIGHBORS) {
    issues.push('neighbors length mismatch');
  }

  if (siteType && siteType.length !== expectedSites) {
    issues.push('siteType length mismatch');
  }

  if (siteFlags && siteFlags.length !== expectedSites) {
    issues.push('siteFlags length mismatch');
  }

  if (occupancy && occupancy.length !== expectedSites) {
    issues.push('occupancy length mismatch');
  }

  if (ionIndex && ionIndex.length !== expectedSites) {
    issues.push('ionIndex length mismatch');
  }

  if (ionPositions && ionPositions.length !== expectedSites) {
    issues.push('ionPositions length mismatch');
  }

  if (energyBarrier && energyBarrier.length !== expectedSites) {
    issues.push('energyBarrier length mismatch');
  }

  if (mobilityField && mobilityField.length !== expectedSites) {
    issues.push('mobilityField length mismatch');
  }

  if (heatmap && heatmap.length !== expectedSites) {
    issues.push('heatmap length mismatch');
  }

  let dopants = 0;
  let ions = 0;
  let vacancies = 0;
  const ionSeen = new Uint8Array(Math.max(1, expectedSites));

  for (let i = 0; i < expectedSites; i++) {
    const isDopant = siteType?.[i] === SITE_TYPE.DOPANT;

    if (isDopant) {
      dopants++;

      if (occupancy?.[i] !== 0) {
        issues.push(`Dopant site ${i} must have occupancy 0`);
      }

      if (ionIndex?.[i] !== -1) {
        issues.push(`Dopant site ${i} must have ionIndex -1`);
      }

      continue;
    }

    if (occupancy?.[i] === 1) {
      ions++;

      const idx = ionIndex?.[i];
      if (!Number.isInteger(idx) || idx < 0 || idx >= expectedSites) {
        issues.push(`Occupied site ${i} must have a valid ionIndex`);
      } else {
        if (ionSeen[idx]) {
          issues.push(`Duplicate ionIndex detected: ${idx}`);
        }
        ionSeen[idx] = 1;

        if (ionPositions?.[idx] !== i) {
          issues.push(`ionPositions[${idx}] does not point back to site ${i}`);
        }
      }
    } else if (occupancy?.[i] === 0) {
      vacancies++;

      if (ionIndex?.[i] !== -1) {
        issues.push(`Vacancy site ${i} must have ionIndex -1`);
      }
    } else {
      issues.push(`Site ${i} has invalid occupancy value ${occupancy?.[i]}`);
    }
  }

  const ok =
    issues.length === 0 &&
    dopants === meta?.numDopants &&
    ions === meta?.numIons &&
    vacancies === meta?.numVacancies &&
    dopants + ions + vacancies === expectedSites;

  return {
    ok,
    counts: { dopants, ions, vacancies },
    issues,
    meta: cloneSerializable(meta),
  };
}

/* =========================
 * SMALL UTILITY API
 * ======================= */

export function getLatticeSize(state) {
  return {
    width: state?.meta?.width ?? 0,
    height: state?.meta?.height ?? 0,
    numSites: state?.meta?.numSites ?? 0,
  };
}

export function getSiteXY(state, siteIndex) {
  if (!state?.meta || siteIndex < 0 || siteIndex >= state.meta.numSites) {
    return { x: -1, y: -1 };
  }

  const x = siteIndex % state.meta.width;
  const y = Math.floor(siteIndex / state.meta.width);
  return { x, y };
}

export function getSitePosition(state, siteIndex) {
  if (
    !state?.positions ||
    !state?.meta ||
    siteIndex < 0 ||
    siteIndex >= state.meta.numSites
  ) {
    return { x: 0, y: 0 };
  }

  const x = siteIndex % state.meta.width;
  const y = Math.floor(siteIndex / state.meta.width);

  return {
    x: (x + 0.5) * (state.spacing || DEFAULT_GRID_SPACING),
    y: (y + 0.5) * (state.spacing || DEFAULT_GRID_SPACING),
  };
}

export function getNeighborsOfSite(state, siteIndex) {
  if (!state?.neighbors || !state?.meta) return [];
  if (siteIndex < 0 || siteIndex >= state.meta.numSites) return [];

  const offset = siteIndex * MAX_NEIGHBORS;
  return [
    state.neighbors[offset + 0],
    state.neighbors[offset + 1],
    state.neighbors[offset + 2],
    state.neighbors[offset + 3],
  ];
}
