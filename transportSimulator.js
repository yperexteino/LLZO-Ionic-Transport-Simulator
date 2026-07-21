/* eslint-disable no-undef, no-restricted-globals, no-unused-vars */
/* ============================================================
 * LLZO TRANSPORT LAB — transportSimulator.js (FINAL v2.2)
 * ============================================================
 * Worker physics engine with:
 * - True KMC / residence-time stepping
 * - Local rate updates after each hop
 * - Fenwick tree rate selection (no O(N) rebuild per step)
 * - Unwrapped ion coordinates for correct long-time MSD
 * - Burn-in + production phase support
 * - SharedArrayBuffer fast path when available
 * - Clone fallback when SAB is unavailable
 * - Adaptive batching for responsiveness
 * - Diagnostics: MSD, diffusion proxy, conductivity proxy,
 *   connectivity proxy, mobility statistics
 * - Safe parameter updates and full reset support
 * - Snapshot save/load/export support
 * ============================================================ */

import {
  createLatticeState,
  createSnapshot,
  restoreLatticeState as restoreSnapshot,
  rebuildDerivedFields,
  updatePhase,
  updateHeatmap,
  validateLatticeState,
  getRuntimeRng,
  PHASE,
  SITE_TYPE,
  SITE_FLAGS,
} from './latticeState.js';

const KB = 8.617333262145e-5; // eV/K
const ATTEMPT_FREQ = 1e13; // 1/s
const BASE_BARRIER = 0.30; // eV
const EPSILON = 1e-12;

const DEFAULT_STEPS_PER_TICK = 400;
const DEFAULT_FRAME_INTERVAL_MS = 16;
const DEFAULT_STATUS_INTERVAL_MS = 250;
const DEFAULT_DIAGNOSTIC_EVERY_FRAMES = 8;
const DEFAULT_FRAME_BUDGET_MS = 8;
const DEFAULT_SPEED_MULTIPLIER = 1;

const MIN_STEPS_PER_TICK = 8;
const MAX_STEPS_PER_TICK = 50000;

const MAX_LOCAL_AFFECTED_SITES = 64;
const MAX_LOCAL_AFFECTED_IONS = 64;

let state = null;
let running = false;
let initialized = false;

let outputMode = 'clone'; // 'shared' | 'clone'
let sharedFrame = null;
let activeBootId = 0;

let visited = null;
let queue = null;
let crowdingCache = null;

let latestDiagnostics = null;
let frameId = 0;
let diagFrameCounter = 0;
let lastFrameWallTime = 0;
let lastStatusWallTime = 0;

let stepsPerTick = DEFAULT_STEPS_PER_TICK;
let speedMultiplier = DEFAULT_SPEED_MULTIPLIER;
let frameIntervalMs = DEFAULT_FRAME_INTERVAL_MS;
let statusIntervalMs = DEFAULT_STATUS_INTERVAL_MS;
let diagnosticEveryFrames = DEFAULT_DIAGNOSTIC_EVERY_FRAMES;
let frameBudgetMs = DEFAULT_FRAME_BUDGET_MS;
let emitDuringBurnIn = false;
let debugMode = false;

/* Runtime transport tracking */
let ionCoordsX = null;
let ionCoordsY = null;
let ionOriginX = null;
let ionOriginY = null;

let ionLocalRates = null;
let ionMoveCounts = null;
let ionFenwickTree = null;
let currentTotalRate = 0;
let currentActiveIonCount = 0;
let currentTotalAvailableMoves = 0;

let siteMarks = null;
let siteMarkToken = 1;
let affectedSites = null;
let affectedSiteCount = 0;

let ionMarks = null;
let ionMarkToken = 1;
let affectedIons = null;
let affectedIonCount = 0;

/* Hot-path scratch space: no allocations inside step loop */
const SCRATCH_NEIGHBOR_SITES = new Int32Array(4);
const SCRATCH_NEIGHBOR_RATES = new Float64Array(4);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

function sanitizeMeta(meta) {
  if (!meta) return null;
  return {
    model: meta.model,
    version: meta.version,
    snapshotVersion: meta.snapshotVersion,
    runId: meta.runId,
    width: meta.width,
    height: meta.height,
    numSites: meta.numSites,
    numIons: meta.numIons,
    numDopants: meta.numDopants,
    numVacancies: meta.numVacancies,
    vacancyRatio: meta.vacancyRatio,
    temperature: meta.temperature,
    doping: meta.doping,
    simulationTime: meta.simulationTime,
    stepCount: meta.stepCount,
    phase: meta.phase,
    burnInSteps: meta.burnInSteps,
    seed: meta.seed,
    rngState: meta.rngState,
  };
}

function clampInt(value, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function clampNumber(value, min, max, fallback = min) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function safeExp(x) {
  if (!Number.isFinite(x)) return 0;
  if (x < -700) return Math.exp(-700);
  if (x > 700) return Math.exp(700);
  return Math.exp(x);
}

function wrapDelta(delta, size) {
  const half = size / 2;
  if (delta > half) return delta - size;
  if (delta < -half) return delta + size;
  return delta;
}

function shuffleInPlace(values, rng) {
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = values[i];
    values[i] = values[j];
    values[j] = tmp;
  }
}

function getRng() {
  const rng = state ? getRuntimeRng(state) : null;
  if (!rng) {
    throw new Error('Runtime RNG missing from lattice state');
  }
  return rng;
}

function highestPowerOfTwoLE(n) {
  if (n <= 1) return 1;
  return 1 << (31 - Math.clz32(n));
}

function fenwickResize(size) {
  ionFenwickTree = new Float64Array(Math.max(2, size + 1));
}

function fenwickAdd(index0, delta) {
  if (!ionFenwickTree) return;
  for (let i = index0 + 1; i < ionFenwickTree.length; i += i & -i) {
    ionFenwickTree[i] += delta;
  }
}

function fenwickSelect(target) {
  const n = ionLocalRates ? ionLocalRates.length : 0;
  if (n <= 0) return -1;

  let idx = 0;
  let bitMask = highestPowerOfTwoLE(n);
  let sum = 0;

  while (bitMask !== 0) {
    const next = idx + bitMask;
    if (next < ionFenwickTree.length && sum + ionFenwickTree[next] <= target) {
      sum += ionFenwickTree[next];
      idx = next;
    }
    bitMask >>= 1;
  }

  return Math.min(idx, n - 1);
}

function ensureRuntimeBuffers() {
  const numSites = state.meta.numSites;
  const numIons = Math.max(1, state.meta.numIons);

  if (!visited || visited.length !== numSites) {
    visited = new Uint8Array(numSites);
  }

  if (!queue || queue.length !== numSites) {
    queue = new Int32Array(numSites);
  }

  if (!crowdingCache || crowdingCache.length !== numSites) {
    crowdingCache = new Uint8Array(numSites);
  }

  if (!ionCoordsX || ionCoordsX.length !== numIons) {
    ionCoordsX = new Int32Array(numIons);
    ionCoordsY = new Int32Array(numIons);
    ionOriginX = new Int32Array(numIons);
    ionOriginY = new Int32Array(numIons);
  }

  if (!ionLocalRates || ionLocalRates.length !== numIons) {
    ionLocalRates = new Float64Array(numIons);
    ionMoveCounts = new Uint8Array(numIons);
    fenwickResize(numIons);
  }

  if (!siteMarks || siteMarks.length !== numSites) {
    siteMarks = new Uint32Array(numSites);
    siteMarkToken = 1;
  }

  if (!affectedSites || affectedSites.length !== MAX_LOCAL_AFFECTED_SITES) {
    affectedSites = new Int32Array(MAX_LOCAL_AFFECTED_SITES);
  }

  if (!ionMarks || ionMarks.length !== numIons) {
    ionMarks = new Uint32Array(numIons);
    ionMarkToken = 1;
  }

  if (!affectedIons || affectedIons.length !== MAX_LOCAL_AFFECTED_IONS) {
    affectedIons = new Int32Array(MAX_LOCAL_AFFECTED_IONS);
  }
}

function initTransportCoordinates(runtimePayload = null) {
  const numIons = state.meta.numIons;
  const width = state.meta.width;

  if (numIons <= 0) {
    ionCoordsX = new Int32Array(1);
    ionCoordsY = new Int32Array(1);
    ionOriginX = new Int32Array(1);
    ionOriginY = new Int32Array(1);
    return;
  }

  ionCoordsX = new Int32Array(numIons);
  ionCoordsY = new Int32Array(numIons);
  ionOriginX = new Int32Array(numIons);
  ionOriginY = new Int32Array(numIons);

  const hasPayload =
    runtimePayload &&
    runtimePayload.ionCoordsX &&
    runtimePayload.ionCoordsY &&
    runtimePayload.ionOriginX &&
    runtimePayload.ionOriginY &&
    runtimePayload.ionCoordsX.length === numIons &&
    runtimePayload.ionCoordsY.length === numIons &&
    runtimePayload.ionOriginX.length === numIons &&
    runtimePayload.ionOriginY.length === numIons;

  if (hasPayload) {
    ionCoordsX.set(runtimePayload.ionCoordsX);
    ionCoordsY.set(runtimePayload.ionCoordsY);
    ionOriginX.set(runtimePayload.ionOriginX);
    ionOriginY.set(runtimePayload.ionOriginY);
    return;
  }

  for (let i = 0; i < numIons; i++) {
    const site = state.ionPositions[i];
    const x = site % width;
    const y = Math.floor(site / width);
    ionCoordsX[i] = x;
    ionCoordsY[i] = y;
    ionOriginX[i] = x;
    ionOriginY[i] = y;
  }
}

function createTransportRuntimeSnapshot() {
  return {
    version: 1,
    ionCoordsX: ionCoordsX ? ionCoordsX.slice() : null,
    ionCoordsY: ionCoordsY ? ionCoordsY.slice() : null,
    ionOriginX: ionOriginX ? ionOriginX.slice() : null,
    ionOriginY: ionOriginY ? ionOriginY.slice() : null,
    currentTotalRate,
    currentActiveIonCount,
    currentTotalAvailableMoves,
  };
}

function applyTransportRuntimeSnapshot(runtimePayload = null) {
  initTransportCoordinates(runtimePayload);
}

function wrapSiteDelta(fromSite, toSite) {
  const width = state.meta.width;
  const height = state.meta.height;

  const fx = fromSite % width;
  const fy = Math.floor(fromSite / width);
  const tx = toSite % width;
  const ty = Math.floor(toSite / width);

  let dx = tx - fx;
  let dy = ty - fy;

  if (dx > width / 2) dx -= width;
  if (dx < -width / 2) dx += width;
  if (dy > height / 2) dy -= height;
  if (dy < -height / 2) dy += height;

  return { dx, dy };
}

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
      const i = y * width + x;
      const b = i * 4;

      neighbors[b + 0] = y * width + ((x - 1 + width) % width);
      neighbors[b + 1] = y * width + ((x + 1) % width);
      neighbors[b + 2] = ((y - 1 + height) % height) * width + x;
      neighbors[b + 3] = ((y + 1) % height) * width + x;
    }
  }
}

function updateCrowdingAtSite(siteIndex) {
  if (siteIndex < 0 || siteIndex >= state.meta.numSites) return;
  if (state.siteType[siteIndex] === SITE_TYPE.DOPANT) {
    crowdingCache[siteIndex] = 0;
    return;
  }

  let occupied = 0;
  const base = siteIndex * 4;
  for (let n = 0; n < 4; n++) {
    const nb = state.neighbors[base + n];
    if (state.siteType[nb] !== SITE_TYPE.DOPANT && state.occupancy[nb] === 1) {
      occupied++;
    }
  }
  crowdingCache[siteIndex] = occupied;
}

function computeIonLocalInfoAtSite(siteIndex) {
  if (
    siteIndex < 0 ||
    siteIndex >= state.meta.numSites ||
    state.siteType[siteIndex] === SITE_TYPE.DOPANT ||
    state.occupancy[siteIndex] !== 1
  ) {
    return { rate: 0, moves: 0 };
  }

  let localRate = 0;
  let moves = 0;
  const base = siteIndex * 4;

  for (let n = 0; n < 4; n++) {
    const target = state.neighbors[base + n];
    if (
      target >= 0 &&
      target < state.meta.numSites &&
      state.siteType[target] !== SITE_TYPE.DOPANT &&
      state.occupancy[target] === 0
    ) {
      moves++;
      localRate += computeHopRate(siteIndex, target);
    }
  }

  return { rate: localRate, moves };
}

function rebuildRateSystem() {
  const ionCount = Math.max(0, state.meta.numIons);
  ionLocalRates = new Float64Array(Math.max(1, ionCount));
  ionMoveCounts = new Uint8Array(Math.max(1, ionCount));
  fenwickResize(Math.max(1, ionCount));

  currentTotalRate = 0;
  currentActiveIonCount = 0;
  currentTotalAvailableMoves = 0;

  for (let i = 0; i < state.meta.numSites; i++) {
    updateCrowdingAtSite(i);
  }

  for (let i = 0; i < ionCount; i++) {
    const site = state.ionPositions[i];
    const info = computeIonLocalInfoAtSite(site);

    ionLocalRates[i] = info.rate;
    ionMoveCounts[i] = info.moves;

    fenwickAdd(i, info.rate);
    currentTotalRate += info.rate;
    currentTotalAvailableMoves += info.moves;

    if (info.rate > EPSILON) {
      currentActiveIonCount++;
    }
  }
}

function collectSitesRadiusTwo(centerSite) {
  if (centerSite < 0 || centerSite >= state.meta.numSites) return;

  const markToken = siteMarkToken;
  const pushSite = (site) => {
    if (site < 0 || site >= state.meta.numSites) return;
    if (siteMarks[site] === markToken) return;
    siteMarks[site] = markToken;
    if (affectedSiteCount < affectedSites.length) {
      affectedSites[affectedSiteCount++] = site;
    }
  };

  pushSite(centerSite);

  const base1 = centerSite * 4;
  for (let i = 0; i < 4; i++) {
    const n1 = state.neighbors[base1 + i];
    pushSite(n1);

    const base2 = n1 * 4;
    for (let j = 0; j < 4; j++) {
      pushSite(state.neighbors[base2 + j]);
    }
  }
}

function collectAffectedSitesAfterHop(fromSite, toSite) {
  if (siteMarkToken === 0xffffffff) {
    siteMarks.fill(0);
    siteMarkToken = 1;
  } else {
    siteMarkToken++;
  }

  affectedSiteCount = 0;

  collectSitesRadiusTwo(fromSite);
  collectSitesRadiusTwo(toSite);
}

function collectAffectedIonsFromAffectedSites() {
  if (ionMarkToken === 0xffffffff) {
    ionMarks.fill(0);
    ionMarkToken = 1;
  } else {
    ionMarkToken++;
  }

  affectedIonCount = 0;

  for (let i = 0; i < affectedSiteCount; i++) {
    const site = affectedSites[i];
    if (site < 0 || site >= state.meta.numSites) continue;
    if (state.siteType[site] === SITE_TYPE.DOPANT) continue;
    if (state.occupancy[site] !== 1) continue;

    const ionIdx = state.ionIndex[site];
    if (ionIdx < 0 || ionIdx >= state.meta.numIons) continue;
    if (ionMarks[ionIdx] === ionMarkToken) continue;

    ionMarks[ionIdx] = ionMarkToken;
    if (affectedIonCount < affectedIons.length) {
      affectedIons[affectedIonCount++] = ionIdx;
    }
  }
}

function updateLocalRatesAfterHop(fromSite, toSite) {
  collectAffectedSitesAfterHop(fromSite, toSite);

  for (let i = 0; i < affectedSiteCount; i++) {
    updateCrowdingAtSite(affectedSites[i]);
  }

  collectAffectedIonsFromAffectedSites();

  for (let i = 0; i < affectedIonCount; i++) {
    const ionIdx = affectedIons[i];
    const site = state.ionPositions[ionIdx];
    const oldRate = ionLocalRates[ionIdx] || 0;
    const oldMoves = ionMoveCounts[ionIdx] || 0;

    const info = computeIonLocalInfoAtSite(site);
    const newRate = info.rate;
    const newMoves = info.moves;

    ionLocalRates[ionIdx] = newRate;
    ionMoveCounts[ionIdx] = newMoves;

    const delta = newRate - oldRate;
    if (delta !== 0) {
      fenwickAdd(ionIdx, delta);
      currentTotalRate += delta;
      if (currentTotalRate < 0) currentTotalRate = 0;
    }

    currentTotalAvailableMoves += newMoves - oldMoves;

    if (oldRate <= EPSILON && newRate > EPSILON) {
      currentActiveIonCount++;
    } else if (oldRate > EPSILON && newRate <= EPSILON) {
      currentActiveIonCount = Math.max(0, currentActiveIonCount - 1);
    }
  }
}

function computeHopRate(siteIndex, targetIndex) {
  const tempK = Math.max(1, Number(state.meta.temperature) || 1);
  const physics = state.physics || {};
  const lattice = physics.lattice || {};
  const defect = physics.defect || {};

  const mobilityScalar = clampNumber(
    lattice.mobilityScale ?? physics.transport?.mobilityFactor ?? 1,
    1e-6,
    2,
    1
  );

  const associationPenalty = clampNumber(
    lattice.associationBarrierPenalty ?? defect.associationPenalty ?? 0,
    0,
    2,
    0
  );

  const clusteringPenalty = clampNumber(
    lattice.clusteringBarrierPenalty ?? defect.clusteringPenalty ?? 0,
    0,
    2,
    0
  );

  const hopAttemptFrequency = clampNumber(
    lattice.hopAttemptFrequency ?? ATTEMPT_FREQ,
    1e10,
    1e15,
    ATTEMPT_FREQ
  );

  const sourceCrowding = crowdingCache ? crowdingCache[siteIndex] : 0;
  const targetCrowding = crowdingCache ? crowdingCache[targetIndex] : 0;
  const sourceBarrier = state.energyBarrier[siteIndex] || 0;
  const targetBarrier = state.energyBarrier[targetIndex] || 0;
  const sourceMobility = clampNumber(state.mobilityField[siteIndex] || 1, 1e-6, 2, 1);

  let barrier = clampNumber(lattice.baseBarrier ?? BASE_BARRIER, 0.01, 6, BASE_BARRIER);
  barrier += 0.45 * sourceBarrier;
  barrier += 0.65 * targetBarrier;
  barrier += 0.020 * sourceCrowding;
  barrier += 0.045 * targetCrowding;

  if (state.siteFlags[targetIndex] & SITE_FLAGS.ASSOCIATION_TRAP) {
    barrier += 0.03 * (1 + associationPenalty);
  }

  if (state.siteFlags[targetIndex] & SITE_FLAGS.CLUSTER) {
    barrier += 0.06 * (1 + clusteringPenalty);
  }

  barrier = clampNumber(barrier, 0.01, 6, 0.30);

  const rate =
    hopAttemptFrequency *
    mobilityScalar *
    sourceMobility *
    safeExp(-barrier / (KB * tempK));

  return Math.max(rate, EPSILON);
}

function chooseWeightedIndex(weights, count, totalWeight) {
  if (count <= 0 || totalWeight <= EPSILON) return -1;
  const rng = getRng();
  const r = rng() * totalWeight;
  let cumulative = 0;

  for (let i = 0; i < count; i++) {
    cumulative += weights[i];
    if (r <= cumulative) return i;
  }

  return count - 1;
}

function chooseIonIndex() {
  if (currentTotalRate <= EPSILON || !ionFenwickTree) return -1;
  const rng = getRng();
  const r = rng() * currentTotalRate;
  return fenwickSelect(r);
}

function chooseTargetForIon(siteIndex) {
  const { neighbors, occupancy, siteType } = state;
  const base = siteIndex * 4;

  let count = 0;
  let total = 0;

  for (let n = 0; n < 4; n++) {
    const target = neighbors[base + n];
    if (
      target >= 0 &&
      target < state.meta.numSites &&
      siteType[target] !== SITE_TYPE.DOPANT &&
      occupancy[target] === 0
    ) {
      SCRATCH_NEIGHBOR_SITES[count] = target;
      SCRATCH_NEIGHBOR_RATES[count] = computeHopRate(siteIndex, target);
      total += SCRATCH_NEIGHBOR_RATES[count];
      count++;
    }
  }

  const idx = chooseWeightedIndex(SCRATCH_NEIGHBOR_RATES, count, total);
  return idx >= 0 ? SCRATCH_NEIGHBOR_SITES[idx] : -1;
}

function executeHop(ionIdx, targetSite) {
  const { ionPositions, occupancy, ionIndex } = state;
  const currentSite = ionPositions[ionIdx];

  if (currentSite < 0 || targetSite < 0) return false;
  if (occupancy[currentSite] !== 1) return false;
  if (occupancy[targetSite] !== 0) return false;
  if (state.siteType[targetSite] === SITE_TYPE.DOPANT) return false;

  occupancy[currentSite] = 0;
  ionIndex[currentSite] = -1;

  occupancy[targetSite] = 1;
  ionIndex[targetSite] = ionIdx;
  ionPositions[ionIdx] = targetSite;

  const { dx, dy } = wrapSiteDelta(currentSite, targetSite);
  ionCoordsX[ionIdx] += dx;
  ionCoordsY[ionIdx] += dy;

  updateHeatmap(state, targetSite, 0.995, 1);
  updateHeatmap(state, currentSite, 0.997, 0.25);

  return true;
}

function stepKMC() {
  const ionIdx = chooseIonIndex();

  if (ionIdx < 0) {
    return -1;
  }

  const selectedSite = state.ionPositions[ionIdx];
  const targetSite = chooseTargetForIon(selectedSite);

  if (targetSite < 0) {
    const info = computeIonLocalInfoAtSite(selectedSite);
    const oldRate = ionLocalRates[ionIdx] || 0;
    const oldMoves = ionMoveCounts[ionIdx] || 0;
    ionLocalRates[ionIdx] = info.rate;
    ionMoveCounts[ionIdx] = info.moves;
    const delta = info.rate - oldRate;
    if (delta !== 0) {
      fenwickAdd(ionIdx, delta);
      currentTotalRate += delta;
      if (currentTotalRate < 0) currentTotalRate = 0;
    }
    currentTotalAvailableMoves += info.moves - oldMoves;
    return 0;
  }

  const moved = executeHop(ionIdx, targetSite);
  if (!moved) {
    return 0;
  }

  updateLocalRatesAfterHop(selectedSite, targetSite);

  const rng = getRng();
  const r = Math.max(rng(), EPSILON);
  const dt = -Math.log(r) / Math.max(currentTotalRate, EPSILON);

  state.meta.simulationTime += dt;
  state.meta.stepCount += 1;

  updatePhase(state);
  return 1;
}

/* =========================
 * DIAGNOSTICS
 * ======================= */

function computeMSD() {
  if (!state || !state.meta || state.meta.numIons <= 0) return 0;
  if (!ionCoordsX || !ionOriginX) return 0;

  const count = state.meta.numIons;
  const spacing = state.spacing || 1;
  let sum = 0;

  for (let i = 0; i < count; i++) {
    const dx = (ionCoordsX[i] - ionOriginX[i]) * spacing;
    const dy = (ionCoordsY[i] - ionOriginY[i]) * spacing;
    sum += dx * dx + dy * dy;
  }

  return sum / Math.max(1, count);
}

function computeConnectivityProxy() {
  const { numSites, siteType, occupancy, neighbors, mobilityField } = state;

  if (!visited || visited.length !== numSites) {
    visited = new Uint8Array(numSites);
  } else {
    visited.fill(0);
  }

  if (!queue || queue.length !== numSites) {
    queue = new Int32Array(numSites);
  }

  const accessibleThreshold = 0.05;
  let accessibleCount = 0;
  let componentCount = 0;
  let largestComponent = 0;

  const isAccessible = (i) =>
    siteType[i] !== SITE_TYPE.DOPANT &&
    occupancy[i] === 0 &&
    mobilityField[i] > accessibleThreshold;

  for (let i = 0; i < numSites; i++) {
    if (isAccessible(i)) accessibleCount++;
  }

  if (accessibleCount === 0) {
    return {
      accessibleCount: 0,
      componentCount: 0,
      largestComponent: 0,
      largestComponentFraction: 0,
    };
  }

  for (let start = 0; start < numSites; start++) {
    if (!isAccessible(start) || visited[start]) continue;

    componentCount++;
    let head = 0;
    let tail = 0;
    let size = 0;

    visited[start] = 1;
    queue[tail++] = start;

    while (head < tail) {
      const node = queue[head++];
      size++;

      const base = node * 4;
      for (let n = 0; n < 4; n++) {
        const nb = neighbors[base + n];
        if (nb < 0 || visited[nb] || !isAccessible(nb)) continue;
        visited[nb] = 1;
        queue[tail++] = nb;
      }
    }

    if (size > largestComponent) largestComponent = size;
  }

  return {
    accessibleCount,
    componentCount,
    largestComponent,
    largestComponentFraction: largestComponent / accessibleCount,
  };
}

function computeDiagnostics() {
  const { meta, occupancy, siteType, energyBarrier, mobilityField } = state;
  const sharedModel = state.physics || {};
  const sharedTransport = sharedModel.transport || {};
  const sharedLattice = sharedModel.lattice || {};
  const msd = computeMSD();
  const connectivity = computeConnectivityProxy();

  let occupiedSites = 0;
  let vacancySites = 0;
  let normalSites = 0;
  let barrierSum = 0;
  let mobilitySum = 0;

  for (let i = 0; i < meta.numSites; i++) {
    if (siteType[i] === SITE_TYPE.DOPANT) continue;

    normalSites++;
    barrierSum += energyBarrier[i] || 0;
    mobilitySum += mobilityField[i] || 0;

    if (occupancy[i] === 1) occupiedSites++;
    else vacancySites++;
  }

  const time = Math.max(state.meta.simulationTime, EPSILON);
  const dimension = 2;
  const diffusionProxy = msd > 0 ? msd / (2 * dimension * time) : 0;
  const carrierFraction = meta.numSites > 0 ? meta.numIons / meta.numSites : 0;
  const dynamicActivityFactor =
    clampNumber(connectivity.largestComponentFraction || 0, 0, 1, 0) *
    clampNumber(sharedLattice.mobilityScale ?? 1, 0.05, 2, 1);

  const conductivityProxy =
    carrierFraction *
    diffusionProxy *
    Math.max(1, meta.temperature / 300) *
    Math.max(0.1, dynamicActivityFactor);

  const averageBarrier = normalSites > 0 ? barrierSum / normalSites : 0;
  const averageMobility = normalSites > 0 ? mobilitySum / normalSites : 0;

  const activeIonFraction = meta.numIons > 0
    ? Math.min(1, connectivity.accessibleCount / Math.max(1, meta.numIons))
    : 0;

  latestDiagnostics = {
    frameId,
    stepCount: meta.stepCount,
    simulationTime: meta.simulationTime,
    msd,
    theoreticalDiffusion: sharedTransport.diffusion ?? 0,
    theoreticalConductivity: sharedTransport.conductivity ?? 0,
    activationEnergy: sharedTransport.activationEnergy ?? averageBarrier,
    diffusionProxy,
    conductivityProxy,
    carrierFraction,
    activeIonFraction,
    averageBarrier,
    averageMobility,
    occupancyFraction: meta.numSites > 0 ? occupiedSites / meta.numSites : 0,
    vacancyFraction: meta.numSites > 0 ? vacancySites / meta.numSites : 0,
    connectivity,
    phase: meta.phase,
    totalRate: currentTotalRate,
    activeIonCount: currentActiveIonCount,
    totalAvailableMoves: currentTotalAvailableMoves,
  };

  if (debugMode) {
    latestDiagnostics.validation = validateLatticeState(state);
  }

  return latestDiagnostics;
}

/* =========================
 * OUTPUT CHANNELS
 * ======================= */

function ensureSharedFrameBuffers() {
  const numSites = state.meta.numSites;

  if (
    typeof SharedArrayBuffer === 'undefined' ||
    globalThis.crossOriginIsolated !== true
  ) {
    outputMode = 'clone';
    sharedFrame = null;
    return;
  }

  const occBytes = numSites * Int8Array.BYTES_PER_ELEMENT;
  const heatBytes = numSites * Float32Array.BYTES_PER_ELEMENT;

  const occupancyBuffer = new SharedArrayBuffer(occBytes);
  const heatmapBuffer = new SharedArrayBuffer(heatBytes);

  sharedFrame = {
    occupancyBuffer,
    heatmapBuffer,
    occupancyView: new Int8Array(occupancyBuffer),
    heatmapView: new Float32Array(heatmapBuffer),
  };

  outputMode = 'shared';
}

function emitReady() {
  const payload = {
    mode: outputMode,
    meta: sanitizeMeta(state.meta),
    physics: state.physics ? { ...state.physics } : null,
    bootId: activeBootId,
  };

  if (outputMode === 'shared' && sharedFrame) {
    payload.occupancyBuffer = sharedFrame.occupancyBuffer;
    payload.heatmapBuffer = sharedFrame.heatmapBuffer;
  }

  self.postMessage({ type: 'READY', payload });

  if (outputMode === 'shared' && sharedFrame) {
    self.postMessage({
      type: 'FRAME_CHANNEL_READY',
      payload: {
        mode: 'shared',
        occupancyBuffer: sharedFrame.occupancyBuffer,
        heatmapBuffer: sharedFrame.heatmapBuffer,
      },
    });
  }
}

function emitFrame(force = false) {
  const now = performance.now();
  if (!force && now - lastFrameWallTime < frameIntervalMs) return;

  if (state.meta.phase === PHASE.BURN_IN && !emitDuringBurnIn) {
    if (now - lastStatusWallTime >= statusIntervalMs) {
      self.postMessage({
        type: 'STATUS',
      payload: {
        meta: sanitizeMeta(state.meta),
        progress: state.meta.burnInSteps > 0
          ? Math.min(1, state.meta.stepCount / state.meta.burnInSteps)
          : 1,
        frameId,
        bootId: activeBootId,
      },
    });
      lastStatusWallTime = now;
    }
    return;
  }

  const diagnostics =
    (diagFrameCounter % diagnosticEveryFrames === 0)
      ? computeDiagnostics()
      : latestDiagnostics;

  if (outputMode === 'shared' && sharedFrame) {
    sharedFrame.occupancyView.set(state.occupancy);
    sharedFrame.heatmapView.set(state.heatmap);

    self.postMessage({
      type: 'FRAME',
      payload: {
        meta: sanitizeMeta(state.meta),
        stats: diagnostics,
        frameId,
        mode: 'shared',
        bootId: activeBootId,
      },
    });
  } else {
    self.postMessage({
      type: 'FRAME',
      payload: {
        occupancy: state.occupancy.slice(),
        heatmap: state.heatmap.slice(),
        meta: sanitizeMeta(state.meta),
        stats: diagnostics,
        frameId,
        mode: 'clone',
        bootId: activeBootId,
      },
    });
  }

  frameId += 1;
  diagFrameCounter += 1;
  lastFrameWallTime = now;
}

function emitStatus(force = false) {
  const now = performance.now();
  if (!force && now - lastStatusWallTime < statusIntervalMs) return;

  self.postMessage({
    type: 'STATUS',
    payload: {
      meta: sanitizeMeta(state.meta),
      progress: state.meta.burnInSteps > 0
        ? Math.min(1, state.meta.stepCount / state.meta.burnInSteps)
        : 1,
      diagnostics: latestDiagnostics,
      frameId,
      bootId: activeBootId,
    },
  });

  lastStatusWallTime = now;
}

/* =========================
 * LOOP CONTROL
 * ======================= */

function adaptiveStepTarget(elapsedMs) {
  if (elapsedMs < frameBudgetMs * 0.5) {
    stepsPerTick = Math.min(
      MAX_STEPS_PER_TICK,
      Math.floor(stepsPerTick * 1.12) + 1
    );
  } else if (elapsedMs > frameBudgetMs) {
    stepsPerTick = Math.max(
      MIN_STEPS_PER_TICK,
      Math.floor(stepsPerTick * 0.8)
    );
  }
}

function pumpLoop() {
  if (!running) return;

  const start = performance.now();
  let performed = 0;
  let stalled = false;

  const targetSteps = Math.max(
    MIN_STEPS_PER_TICK,
    Math.floor(stepsPerTick * Math.max(0.1, speedMultiplier))
  );

  while (
    running &&
    performed < targetSteps &&
    (performance.now() - start) < frameBudgetMs
  ) {
    const result = stepKMC();
    performed++;

    if (result < 0) {
      stalled = true;
      break;
    }
  }

  const elapsed = performance.now() - start;
  adaptiveStepTarget(elapsed);

  if (stalled) {
    computeDiagnostics();
    emitStatus(true);
    self.postMessage({
      type: 'STALLED',
      payload: {
        meta: sanitizeMeta(state.meta),
        diagnostics: latestDiagnostics,
      },
    });
    running = false;
    return;
  }

  emitFrame(false);

  if (state.meta.phase === PHASE.PRODUCTION || emitDuringBurnIn) {
    // frame messages already carry diagnostics on schedule
  } else {
    emitStatus(false);
  }

  setTimeout(pumpLoop, 0);
}

/* =========================
 * RUNTIME BOOTSTRAP
 * ======================= */

function attachRuntimeToState(nextState, runtimePayload = null) {
  state = nextState;

  if (state.meta.burnInSteps <= 0) {
    state.meta.phase = PHASE.PRODUCTION;
  }

  ensureRuntimeBuffers();
  initTransportCoordinates(runtimePayload);
  rebuildRateSystem();

  latestDiagnostics = null;
  frameId = 0;
  diagFrameCounter = 0;
  lastFrameWallTime = 0;
  lastStatusWallTime = 0;

  ensureSharedFrameBuffers();
  computeDiagnostics();

  initialized = true;
}

function reinitializeRuntime(config = {}) {
  const nextState = createLatticeState(config);
  nextState.calibration = cloneSerializable(config.calibration) || null;

  attachRuntimeToState(nextState, null);
  emitReady();
  emitStatus(true);
}

function restoreFromSnapshotPayload(snapshotPayload, runtimePayload = null) {
  const restored = restoreSnapshot(snapshotPayload, {
    rebuildDerived: true,
    verifyChecksum: true,
  });

  restored.calibration = cloneSerializable(
    snapshotPayload.calibration ?? runtimePayload?.calibration ?? state?.calibration ?? null
  );

  attachRuntimeToState(restored, runtimePayload);
  emitReady();
  emitStatus(true);
}

/* =========================
 * MESSAGE HANDLERS
 * ======================= */

function handleInit(payload, requestId = null) {
  try {
    activeBootId = Number.isFinite(payload?.bootId) ? payload.bootId : activeBootId + 1;
    reinitializeRuntime(payload || {});
    self.postMessage({
      type: 'INIT_OK',
      requestId,
      payload: {
        mode: outputMode,
        meta: sanitizeMeta(state.meta),
        diagnostics: latestDiagnostics,
        physics: state.physics ? cloneSerializable(state.physics) : null,
        bootId: activeBootId,
      },
    });
    self.postMessage({
      type: 'READY_ACK',
      requestId,
      payload: {
        mode: outputMode,
        meta: sanitizeMeta(state.meta),
        bootId: activeBootId,
      },
    });
  } catch (error) {
    self.postMessage({
      type: 'INIT_ERROR',
      requestId,
      payload: {
        message: error?.message || 'Transport worker initialization failed',
        stack: error?.stack || null,
        bootId: activeBootId,
      },
    });
  }
}

function handleUpdateParams(payload = {}, requestId = null) {
  if (!state) return;
  let shouldRebuildModel = false;
  let shouldReinitialize = false;

  if (Number.isFinite(payload.temperature)) {
    state.meta.temperature = payload.temperature;
    shouldRebuildModel = true;
  }

  if (Number.isFinite(payload.doping)) {
    state.meta.doping = clampNumber(payload.doping, 0, 0.10, state.meta.doping);
    shouldRebuildModel = true;
    shouldReinitialize = true;
  }

  if (Number.isFinite(payload.burnInSteps)) {
    state.meta.burnInSteps = clampInt(payload.burnInSteps, 0, 100000000);
  }

  if (Number.isFinite(payload.speedMultiplier)) {
    speedMultiplier = clampNumber(payload.speedMultiplier, 0.1, 1000, speedMultiplier);
  }

  if (Number.isFinite(payload.stepsPerTick)) {
    stepsPerTick = clampInt(payload.stepsPerTick, MIN_STEPS_PER_TICK, MAX_STEPS_PER_TICK);
  }

  if (Number.isFinite(payload.frameIntervalMs)) {
    frameIntervalMs = clampNumber(payload.frameIntervalMs, 1, 1000, frameIntervalMs);
  }

  if (Number.isFinite(payload.statusIntervalMs)) {
    statusIntervalMs = clampNumber(payload.statusIntervalMs, 25, 2000, statusIntervalMs);
  }

  if (Number.isFinite(payload.diagnosticEveryFrames)) {
    diagnosticEveryFrames = clampInt(payload.diagnosticEveryFrames, 1, 1000);
  }

  if (Number.isFinite(payload.frameBudgetMs)) {
    frameBudgetMs = clampNumber(payload.frameBudgetMs, 1, 33, frameBudgetMs);
  }

  if (typeof payload.emitDuringBurnIn === 'boolean') {
    emitDuringBurnIn = payload.emitDuringBurnIn;
  }

  if (typeof payload.debugMode === 'boolean') {
    debugMode = payload.debugMode;
  }

  if (payload.calibration && isPlainObject(payload.calibration)) {
    state.calibration = cloneSerializable(payload.calibration);
    shouldRebuildModel = true;
  }

  if (payload.resetDerivedFields === true) {
    shouldRebuildModel = true;
  }

  if (shouldReinitialize) {
    reinitializeRuntime({
      width: state.meta.width,
      height: state.meta.height,
      temperature: state.meta.temperature,
      doping: state.meta.doping,
      seed: state.meta.seed,
      spacing: state.spacing,
      burnInSteps: state.meta.burnInSteps,
      calibration: state.calibration,
      speedMultiplier,
      stepsPerTick,
      frameIntervalMs,
      statusIntervalMs,
      diagnosticEveryFrames,
      frameBudgetMs,
      emitDuringBurnIn,
      debugMode,
    });
  } else if (shouldRebuildModel) {
    rebuildDerivedFields(state, state.calibration);
    rebuildRateSystem();
    computeDiagnostics();
    emitStatus(true);
  }

  self.postMessage({
    type: 'PARAMS_OK',
    requestId,
    payload: {
      meta: sanitizeMeta(state.meta),
      diagnostics: latestDiagnostics,
      physics: state.physics ? cloneSerializable(state.physics) : null,
      bootId: activeBootId,
    },
  });
}

function handleReset(payload = {}, requestId = null) {
  const merged = {
    ...(state ? sanitizeMeta(state.meta) : {}),
    ...payload,
  };

  if (payload?.calibration && isPlainObject(payload.calibration)) {
    merged.calibration = payload.calibration;
  } else if (state?.calibration) {
    merged.calibration = state.calibration;
  }

  reinitializeRuntime(merged);
  self.postMessage({
    type: 'RESET_OK',
    requestId,
    payload: {
      meta: sanitizeMeta(state.meta),
      diagnostics: latestDiagnostics,
      mode: outputMode,
      bootId: activeBootId,
    },
  });
}

function handleStart() {
  if (!initialized || !state) return;
  if (running) return;
  running = true;
  pumpLoop();
}

function handlePause() {
  running = false;
  computeDiagnostics();
  emitStatus(true);
}

function handleStep(payload = {}) {
  if (!state) return;

  const count = clampInt(payload.steps ?? 1, 1, 1000000);
  const prevRunning = running;
  running = false;

  let stalled = false;
  for (let i = 0; i < count; i++) {
    const result = stepKMC();
    if (result < 0) {
      stalled = true;
      break;
    }
  }

  computeDiagnostics();
  emitFrame(true);

  if (stalled) {
    self.postMessage({
      type: 'STALLED',
      payload: {
        meta: sanitizeMeta(state.meta),
        diagnostics: latestDiagnostics,
      },
    });
  }

  if (prevRunning) {
    running = true;
    pumpLoop();
  }
}

function handleSaveSnapshot(payload = {}, requestId = null) {
  if (!state) return;
  const shouldResume = running;
  running = false;

  const snapshotOptions = isPlainObject(payload.options)
    ? payload.options
    : {
        mode: 'light',
        includeStatic: false,
        includeDerived: false,
        includePhysics: true,
        includeHash: true,
      };

  const snapshot = createSnapshot(state, snapshotOptions);
  snapshot.calibration = cloneSerializable(state.calibration || null);
  snapshot.transportRuntime = createTransportRuntimeSnapshot();

  if (payload && typeof payload.label === 'string' && payload.label.trim()) {
    snapshot.label = payload.label.trim();
  }

  self.postMessage({
    type: 'SNAPSHOT',
    requestId,
    payload: snapshot,
  });

  if (shouldResume) {
    running = true;
    pumpLoop();
  }
}

function handleLoadSnapshot(payload = {}, requestId = null) {
  const snapshotPayload = payload?.snapshot ?? payload;
  const runtimePayload = snapshotPayload?.transportRuntime ?? snapshotPayload?.transport ?? null;

  if (!snapshotPayload || typeof snapshotPayload !== 'object') {
    self.postMessage({
      type: 'ERROR',
      requestId,
      payload: {
        message: 'LOAD_SNAPSHOT requires a valid snapshot payload',
        bootId: activeBootId,
      },
    });
    return;
  }

  try {
    restoreFromSnapshotPayload(snapshotPayload, runtimePayload);
    self.postMessage({
      type: 'STATE',
      requestId,
      payload: {
        snapshot: createSnapshot(state),
        transportRuntime: createTransportRuntimeSnapshot(),
        meta: sanitizeMeta(state.meta),
        diagnostics: latestDiagnostics,
        validation: debugMode ? validateLatticeState(state) : null,
        mode: outputMode,
        bootId: activeBootId,
      },
    });
  } catch (err) {
    self.postMessage({
      type: 'ERROR',
      requestId,
      payload: {
        message: err?.message || 'Failed to load snapshot',
        bootId: activeBootId,
      },
    });
  }
}

function handleGetState(requestId = null) {
  if (!state) return;
  const validation = debugMode ? validateLatticeState(state) : null;
  const diagnostics = computeDiagnostics();

  self.postMessage({
    type: 'STATE',
    requestId,
    payload: {
      snapshot: createSnapshot(state),
      transportRuntime: createTransportRuntimeSnapshot(),
      meta: sanitizeMeta(state.meta),
      diagnostics,
      validation,
      mode: outputMode,
      bootId: activeBootId,
    },
  });
}

function handleDebug(payload = {}) {
  debugMode = Boolean(payload.enabled);
  computeDiagnostics();
  emitStatus(true);
}

function handleSetSpeed(payload = {}) {
  if (Number.isFinite(payload.speedMultiplier)) {
    speedMultiplier = clampNumber(payload.speedMultiplier, 0.1, 1000, speedMultiplier);
  }

  if (Number.isFinite(payload.stepsPerTick)) {
    stepsPerTick = clampInt(payload.stepsPerTick, MIN_STEPS_PER_TICK, MAX_STEPS_PER_TICK);
  }

  if (Number.isFinite(payload.frameIntervalMs)) {
    frameIntervalMs = clampNumber(payload.frameIntervalMs, 1, 1000, frameIntervalMs);
  }

  computeDiagnostics();
  emitStatus(true);
}

self.onmessage = function (event) {
  const data = event.data || {};
  const type = data.type;
  const payload = data.payload || {};
  const requestId = data.requestId ?? null;

  switch (type) {
    case 'INIT':
      handleInit(payload, requestId);
      break;
    case 'START':
      handleStart();
      break;
    case 'PAUSE':
      handlePause();
      break;
    case 'STEP':
      handleStep(payload);
      break;
    case 'RESET':
      handleReset(payload, requestId);
      break;
    case 'SAVE_SNAPSHOT':
      handleSaveSnapshot(payload, requestId);
      break;
    case 'LOAD_SNAPSHOT':
      handleLoadSnapshot(payload, requestId);
      break;
    case 'UPDATE_PARAMS':
      handleUpdateParams(payload, requestId);
      break;
    case 'SET_SPEED':
      handleSetSpeed(payload);
      break;
    case 'DEBUG':
      handleDebug(payload);
      break;
    case 'GET_STATE':
      handleGetState(requestId);
      break;
    case 'PING':
      self.postMessage({ type: 'PONG', payload: { ok: true, time: performance.now() } });
      break;
    case 'STOP':
      running = false;
      initialized = false;
      state = null;
      sharedFrame = null;
      visited = null;
      queue = null;
      crowdingCache = null;
      ionCoordsX = null;
      ionCoordsY = null;
      ionOriginX = null;
      ionOriginY = null;
      ionLocalRates = null;
      ionMoveCounts = null;
      ionFenwickTree = null;
      siteMarks = null;
      affectedSites = null;
      ionMarks = null;
      affectedIons = null;
      latestDiagnostics = null;
      self.postMessage({ type: 'STOPPED', payload: { ok: true } });
      break;
    default:
      self.postMessage({
        type: 'ERROR',
        payload: {
          message: `Unknown worker message type: ${String(type)}`,
        },
      });
  }
};
