import React, {
forwardRef,
useCallback,
useEffect,
useImperativeHandle,
useMemo,
useRef,
useState,
} from 'react';

import {
createLatticeState,
restoreLatticeState,
PHASE,
SITE_FLAGS,
SITE_TYPE,
} from '../../engine/transport/latticeState';

const DEFAULT_WORKER_URL = new URL(
'../../engine/transport/transportSimulator.js',
import.meta.url
);

const DEFAULT_OVERLAYS = Object.freeze({
heatmap: true,
grid: true,
ions: true,
vacancies: false,
dopants: true,
traps: true,
clusters: true,
backbone: true,
labels: true,
flashes: true,
});

const requestFrame =
typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
? window.requestAnimationFrame.bind(window)
: (cb) => setTimeout(() => cb(Date.now()), 16);

const cancelFrame =
typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function'
? window.cancelAnimationFrame.bind(window)
: clearTimeout;

function nowMs() {
return typeof performance !== 'undefined' && typeof performance.now === 'function'
? performance.now()
: Date.now();
}

function isPlainObject(value) {
return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampNumber(value, min, max, fallback = min) {
const n = Number(value);
if (!Number.isFinite(n)) return fallback;
return Math.max(min, Math.min(max, n));
}

function clampInt(value, min, max, fallback = min) {
const n = Math.floor(Number(value));
if (!Number.isFinite(n)) return fallback;
return Math.max(min, Math.min(max, n));
}

function formatNumber(value, digits = 3) {
const n = Number(value);
if (!Number.isFinite(n)) return '—';
return n.toFixed(digits);
}

function phaseLabel(phase) {
return phase === PHASE.PRODUCTION ? 'Production' : 'Burn-in';
}

function cloneCalibration(calibration) {
if (!isPlainObject(calibration)) return null;

const safe = {};
for (const [key, value] of Object.entries(calibration)) {
if (Number.isFinite(value)) {
safe[key] = value;
}
}
return safe;
}

function sanitizeWorkerConfig(config = {}) {
return {
width: clampInt(config.width ?? 64, 1, 100000, 64),
height: clampInt(config.height ?? 64, 1, 100000, 64),
doping: clampNumber(config.doping ?? 0.03, 0, 0.10, 0.03),
temperature: clampNumber(config.temperature ?? 300, 1, 5000, 300),
seed: (Number.isFinite(config.seed) ? config.seed : 12345) >>> 0,
spacing: clampNumber(config.spacing ?? 1, 1e-6, 1e6, 1),
burnInSteps: clampInt(config.burnInSteps ?? 5000, 0, 100000000, 5000),
stepsPerTick: clampInt(config.stepsPerTick ?? 400, 1, 50000, 400),
frameIntervalMs: clampInt(config.frameIntervalMs ?? 16, 1, 1000, 16),
statusIntervalMs: clampInt(config.statusIntervalMs ?? 250, 25, 2000, 250),
diagnosticEveryFrames: clampInt(config.diagnosticEveryFrames ?? 8, 1, 1000, 8),
frameBudgetMs: clampInt(config.frameBudgetMs ?? 8, 1, 33, 8),
speedMultiplier: clampNumber(config.speedMultiplier ?? 1, 0.1, 1000, 1),
emitDuringBurnIn: Boolean(config.emitDuringBurnIn ?? false),
debugMode: Boolean(config.debugMode ?? false),
calibration: cloneCalibration(config.calibration),
};
}

function downloadBlob(blob, filename) {
if (!blob) return;
const url = URL.createObjectURL(blob);
const a = document.createElement('a');
a.href = url;
a.download = filename;
a.rel = 'noopener';
document.body.appendChild(a);
a.click();
a.remove();
URL.revokeObjectURL(url);
}

function downloadText(text, filename) {
const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
downloadBlob(blob, filename);
}

function heatColor(norm) {
const t = Math.max(0, Math.min(1, norm));
const r = Math.round(28 + 220 * t);
const g = Math.round(22 + 135 * Math.max(0, t - 0.15));
const b = Math.round(70 + 80 * (1 - t));
const a = 0.10 + 0.58 * t;
return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function siteFlagLabels(flags) {
const labels = [];
if (flags & SITE_FLAGS.DOPANT) labels.push('Dopant');
if (flags & SITE_FLAGS.ASSOCIATION_TRAP) labels.push('Association trap');
if (flags & SITE_FLAGS.CLUSTER) labels.push('Cluster');
if (flags & SITE_FLAGS.BOUNDARY) labels.push('Boundary');
return labels.length ? labels : ['Normal'];
}

function siteTypeLabel(siteType) {
return siteType === SITE_TYPE.DOPANT ? 'F dopant' : 'Normal';
}

function resizeCanvasToDisplaySize(canvas) {
const rect = canvas.getBoundingClientRect();
const dpr = Math.max(1, window.devicePixelRatio || 1);
const cssWidth = Math.max(1, Math.floor(rect.width));
const cssHeight = Math.max(1, Math.floor(rect.height));
const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
const pixelHeight = Math.max(1, Math.round(cssHeight * dpr));

const needsResize =
canvas.width !== pixelWidth || canvas.height !== pixelHeight;

if (needsResize) {
canvas.width = pixelWidth;
canvas.height = pixelHeight;
}

return { cssWidth, cssHeight, dpr };
}

function getGridLayout(cssWidth, cssHeight, cols, rows) {
const margin = 12;
const safeCols = Math.max(1, cols);
const safeRows = Math.max(1, rows);

const cellSize = Math.max(
1,
Math.floor(
Math.min(
(cssWidth - margin * 2) / safeCols,
(cssHeight - margin * 2) / safeRows
)
)
);

const gridWidth = cellSize * safeCols;
const gridHeight = cellSize * safeRows;

const offsetX = Math.floor((cssWidth - gridWidth) / 2);
const offsetY = Math.floor((cssHeight - gridHeight) / 2);

return { cellSize, gridWidth, gridHeight, offsetX, offsetY };
}

function normalizeUint8ArrayLike(value) {
if (!value) return null;
if (value instanceof Uint8Array) return value;
if (ArrayBuffer.isView(value)) {
return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}
if (value instanceof ArrayBuffer) return new Uint8Array(value);
if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
return new Uint8Array(value);
}
if (Array.isArray(value)) return Uint8Array.from(value);
return null;
}

function computeBackboneMaskInPlace(
shadow,
occupancy,
visited,
queue,
mask,
mobilityThreshold = 0.05
) {
if (!shadow || !shadow.meta || !occupancy || !visited || !queue || !mask) {
return {
accessibleCount: 0,
componentCount: 0,
largestComponent: 0,
largestComponentFraction: 0,
};
}

const { numSites } = shadow.meta;
const { neighbors, siteType, mobilityField } = shadow;

visited.fill(0);
mask.fill(0);

const isAccessible = (i) =>
siteType[i] !== SITE_TYPE.DOPANT &&
occupancy[i] === 0 &&
(mobilityField[i] ?? 0) > mobilityThreshold;

let accessibleCount = 0;
for (let i = 0; i < numSites; i += 1) {
if (isAccessible(i)) accessibleCount += 1;
}

if (accessibleCount === 0) {
return {
accessibleCount: 0,
componentCount: 0,
largestComponent: 0,
largestComponentFraction: 0,
};
}

let componentCount = 0;
let largestComponent = 0;

for (let start = 0; start < numSites; start += 1) {
if (!isAccessible(start) || visited[start]) continue;

```
componentCount += 1;
let head = 0;
let tail = 0;
let size = 0;

visited[start] = 1;
queue[tail++] = start;

while (head < tail) {
  const node = queue[head++];
  size += 1;

  const base = node * 4;
  for (let n = 0; n < 4; n += 1) {
    const nb = neighbors[base + n];
    if (nb < 0 || nb >= numSites) continue;
    if (visited[nb] || !isAccessible(nb)) continue;
    visited[nb] = 1;
    queue[tail++] = nb;
  }
}

if (size > largestComponent) {
  largestComponent = size;
  mask.fill(0);
  for (let i = 0; i < tail; i += 1) {
    mask[queue[i]] = 1;
  }
}
```

}

return {
accessibleCount,
componentCount,
largestComponent,
largestComponentFraction: largestComponent / accessibleCount,
};
}

function getFrameOccupancy(payload, mode, sharedViews) {
if (mode === 'shared' && sharedViews.occupancy) return sharedViews.occupancy;
if (payload?.occupancy) return payload.occupancy;
return null;
}

function getFrameHeatmap(payload, mode, sharedViews) {
if (mode === 'shared' && sharedViews.heatmap) return sharedViews.heatmap;
if (payload?.heatmap) return payload.heatmap;
return null;
}

const TransportMicroscope = forwardRef(function TransportMicroscope(
{
initialConfig = {},
workerUrl = DEFAULT_WORKER_URL,
autoStart = true,
controlledMode = false,
showControls = true,
showTitle = true,
className = '',
style = {},
onReady,
onFrame,
onDiagnostics,
onSnapshot,
onError,
onSiteSelect,
title = 'LLZO Transport Microscope',
},
ref
) {
const workerConfig = useMemo(
() => sanitizeWorkerConfig(initialConfig),
[initialConfig]
);

const workerUrlResolved = useMemo(
() => workerUrl ?? DEFAULT_WORKER_URL,
[workerUrl]
);

const canvasRef = useRef(null);
const wrapperRef = useRef(null);
const workerRef = useRef(null);
const animationRef = useRef(0);
const resizeObserverRef = useRef(null);
const contextRef = useRef(null);

const shadowStateRef = useRef(null);
const occupancyRef = useRef(null);
const heatmapRef = useRef(null);
const prevOccupancyRef = useRef(null);
const frameMetaRef = useRef(null);
const statsRef = useRef(null);
const frameSnapshotRef = useRef(null);
const errorRef = useRef(null);
const modeRef = useRef('clone');
const readyRef = useRef(false);
const runningRef = useRef(false);
const pendingStartRef = useRef(Boolean(autoStart) && !controlledMode);
const pendingParamsRef = useRef(null);
const lastHudUpdateRef = useRef(0);
const lastFrameIdRef = useRef(0);

const pendingSaveSnapshotRef = useRef(null);
const pendingLoadSnapshotRef = useRef(null);

const sharedViewsRef = useRef({
occupancy: null,
heatmap: null,
});

const flashesRef = useRef([]);
const hoverSiteRef = useRef(-1);
const selectedSiteRef = useRef(-1);
const selectedSiteSnapshotRef = useRef(null);

const overlayStateRef = useRef(DEFAULT_OVERLAYS);

const backboneVisitedRef = useRef(null);
const backboneQueueRef = useRef(null);
const backboneMaskRef = useRef(null);
const backboneStatsRef = useRef(null);
const backboneDirtyRef = useRef(true);
const lastBackboneComputeRef = useRef(0);
const BACKBONE_INTERVAL_MS = 250;

const heatmapMaxRef = useRef(0);
const lastHeatmapFrameRef = useRef(-1);
const lastCanvasSizeRef = useRef({ w: 0, h: 0, dpr: 0 });

const layoutRef = useRef({
cssWidth: 1,
cssHeight: 1,
cellSize: 1,
offsetX: 0,
offsetY: 0,
gridWidth: 1,
gridHeight: 1,
});

const [hud, setHud] = useState({
ready: false,
running: false,
mode: 'clone',
error: null,
meta: null,
stats: null,
phaseText: 'Burn-in',
progress: 0,
});

const [overlayState, setOverlayState] = useState(DEFAULT_OVERLAYS);
const [selectedSite, setSelectedSite] = useState(null);
const [speedMultiplier, setSpeedMultiplier] = useState(
clampNumber(workerConfig.speedMultiplier ?? 1, 0.1, 1000, 1)
);

useEffect(() => {
overlayStateRef.current = overlayState;
}, [overlayState]);

const currentMeta = frameMetaRef.current || shadowStateRef.current?.meta || null;

const setSelectedSiteInfo = useCallback(
(info, notify = false) => {
selectedSiteSnapshotRef.current = info;
setSelectedSite(info);
if (notify && info) onSiteSelect?.(info);
},
[onSiteSelect]
);

const postToWorker = useCallback((type, payload = {}) => {
const worker = workerRef.current;
if (!worker) return false;
worker.postMessage({ type, payload });
return true;
}, []);

const updateHudSnapshot = useCallback(
(force = false) => {
const now = nowMs();
if (!force && now - lastHudUpdateRef.current < 120) return;

```
  lastHudUpdateRef.current = now;

  const meta = frameMetaRef.current || shadowStateRef.current?.meta || null;
  const stats = statsRef.current || null;

  const progress =
    meta && meta.burnInSteps > 0
      ? Math.min(1, meta.stepCount / meta.burnInSteps)
      : 0;

  setHud({
    ready: readyRef.current,
    running: runningRef.current,
    mode: modeRef.current,
    error: errorRef.current,
    meta,
    stats,
    phaseText: meta ? phaseLabel(meta.phase) : 'Burn-in',
    progress,
  });
},
[]
```

);

const computeBackboneIfNeeded = useCallback(
(force = false) => {
const shadow = shadowStateRef.current;
const occupancy = occupancyRef.current;

```
  if (!shadow || !occupancy) return backboneStatsRef.current;

  const now = nowMs();
  if (
    !force &&
    !backboneDirtyRef.current &&
    now - lastBackboneComputeRef.current < BACKBONE_INTERVAL_MS
  ) {
    return backboneStatsRef.current;
  }

  const meta = shadow.meta;

  if (
    !backboneVisitedRef.current ||
    backboneVisitedRef.current.length !== meta.numSites
  ) {
    backboneVisitedRef.current = new Uint8Array(meta.numSites);
    backboneQueueRef.current = new Int32Array(meta.numSites);
    backboneMaskRef.current = new Uint8Array(meta.numSites);
  }

  const stats = computeBackboneMaskInPlace(
    shadow,
    occupancy,
    backboneVisitedRef.current,
    backboneQueueRef.current,
    backboneMaskRef.current,
    0.05
  );

  backboneStatsRef.current = stats;
  backboneDirtyRef.current = false;
  lastBackboneComputeRef.current = now;
  return stats;
},
[]
```

);

const buildSelectedSiteInfo = useCallback((siteIndex) => {
const shadow = shadowStateRef.current;
const occupancy = occupancyRef.current;
const heatmap = heatmapRef.current;
const meta = frameMetaRef.current || shadow?.meta || null;

```
if (!shadow || !meta || siteIndex < 0 || siteIndex >= meta.numSites) return null;

const x = siteIndex % meta.width;
const y = Math.floor(siteIndex / meta.width);

const type = shadow.siteType?.[siteIndex] ?? SITE_TYPE.NORMAL;
const flags = shadow.siteFlags?.[siteIndex] ?? 0;
const occ = occupancy?.[siteIndex] ?? shadow.occupancy?.[siteIndex] ?? 0;

return {
  index: siteIndex,
  x,
  y,
  coord: shadow.positions
    ? {
        px: shadow.positions[siteIndex * 2],
        py: shadow.positions[siteIndex * 2 + 1],
      }
    : null,
  siteType: siteTypeLabel(type),
  occupancy: occ === 1 ? 'Li ion' : 'Vacancy',
  flags: siteFlagLabels(flags),
  flagsBits: flags,
  energyBarrier: shadow.energyBarrier?.[siteIndex] ?? 0,
  trapStrength: shadow.trapStrength?.[siteIndex] ?? 0,
  clusterField: shadow.clusterField?.[siteIndex] ?? 0,
  mobilityField: shadow.mobilityField?.[siteIndex] ?? 0,
  heatmap: heatmap?.[siteIndex] ?? 0,
  backbone: Boolean(backboneMaskRef.current?.[siteIndex]),
};
```

}, []);

const syncShadowFromSnapshot = useCallback(
(snapshot) => {
if (!snapshot?.meta) return null;

```
  try {
    const restored = restoreLatticeState(snapshot, {
      rebuildDerived: true,
      verifyChecksum: false,
    });

    shadowStateRef.current = restored;
    frameMetaRef.current = restored.meta;
    occupancyRef.current = restored.occupancy.slice();
    heatmapRef.current = restored.heatmap.slice();

    prevOccupancyRef.current = new Int8Array(restored.meta.numSites);
    if (restored.occupancy) {
      prevOccupancyRef.current.set(restored.occupancy);
    }

    if (
      !backboneVisitedRef.current ||
      backboneVisitedRef.current.length !== restored.meta.numSites
    ) {
      backboneVisitedRef.current = new Uint8Array(restored.meta.numSites);
    }
    if (
      !backboneQueueRef.current ||
      backboneQueueRef.current.length !== restored.meta.numSites
    ) {
      backboneQueueRef.current = new Int32Array(restored.meta.numSites);
    }
    if (
      !backboneMaskRef.current ||
      backboneMaskRef.current.length !== restored.meta.numSites
    ) {
      backboneMaskRef.current = new Uint8Array(restored.meta.numSites);
    }

    backboneDirtyRef.current = true;
    lastHeatmapFrameRef.current = -1;
    heatmapMaxRef.current = 0;

    return restored;
  } catch (err) {
    errorRef.current = err?.message || 'Failed to hydrate local snapshot';
    onError?.(errorRef.current);
    return null;
  }
},
[onError]
```

);

const syncSnapshotFromFrame = useCallback(
(payload = {}) => {
const mode = payload.mode || modeRef.current || 'clone';
modeRef.current = mode;

```
  if (payload.meta) frameMetaRef.current = payload.meta;

  if (payload.stats) {
    statsRef.current = payload.stats;
    backboneStatsRef.current =
      payload.stats?.connectivity || backboneStatsRef.current;
    onDiagnostics?.(payload.stats);
  }

  const nextOccupancy =
    getFrameOccupancy(payload, mode, sharedViewsRef.current) ||
    occupancyRef.current;
  const nextHeatmap =
    getFrameHeatmap(payload, mode, sharedViewsRef.current) ||
    heatmapRef.current;

  const occupancyChanged = nextOccupancy !== occupancyRef.current;
  occupancyRef.current = nextOccupancy;
  heatmapRef.current = nextHeatmap;

  if (payload.backboneMask) {
    backboneMaskRef.current =
      normalizeUint8ArrayLike(payload.backboneMask) || backboneMaskRef.current;
    backboneDirtyRef.current = false;
    backboneStatsRef.current =
      payload.backboneStats ||
      payload.stats?.connectivity ||
      backboneStatsRef.current;
  } else {
    backboneDirtyRef.current = true;
  }

  if (
    payload.frameId !== lastHeatmapFrameRef.current &&
    heatmapRef.current
  ) {
    let max = 0;
    const hm = heatmapRef.current;
    for (let i = 0; i < hm.length; i += 1) {
      if (hm[i] > max) max = hm[i];
    }
    heatmapMaxRef.current = max;
    lastHeatmapFrameRef.current = payload.frameId;
  }

  const occupancy = occupancyRef.current;
  if (occupancy) {
    if (
      !prevOccupancyRef.current ||
      prevOccupancyRef.current.length !== occupancy.length
    ) {
      prevOccupancyRef.current = new Int8Array(occupancy.length);
    }

    const prev = prevOccupancyRef.current;
    const flashes = flashesRef.current;
    const now = nowMs();

    let changed = false;
    for (let i = 0; i < occupancy.length; i += 1) {
      if (prev[i] !== occupancy[i]) {
        changed = true;
        flashes.push({
          siteIndex: i,
          from: prev[i],
          to: occupancy[i],
          t: now,
        });
      }
    }

    if (changed || occupancyChanged) backboneDirtyRef.current = true;

    prev.set(occupancy);
  }

  const snapshot = {
    frameId: payload.frameId ?? lastFrameIdRef.current,
    mode,
    meta: frameMetaRef.current,
    stats: payload.stats || statsRef.current,
    occupancy: occupancyRef.current,
    heatmap: heatmapRef.current,
    backboneStats: backboneStatsRef.current,
  };

  frameSnapshotRef.current = snapshot;
  lastFrameIdRef.current = snapshot.frameId;

  onFrame?.({
    meta: snapshot.meta,
    stats: snapshot.stats,
    frameId: snapshot.frameId,
    occupancy: snapshot.occupancy,
    heatmap: snapshot.heatmap,
  });

  updateHudSnapshot(false);
},
[onDiagnostics, onFrame, updateHudSnapshot]
```

);

const buildCsv = useCallback(() => {
const shadow = shadowStateRef.current;
const meta = frameMetaRef.current || shadow?.meta;
const occupancy = occupancyRef.current || shadow?.occupancy;
const heatmap = heatmapRef.current || shadow?.heatmap;
if (!shadow || !meta || !occupancy) return '';

```
const useBackbone = overlayStateRef.current.backbone;
const backboneStats = useBackbone ? computeBackboneIfNeeded(true) : null;

const lines = [];
lines.push('# LLZO Transport Microscope snapshot');
lines.push(`# title,${title}`);
lines.push(`# frameId,${frameSnapshotRef.current?.frameId ?? 0}`);
lines.push(`# phase,${phaseLabel(meta.phase)}`);
lines.push(`# temperature,${meta.temperature}`);
lines.push(`# doping,${meta.doping}`);
lines.push(`# stepCount,${meta.stepCount}`);
lines.push(`# simulationTime,${meta.simulationTime}`);

if (frameSnapshotRef.current?.stats) {
  const s = frameSnapshotRef.current.stats;
  lines.push(`# conductivityProxy,${s.conductivityProxy ?? ''}`);
  lines.push(`# diffusionProxy,${s.diffusionProxy ?? ''}`);
  lines.push(`# connectivityFraction,${s.connectivity?.largestComponentFraction ?? ''}`);
}

if (backboneStats) {
  lines.push(`# backboneLargestComponentFraction,${backboneStats.largestComponentFraction}`);
}

lines.push([
  'index',
  'x',
  'y',
  'siteType',
  'siteFlags',
  'occupancy',
  'energyBarrier',
  'trapStrength',
  'clusterField',
  'mobilityField',
  'heatmap',
  'backbone',
].join(','));

for (let i = 0; i < meta.numSites; i += 1) {
  const x = i % meta.width;
  const y = Math.floor(i / meta.width);
  const siteTypeValue = shadow.siteType?.[i] ?? 0;
  const flags = shadow.siteFlags?.[i] ?? 0;

  lines.push([
    i,
    x,
    y,
    siteTypeValue,
    flags,
    occupancy[i] ?? 0,
    (shadow.energyBarrier?.[i] ?? 0).toFixed(6),
    (shadow.trapStrength?.[i] ?? 0).toFixed(6),
    (shadow.clusterField?.[i] ?? 0).toFixed(6),
    (shadow.mobilityField?.[i] ?? 0).toFixed(6),
    (heatmap?.[i] ?? 0).toFixed(6),
    backboneStats ? (backboneMaskRef.current?.[i] ? 1 : 0) : '',
  ].join(','));
}

return lines.join('\n');
```

}, [computeBackboneIfNeeded, title]);

const exportPng = useCallback(async () => {
const canvas = canvasRef.current;
if (!canvas) return;

```
const blob = await new Promise((resolve) => {
  canvas.toBlob(resolve, 'image/png');
});

if (!blob) return;
const name = `llzo_transport_${frameSnapshotRef.current?.frameId ?? 0}.png`;
downloadBlob(blob, name);
```

}, []);

const exportCsv = useCallback(() => {
const csv = buildCsv();
if (!csv) return;
const name = `llzo_transport_${frameSnapshotRef.current?.frameId ?? 0}.csv`;
downloadText(csv, name);
}, [buildCsv]);

const saveSnapshot = useCallback(
(options = {}) => {
return new Promise((resolve, reject) => {
if (!workerRef.current) {
reject(new Error('Worker not ready'));
return;
}

```
    if (pendingSaveSnapshotRef.current) {
      reject(new Error('A snapshot save is already in progress'));
      return;
    }

    const timeout = setTimeout(() => {
      if (pendingSaveSnapshotRef.current) {
        pendingSaveSnapshotRef.current = null;
        reject(new Error('Snapshot save timed out'));
      }
    }, 8000);

    pendingSaveSnapshotRef.current = {
      resolve: (snapshot) => {
        clearTimeout(timeout);
        resolve(snapshot);
      },
      reject: (err) => {
        clearTimeout(timeout);
        reject(err);
      },
    };

    postToWorker('SAVE_SNAPSHOT', { options, label: options.label || '' });
  });
},
[postToWorker]
```

);

const exportSnapshot = useCallback(async () => {
const snap = await saveSnapshot();
if (!snap) return;
const text = JSON.stringify(snap, null, 2);
const name = `llzo_snapshot_${snap.meta?.runId || 'run'}_${snap.meta?.stepCount ?? 0}.json`;
downloadText(text, name);
}, [saveSnapshot]);

const play = useCallback(() => {
if (!workerRef.current) return;
runningRef.current = true;
pendingStartRef.current = true;
postToWorker('START');
updateHudSnapshot(true);
}, [postToWorker, updateHudSnapshot]);

const pause = useCallback(() => {
runningRef.current = false;
pendingStartRef.current = false;
postToWorker('PAUSE');
updateHudSnapshot(true);
}, [postToWorker, updateHudSnapshot]);

const step = useCallback(
(steps = 1) => {
postToWorker('STEP', { steps: clampInt(steps, 1, 1000000, 1) });
},
[postToWorker]
);

const setSpeed = useCallback(
(nextSpeed) => {
const speed = clampNumber(nextSpeed, 0.1, 1000, 1);
setSpeedMultiplier(speed);
postToWorker('SET_SPEED', {
speedMultiplier: speed,
});
},
[postToWorker]
);

const updateParameters = useCallback(
(patch = {}) => {
const clean = {};

```
  if (Number.isFinite(patch.temperature)) {
    clean.temperature = patch.temperature;
  }

  if (Number.isFinite(patch.doping)) {
    clean.doping = clampNumber(patch.doping, 0, 0.10, 0.03);
  }

  if (Number.isFinite(patch.burnInSteps)) {
    clean.burnInSteps = clampInt(patch.burnInSteps, 0, 100000000, 5000);
  }

  if (patch.calibration && isPlainObject(patch.calibration)) {
    clean.calibration = cloneCalibration(patch.calibration);
  }

  if (!readyRef.current) {
    pendingParamsRef.current = {
      ...(pendingParamsRef.current || {}),
      ...clean,
    };
    return;
  }

  postToWorker('UPDATE_PARAMS', clean);
},
[postToWorker]
```

);

const resetSimulation = useCallback(
(patch = {}) => {
const next = {
...workerConfig,
...patch,
};

```
  const sanitized = sanitizeWorkerConfig(next);

  shadowStateRef.current = createLatticeState(sanitized);
  occupancyRef.current = shadowStateRef.current.occupancy.slice();
  heatmapRef.current = shadowStateRef.current.heatmap.slice();
  prevOccupancyRef.current = new Int8Array(shadowStateRef.current.meta.numSites);
  frameMetaRef.current = shadowStateRef.current.meta;
  statsRef.current = null;
  frameSnapshotRef.current = null;
  flashesRef.current = [];
  selectedSiteRef.current = -1;
  selectedSiteSnapshotRef.current = null;
  setSelectedSite(null);
  backboneDirtyRef.current = true;
  backboneStatsRef.current = null;
  lastHeatmapFrameRef.current = -1;
  heatmapMaxRef.current = 0;

  pendingStartRef.current = controlledMode ? false : Boolean(autoStart);
  postToWorker('RESET', sanitized);
  updateHudSnapshot(true);
},
[autoStart, controlledMode, postToWorker, updateHudSnapshot, workerConfig]
```

);

const setDebugMode = useCallback(
(enabled) => {
postToWorker('DEBUG', { enabled: Boolean(enabled) });
},
[postToWorker]
);

const loadSnapshot = useCallback(
(snapshot) => {
return new Promise((resolve, reject) => {
if (!workerRef.current) {
reject(new Error('Worker not ready'));
return;
}

```
    if (!snapshot || typeof snapshot !== 'object') {
      reject(new Error('Invalid snapshot object'));
      return;
    }

    if (pendingLoadSnapshotRef.current) {
      reject(new Error('A snapshot load is already in progress'));
      return;
    }

    const timeout = setTimeout(() => {
      if (pendingLoadSnapshotRef.current) {
        pendingLoadSnapshotRef.current = null;
        reject(new Error('Snapshot load timed out'));
      }
    }, 8000);

    pendingLoadSnapshotRef.current = {
      resolve: (payload) => {
        clearTimeout(timeout);
        resolve(payload);
      },
      reject: (err) => {
        clearTimeout(timeout);
        reject(err);
      },
    };

    postToWorker('LOAD_SNAPSHOT', { snapshot });
  });
},
[postToWorker]
```

);

const getSnapshot = useCallback(async () => {
if (!workerRef.current) return frameSnapshotRef.current;
postToWorker('GET_STATE');
return frameSnapshotRef.current;
}, [postToWorker]);

useImperativeHandle(
ref,
() => ({
play,
pause,
step,
reset: resetSimulation,
setSpeed,
updateParameters,
setDebugMode,
saveSnapshot,
loadSnapshot,
exportPng,
exportCsv,
exportSnapshot,
getSnapshot,
getState: getSnapshot,
selectSite: (siteIndex) => {
const info = buildSelectedSiteInfo(siteIndex);
if (!info) return;
selectedSiteRef.current = siteIndex;
setSelectedSiteInfo(info, true);
},
}),
[
play,
pause,
step,
resetSimulation,
setSpeed,
updateParameters,
setDebugMode,
saveSnapshot,
loadSnapshot,
exportPng,
exportCsv,
exportSnapshot,
getSnapshot,
buildSelectedSiteInfo,
setSelectedSiteInfo,
]
);

useEffect(() => {
pendingStartRef.current = !controlledMode && Boolean(autoStart);
}, [autoStart, controlledMode]);

useEffect(() => {
if (typeof window === 'undefined') return undefined;

```
const shadow = createLatticeState(workerConfig);
shadowStateRef.current = shadow;
frameMetaRef.current = shadow.meta;
occupancyRef.current = shadow.occupancy.slice();
heatmapRef.current = shadow.heatmap.slice();
prevOccupancyRef.current = new Int8Array(shadow.meta.numSites);
if (shadow.occupancy) {
  prevOccupancyRef.current.set(shadow.occupancy);
}

backboneVisitedRef.current = new Uint8Array(shadow.meta.numSites);
backboneQueueRef.current = new Int32Array(shadow.meta.numSites);
backboneMaskRef.current = new Uint8Array(shadow.meta.numSites);
backboneStatsRef.current = null;

frameSnapshotRef.current = null;
flashesRef.current = [];
errorRef.current = null;
selectedSiteRef.current = -1;
selectedSiteSnapshotRef.current = null;
setSelectedSite(null);

const worker = new Worker(workerUrlResolved, { type: 'module' });
workerRef.current = worker;

const handleMessage = (event) => {
  const { type, payload } = event.data || {};

  switch (type) {
    case 'READY': {
      readyRef.current = true;
      modeRef.current = payload?.mode || modeRef.current;

      if (payload?.meta) {
        frameMetaRef.current = payload.meta;
      }

      if (payload?.physics && shadowStateRef.current) {
        shadowStateRef.current.physics = payload.physics;
      }

      if (payload?.backboneMask) {
        backboneMaskRef.current =
          normalizeUint8ArrayLike(payload.backboneMask) || backboneMaskRef.current;
        backboneDirtyRef.current = false;
      }

      if (payload?.backboneStats) {
        backboneStatsRef.current = payload.backboneStats;
      }

      if (modeRef.current === 'shared') {
        if (payload?.occupancyBuffer && payload?.heatmapBuffer) {
          sharedViewsRef.current.occupancy = new Int8Array(payload.occupancyBuffer);
          sharedViewsRef.current.heatmap = new Float32Array(payload.heatmapBuffer);
          occupancyRef.current = sharedViewsRef.current.occupancy;
          heatmapRef.current = sharedViewsRef.current.heatmap;
        }
      }

      updateHudSnapshot(true);
      if (pendingParamsRef.current) {
        postToWorker('UPDATE_PARAMS', pendingParamsRef.current);
        pendingParamsRef.current = null;
      }
      onReady?.({
        mode: modeRef.current,
        meta: frameMetaRef.current,
        physics: shadowStateRef.current?.physics ?? null,
      });

      if (pendingStartRef.current) {
        postToWorker('START');
        runningRef.current = true;
        updateHudSnapshot(true);
      }
      break;
    }

    case 'READY_ACK': {
      readyRef.current = true;
      modeRef.current = payload?.mode || modeRef.current;

      if (payload?.meta) {
        frameMetaRef.current = payload.meta;
      }

      if (payload?.backboneMask) {
        backboneMaskRef.current =
          normalizeUint8ArrayLike(payload.backboneMask) || backboneMaskRef.current;
        backboneDirtyRef.current = false;
      }

      updateHudSnapshot(true);
      onReady?.({
        mode: modeRef.current,
        meta: frameMetaRef.current,
        physics: shadowStateRef.current?.physics ?? null,
      });

      if (pendingStartRef.current) {
        postToWorker('START');
        runningRef.current = true;
        updateHudSnapshot(true);
      }
      break;
    }

    case 'FRAME_CHANNEL_READY': {
      if (payload?.mode === 'shared') {
        sharedViewsRef.current.occupancy = new Int8Array(payload.occupancyBuffer);
        sharedViewsRef.current.heatmap = new Float32Array(payload.heatmapBuffer);
        occupancyRef.current = sharedViewsRef.current.occupancy;
        heatmapRef.current = sharedViewsRef.current.heatmap;
        modeRef.current = 'shared';
      }
      break;
    }

    case 'FRAME': {
      syncSnapshotFromFrame(payload || {});
      break;
    }

    case 'STATUS': {
      if (payload?.meta) frameMetaRef.current = payload.meta;
      if (payload?.diagnostics) {
        statsRef.current = payload.diagnostics;
        onDiagnostics?.(payload.diagnostics);
        backboneStatsRef.current =
          payload.diagnostics?.connectivity || backboneStatsRef.current;
      }
      updateHudSnapshot(true);
      break;
    }

    case 'PARAMS_UPDATED': {
      if (payload?.meta) frameMetaRef.current = payload.meta;
      if (payload?.diagnostics) {
        statsRef.current = payload.diagnostics;
        onDiagnostics?.(payload.diagnostics);
        backboneStatsRef.current =
          payload.diagnostics?.connectivity || backboneStatsRef.current;
      }
      updateHudSnapshot(true);
      break;
    }

    case 'SNAPSHOT': {
      if (pendingSaveSnapshotRef.current) {
        const resolver = pendingSaveSnapshotRef.current;
        pendingSaveSnapshotRef.current = null;
        resolver.resolve(payload);
      }

      onSnapshot?.({
        action: 'save',
        snapshot: payload,
      });
      break;
    }

    case 'STALLED': {
      if (payload?.meta) frameMetaRef.current = payload.meta;
      if (payload?.diagnostics) {
        statsRef.current = payload.diagnostics;
        backboneStatsRef.current =
          payload.diagnostics?.connectivity || backboneStatsRef.current;
      }
      runningRef.current = false;
      pendingStartRef.current = false;
      updateHudSnapshot(true);
      break;
    }

    case 'STOPPED': {
      runningRef.current = false;
      pendingStartRef.current = false;
      readyRef.current = false;
      updateHudSnapshot(true);
      break;
    }

    case 'ERROR': {
      const message = payload?.message || 'Worker error';
      errorRef.current = message;
      setHud((prev) => ({
        ...prev,
        error: message,
      }));

      if (pendingSaveSnapshotRef.current) {
        pendingSaveSnapshotRef.current.reject(new Error(message));
        pendingSaveSnapshotRef.current = null;
      }

      if (pendingLoadSnapshotRef.current) {
        pendingLoadSnapshotRef.current.reject(new Error(message));
        pendingLoadSnapshotRef.current = null;
      }

      onError?.(message);
      break;
    }

    case 'PONG':
      break;

    case 'STATE': {
      if (payload?.snapshot?.meta) {
        syncShadowFromSnapshot(payload.snapshot);
      }

      if (payload?.meta) frameMetaRef.current = payload.meta;
      if (payload?.diagnostics) {
        statsRef.current = payload.diagnostics;
        backboneStatsRef.current =
          payload.diagnostics?.connectivity || backboneStatsRef.current;
      }

      if (pendingLoadSnapshotRef.current) {
        const resolver = pendingLoadSnapshotRef.current;
        pendingLoadSnapshotRef.current = null;
        resolver.resolve(payload);
        onSnapshot?.({
          action: 'load',
          snapshot: payload.snapshot || null,
        });
      }

      updateHudSnapshot(true);
      break;
    }

    default:
      break;
  }
};

const handleWorkerError = (err) => {
  const message = err?.message || 'Unknown worker error';
  errorRef.current = message;
  setHud((prev) => ({
    ...prev,
    error: message,
  }));

  if (pendingSaveSnapshotRef.current) {
    pendingSaveSnapshotRef.current.reject(new Error(message));
    pendingSaveSnapshotRef.current = null;
  }

  if (pendingLoadSnapshotRef.current) {
    pendingLoadSnapshotRef.current.reject(new Error(message));
    pendingLoadSnapshotRef.current = null;
  }

  onError?.(message);
};

worker.onmessage = handleMessage;
worker.onerror = handleWorkerError;

worker.postMessage({
  type: 'INIT',
  payload: workerConfig,
});

pendingParamsRef.current = pendingParamsRef.current || {};

const animate = () => {
  const canvas = canvasRef.current;
  const shadowNow = shadowStateRef.current;

  if (canvas && shadowNow) {
    const ctx =
      contextRef.current ||
      canvas.getContext('2d', { alpha: false, desynchronized: true }) ||
      canvas.getContext('2d');

    if (!ctx) {
      animationRef.current = requestFrame(animate);
      return;
    }

    if (!contextRef.current) {
      contextRef.current = ctx;
      ctx.imageSmoothingEnabled = false;
    }

    const { cssWidth, cssHeight, dpr } = resizeCanvasToDisplaySize(canvas);

    if (
      cssWidth !== lastCanvasSizeRef.current.w ||
      cssHeight !== lastCanvasSizeRef.current.h ||
      dpr !== lastCanvasSizeRef.current.dpr
    ) {
      layoutRef.current = getGridLayout(
        cssWidth,
        cssHeight,
        shadowNow.meta.width,
        shadowNow.meta.height
      );
      lastCanvasSizeRef.current = { w: cssWidth, h: cssHeight, dpr };
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const meta = frameMetaRef.current || shadowNow.meta;
    const occupancy = occupancyRef.current || shadowNow.occupancy;
    const heatmap = heatmapRef.current || shadowNow.heatmap;

    const { cellSize, offsetX, offsetY, gridWidth, gridHeight } = layoutRef.current;
    const cols = meta.width;
    const rows = meta.height;

    const overlay = overlayStateRef.current;

    ctx.fillStyle = '#08111d';
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    if (overlay.heatmap && heatmap) {
      let maxHeat = heatmapMaxRef.current;
      if (maxHeat <= 0) {
        for (let i = 0; i < heatmap.length; i += 1) {
          const v = heatmap[i];
          if (v > maxHeat) maxHeat = v;
        }
        heatmapMaxRef.current = maxHeat;
      }

      if (maxHeat > 0) {
        const denom = Math.log1p(maxHeat);
        for (let i = 0; i < meta.numSites; i += 1) {
          const v = heatmap[i];
          if (v <= 0) continue;

          const norm = Math.log1p(v) / Math.max(denom, 1e-9);
          const x = i % cols;
          const y = Math.floor(i / cols);

          ctx.fillStyle = heatColor(norm);
          ctx.fillRect(
            offsetX + x * cellSize,
            offsetY + y * cellSize,
            cellSize,
            cellSize
          );
        }
      }
    }

    if (overlay.backbone && occupancy) {
      computeBackboneIfNeeded();
      const mask = backboneMaskRef.current;

      if (mask) {
        ctx.fillStyle = 'rgba(70, 230, 140, 0.10)';
        for (let i = 0; i < meta.numSites; i += 1) {
          if (!mask[i]) continue;

          const x = i % cols;
          const y = Math.floor(i / cols);

          ctx.fillRect(
            offsetX + x * cellSize,
            offsetY + y * cellSize,
            cellSize,
            cellSize
          );
        }
      }
    }

    if (overlay.grid && cellSize >= 4) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
      ctx.lineWidth = 1;

      for (let x = 0; x <= cols; x += 1) {
        const px = offsetX + x * cellSize + 0.5;
        ctx.beginPath();
        ctx.moveTo(px, offsetY);
        ctx.lineTo(px, offsetY + gridHeight);
        ctx.stroke();
      }

      for (let y = 0; y <= rows; y += 1) {
        const py = offsetY + y * cellSize + 0.5;
        ctx.beginPath();
        ctx.moveTo(offsetX, py);
        ctx.lineTo(offsetX + gridWidth, py);
        ctx.stroke();
      }
    }

    const showIonMarkers = overlay.ions;
    const showVacancies = overlay.vacancies;
    const showDopants = overlay.dopants;
    const showTraps = overlay.traps;
    const showClusters = overlay.clusters;
    const hoverIndex = hoverSiteRef.current;
    const selectedIndex = selectedSiteRef.current;

    if (showDopants) {
      for (let i = 0; i < meta.numSites; i += 1) {
        const type = shadowNow.siteType?.[i] ?? SITE_TYPE.NORMAL;
        if (type !== SITE_TYPE.DOPANT) continue;

        const x = i % cols;
        const y = Math.floor(i / cols);
        const cx = offsetX + x * cellSize + cellSize * 0.5;
        const cy = offsetY + y * cellSize + cellSize * 0.5;
        const r = Math.max(2, cellSize * 0.28);

        ctx.fillStyle = 'rgba(191, 95, 255, 0.96)';
        ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
        ctx.lineWidth = 1;
        ctx.strokeRect(cx - r, cy - r, r * 2, r * 2);
      }
    }

    if (showIonMarkers && occupancy) {
      const normalRadius = Math.max(2, cellSize * 0.26);
      const backboneRadius = Math.max(2, cellSize * 0.28);

      ctx.fillStyle = 'rgba(82, 220, 255, 0.95)';
      ctx.beginPath();
      for (let i = 0; i < meta.numSites; i += 1) {
        const type = shadowNow.siteType?.[i] ?? SITE_TYPE.NORMAL;
        if (type === SITE_TYPE.DOPANT || occupancy[i] !== 1) continue;
        const isBackbone = Boolean(backboneMaskRef.current?.[i]);
        if (isBackbone) continue;

        const x = i % cols;
        const y = Math.floor(i / cols);
        const cx = offsetX + x * cellSize + cellSize * 0.5;
        const cy = offsetY + y * cellSize + cellSize * 0.5;
        const r = normalRadius;

        ctx.moveTo(cx + r, cy);
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
      }
      ctx.fill();

      ctx.fillStyle = 'rgba(95, 255, 175, 0.95)';
      ctx.beginPath();
      for (let i = 0; i < meta.numSites; i += 1) {
        const type = shadowNow.siteType?.[i] ?? SITE_TYPE.NORMAL;
        if (type === SITE_TYPE.DOPANT || occupancy[i] !== 1) continue;
        const isBackbone = Boolean(backboneMaskRef.current?.[i]);
        if (!isBackbone) continue;

        const x = i % cols;
        const y = Math.floor(i / cols);
        const cx = offsetX + x * cellSize + cellSize * 0.5;
        const cy = offsetY + y * cellSize + cellSize * 0.5;
        const r = backboneRadius;

        ctx.moveTo(cx + r, cy);
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
      }
      ctx.fill();
    }

    if (showVacancies && occupancy) {
      const r = Math.max(1.5, cellSize * 0.16);
      ctx.strokeStyle = 'rgba(180, 210, 255, 0.14)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < meta.numSites; i += 1) {
        const type = shadowNow.siteType?.[i] ?? SITE_TYPE.NORMAL;
        if (type === SITE_TYPE.DOPANT || occupancy[i] !== 0) continue;

        const x = i % cols;
        const y = Math.floor(i / cols);
        const cx = offsetX + x * cellSize + cellSize * 0.5;
        const cy = offsetY + y * cellSize + cellSize * 0.5;

        ctx.moveTo(cx + r, cy);
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
      }
      ctx.stroke();
    }

    if (showTraps) {
      const r = Math.max(3, cellSize * 0.34);
      ctx.strokeStyle = 'rgba(255, 184, 77, 0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < meta.numSites; i += 1) {
        const flags = shadowNow.siteFlags?.[i] ?? 0;
        if (!(flags & SITE_FLAGS.ASSOCIATION_TRAP)) continue;

        const x = i % cols;
        const y = Math.floor(i / cols);
        const cx = offsetX + x * cellSize + cellSize * 0.5;
        const cy = offsetY + y * cellSize + cellSize * 0.5;

        ctx.moveTo(cx + r, cy);
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
      }
      ctx.stroke();
    }

    if (showClusters) {
      const r = Math.max(3.2, cellSize * 0.42);
      ctx.strokeStyle = 'rgba(255, 96, 96, 0.36)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (let i = 0; i < meta.numSites; i += 1) {
        const flags = shadowNow.siteFlags?.[i] ?? 0;
        if (!(flags & SITE_FLAGS.CLUSTER)) continue;

        const x = i % cols;
        const y = Math.floor(i / cols);
        const cx = offsetX + x * cellSize + cellSize * 0.5;
        const cy = offsetY + y * cellSize + cellSize * 0.5;

        ctx.moveTo(cx + r, cy);
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
      }
      ctx.stroke();
    }

    if (hoverIndex >= 0 && hoverIndex < meta.numSites) {
      const x = hoverIndex % cols;
      const y = Math.floor(hoverIndex / cols);
      const cx = offsetX + x * cellSize + cellSize * 0.5;
      const cy = offsetY + y * cellSize + cellSize * 0.5;
      const r = Math.max(3.5, cellSize * 0.44);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (selectedIndex >= 0 && selectedIndex < meta.numSites) {
      const x = selectedIndex % cols;
      const y = Math.floor(selectedIndex / cols);
      const cx = offsetX + x * cellSize + cellSize * 0.5;
      const cy = offsetY + y * cellSize + cellSize * 0.5;
      const r = Math.max(4, cellSize * 0.52);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (overlay.flashes && flashesRef.current.length > 0) {
      const now = nowMs();
      const keep = [];

      for (let i = 0; i < flashesRef.current.length; i += 1) {
        const flash = flashesRef.current[i];
        const age = now - flash.t;

        if (age > 420) continue;
        keep.push(flash);

        const x = flash.siteIndex % cols;
        const y = Math.floor(flash.siteIndex / cols);
        const cx = offsetX + x * cellSize + cellSize * 0.5;
        const cy = offsetY + y * cellSize + cellSize * 0.5;

        const t = age / 420;
        const alpha = Math.max(0, 0.8 * (1 - t));
        const radius = Math.max(4, cellSize * (0.45 + t * 0.8));

        ctx.strokeStyle =
          flash.to === 1
            ? `rgba(82, 220, 255, ${alpha})`
            : `rgba(255, 170, 70, ${alpha})`;
        ctx.lineWidth = Math.max(1, 2 - t);
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.stroke();
      }

      flashesRef.current = keep.slice(-2000);
    }

    if (overlay.labels) {
      const selected = selectedSiteSnapshotRef.current;
      if (selected) {
        ctx.fillStyle = 'rgba(5, 10, 18, 0.65)';
        ctx.fillRect(16, 16, 260, 92);

        ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
        ctx.font =
          '600 12px ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
        ctx.fillText(`Selected site: ${selected.index}`, 28, 38);
        ctx.font =
          '12px ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
        ctx.fillText(`Type: ${selected.siteType} | ${selected.occupancy}`, 28, 56);
        ctx.fillText(`Barrier: ${formatNumber(selected.energyBarrier, 3)} eV`, 28, 74);
        ctx.fillText(
          `Mobility: ${formatNumber(selected.mobilityField, 3)} | Heat: ${formatNumber(selected.heatmap, 2)}`,
          28,
          92
        );
      }
    }
  }

  animationRef.current = requestFrame(animate);
};

animationRef.current = requestFrame(animate);

if (wrapperRef.current && typeof ResizeObserver !== 'undefined') {
  const observer = new ResizeObserver(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    resizeCanvasToDisplaySize(canvas);
  });
  observer.observe(wrapperRef.current);
  resizeObserverRef.current = observer;
}

return () => {
  runningRef.current = false;
  pendingStartRef.current = false;

  if (animationRef.current) cancelFrame(animationRef.current);

  if (resizeObserverRef.current) {
    resizeObserverRef.current.disconnect();
    resizeObserverRef.current = null;
  }

  if (workerRef.current) {
    workerRef.current.terminate();
    workerRef.current = null;
  }

  contextRef.current = null;
};
```

}, [
autoStart,
controlledMode,
onDiagnostics,
onReady,
onError,
title,
updateHudSnapshot,
workerConfig,
workerUrlResolved,
syncSnapshotFromFrame,
syncShadowFromSnapshot,
computeBackboneIfNeeded,
]);

const handleCanvasMove = useCallback((event) => {
const canvas = canvasRef.current;
const shadow = shadowStateRef.current;
if (!canvas || !shadow) return;

```
const rect = canvas.getBoundingClientRect();
const layout = layoutRef.current;
const x = event.clientX - rect.left - layout.offsetX;
const y = event.clientY - rect.top - layout.offsetY;

if (
  x < 0 ||
  y < 0 ||
  x >= layout.gridWidth ||
  y >= layout.gridHeight
) {
  hoverSiteRef.current = -1;
  return;
}

const col = Math.floor(x / layout.cellSize);
const row = Math.floor(y / layout.cellSize);
const idx = row * shadow.meta.width + col;

hoverSiteRef.current = idx;
```

}, []);

const handleCanvasLeave = useCallback(() => {
hoverSiteRef.current = -1;
}, []);

const handleCanvasClick = useCallback(
(event) => {
const canvas = canvasRef.current;
const shadow = shadowStateRef.current;
if (!canvas || !shadow) return;

```
  const rect = canvas.getBoundingClientRect();
  const layout = layoutRef.current;
  const x = event.clientX - rect.left - layout.offsetX;
  const y = event.clientY - rect.top - layout.offsetY;

  if (
    x < 0 ||
    y < 0 ||
    x >= layout.gridWidth ||
    y >= layout.gridHeight
  ) {
    selectedSiteRef.current = -1;
    setSelectedSiteInfo(null, false);
    return;
  }

  const col = Math.floor(x / layout.cellSize);
  const row = Math.floor(y / layout.cellSize);
  const idx = row * shadow.meta.width + col;

  selectedSiteRef.current = idx;
  const info = buildSelectedSiteInfo(idx);
  setSelectedSiteInfo(info, true);
},
[buildSelectedSiteInfo, setSelectedSiteInfo]
```

);

const handleKeyDown = useCallback(
(event) => {
if (event.code === 'Space') {
event.preventDefault();
if (runningRef.current) pause();
else play();
} else if (event.code === 'ArrowRight') {
event.preventDefault();
step(1);
} else if (event.code === 'ArrowUp') {
event.preventDefault();
const next = Math.min(1000, speedMultiplier * 1.25);
setSpeed(next);
} else if (event.code === 'ArrowDown') {
event.preventDefault();
const next = Math.max(0.1, speedMultiplier / 1.25);
setSpeed(next);
} else if (event.key === 'r' || event.key === 'R') {
event.preventDefault();
resetSimulation();
} else if (event.key === 'e' || event.key === 'E') {
event.preventDefault();
exportPng();
}
},
[exportPng, pause, play, resetSimulation, setSpeed, speedMultiplier, step]
);

const toggleOverlay = useCallback((key) => {
setOverlayState((prev) => ({
...prev,
[key]: !prev[key],
}));
}, []);

const renderButtonStyle = {
padding: '10px 12px',
borderRadius: '12px',
border: '1px solid rgba(255,255,255,0.10)',
background: 'rgba(255,255,255,0.05)',
color: '#fff',
cursor: 'pointer',
fontWeight: 600,
fontSize: 13,
};

const panelStyle = {
background: 'rgba(8, 17, 29, 0.86)',
border: '1px solid rgba(255,255,255,0.08)',
borderRadius: 18,
padding: 14,
color: '#E8EEF9',
boxShadow: '0 16px 50px rgba(0,0,0,0.18)',
};

const chipStyle = {
display: 'inline-flex',
alignItems: 'center',
gap: 6,
padding: '6px 10px',
borderRadius: 999,
fontSize: 12,
background: 'rgba(255,255,255,0.05)',
border: '1px solid rgba(255,255,255,0.08)',
};

const meta = hud.meta || currentMeta || shadowStateRef.current?.meta || null;
const stats = hud.stats || statsRef.current || null;

const snapshotSave = useCallback(async () => {
return saveSnapshot({
mode: 'light',
includeStatic: false,
includeDerived: false,
includePhysics: true,
includeHash: true,
});
}, [saveSnapshot]);

return (
<div
ref={wrapperRef}
tabIndex={0}
onKeyDown={handleKeyDown}
className={className}
style={{
width: '100%',
minHeight: 720,
background:
'radial-gradient(circle at top left, rgba(37, 58, 88, 0.40), rgba(7, 12, 20, 1) 55%)',
borderRadius: 24,
padding: 16,
color: '#fff',
outline: 'none',
...style,
}}
>
{showTitle && (
<div
style={{
marginBottom: 14,
display: 'flex',
alignItems: 'center',
justifyContent: 'space-between',
gap: 12,
flexWrap: 'wrap',
}}
> <div>
<div style={{ fontSize: 22, fontWeight: 800, letterSpacing: 0.2 }}>
{title} </div>
<div style={{ fontSize: 13, color: 'rgba(232,238,249,0.72)', marginTop: 4 }}>
Live lattice transport, traps, clusters, and pathway connectivity </div> </div>
<div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}> <span style={chipStyle}>Phase: {hud.phaseText}</span> <span style={chipStyle}>Mode: {hud.mode}</span> <span style={chipStyle}>Ready: {hud.ready ? 'Yes' : 'No'}</span> <span style={chipStyle}>Running: {hud.running ? 'Yes' : 'No'}</span>
{controlledMode && <span style={chipStyle}>Controlled</span>} </div> </div>
)}

```
  <div
    style={{
      display: 'flex',
      gap: 16,
      alignItems: 'stretch',
      flexWrap: 'wrap',
    }}
  >
    <div
      style={{
        position: 'relative',
        flex: '1 1 720px',
        minWidth: 320,
        minHeight: 640,
        borderRadius: 20,
        overflow: 'hidden',
        border: '1px solid rgba(255,255,255,0.08)',
        background: '#08111d',
        boxShadow: '0 20px 60px rgba(0,0,0,0.22)',
      }}
    >
      <canvas
        ref={canvasRef}
        onMouseMove={handleCanvasMove}
        onMouseLeave={handleCanvasLeave}
        onClick={handleCanvasClick}
        style={{
          width: '100%',
          height: '100%',
          display: 'block',
          cursor: 'crosshair',
          background: '#08111d',
        }}
      />

      <div
        style={{
          position: 'absolute',
          top: 12,
          right: 12,
          display: 'flex',
          gap: 8,
          flexWrap: 'wrap',
          pointerEvents: 'none',
        }}
      >
        <span style={chipStyle}>T: {meta ? `${formatNumber(meta.temperature, 0)} K` : '—'}</span>
        <span style={chipStyle}>F: {meta ? `${formatNumber(meta.doping * 100, 2)}%` : '—'}</span>
        <span style={chipStyle}>Steps: {meta ? meta.stepCount : 0}</span>
        <span style={chipStyle}>t: {meta ? formatNumber(meta.simulationTime, 4) : '—'}</span>
      </div>

      <div
        style={{
          position: 'absolute',
          left: 12,
          bottom: 12,
          padding: '8px 10px',
          borderRadius: 12,
          background: 'rgba(0,0,0,0.32)',
          border: '1px solid rgba(255,255,255,0.08)',
          pointerEvents: 'none',
          fontSize: 12,
          color: 'rgba(255,255,255,0.86)',
        }}
      >
        Click any site to inspect it. Space toggles play/pause. Arrow keys change speed.
      </div>
    </div>

    {showControls && (
      <div
        style={{
          width: 340,
          minWidth: 300,
          flex: '0 0 340px',
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        <div style={panelStyle}>
          <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 10 }}>
            Simulation controls
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <button
              type="button"
              onClick={() => (runningRef.current ? pause() : play())}
              style={renderButtonStyle}
            >
              {runningRef.current ? 'Pause' : 'Play'}
            </button>
            <button
              type="button"
              onClick={() => step(1)}
              style={renderButtonStyle}
            >
              Step 1
            </button>
            <button
              type="button"
              onClick={() => step(50)}
              style={renderButtonStyle}
            >
              Step 50
            </button>
            <button
              type="button"
              onClick={() => resetSimulation()}
              style={renderButtonStyle}
            >
              Reset
            </button>
            <button
              type="button"
              onClick={() => exportPng()}
              style={renderButtonStyle}
            >
              Export PNG
            </button>
            <button
              type="button"
              onClick={() => exportCsv()}
              style={renderButtonStyle}
            >
              Export CSV
            </button>
            <button
              type="button"
              onClick={() => snapshotSave()}
              style={renderButtonStyle}
            >
              Save Snapshot
            </button>
            <button
              type="button"
              onClick={() => exportSnapshot()}
              style={renderButtonStyle}
            >
              Export JSON
            </button>
          </div>

          <div style={{ marginTop: 14 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                fontSize: 12,
                marginBottom: 6,
                color: 'rgba(232,238,249,0.78)',
              }}
            >
              <span>Speed</span>
              <span>x{formatNumber(speedMultiplier, 1)}</span>
            </div>
            <input
              type="range"
              min="0.1"
              max="100"
              step="0.1"
              value={speedMultiplier}
              onChange={(e) => setSpeed(Number(e.target.value))}
              onMouseUp={(e) => setSpeed(Number(e.target.value))}
              onTouchEnd={(e) => setSpeed(Number(e.target.value))}
              style={{ width: '100%' }}
            />
          </div>

          <div style={{ marginTop: 14, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            {Object.entries(overlayState).map(([key, value]) => (
              <button
                key={key}
                type="button"
                onClick={() => toggleOverlay(key)}
                style={{
                  ...renderButtonStyle,
                  padding: '8px 10px',
                  background: value ? 'rgba(82,220,255,0.16)' : 'rgba(255,255,255,0.05)',
                  borderColor: value ? 'rgba(82,220,255,0.30)' : 'rgba(255,255,255,0.08)',
                }}
              >
                {key}
              </button>
            ))}
          </div>
        </div>

        <div style={panelStyle}>
          <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 10 }}>
            Live diagnostics
          </div>

          {!meta ? (
            <div style={{ fontSize: 13, color: 'rgba(232,238,249,0.72)' }}>
              Waiting for worker...
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 8, fontSize: 13 }}>
              <div>Phase: <strong>{phaseLabel(meta.phase)}</strong></div>
              <div>Temperature: <strong>{formatNumber(meta.temperature, 0)} K</strong></div>
              <div>Doping: <strong>{formatNumber(meta.doping * 100, 2)}%</strong></div>
              <div>Sites: <strong>{meta.numSites}</strong></div>
              <div>Ions: <strong>{meta.numIons}</strong></div>
              <div>Vacancies: <strong>{meta.numVacancies}</strong></div>
              <div>Simulation time: <strong>{formatNumber(meta.simulationTime, 5)}</strong></div>
              <div>Step count: <strong>{meta.stepCount}</strong></div>
              <div>Burn-in progress: <strong>{Math.round((hud.progress || 0) * 100)}%</strong></div>

              {stats && (
                <>
                  <hr style={{ border: 0, borderTop: '1px solid rgba(255,255,255,0.08)', margin: '8px 0' }} />
                  <div>Conductivity proxy: <strong>{formatNumber(stats.conductivityProxy, 6)}</strong></div>
                  <div>Diffusion proxy: <strong>{formatNumber(stats.diffusionProxy, 6)}</strong></div>
                  <div>MSD: <strong>{formatNumber(stats.msd, 6)}</strong></div>
                  <div>Average barrier: <strong>{formatNumber(stats.averageBarrier, 4)} eV</strong></div>
                  <div>Average mobility: <strong>{formatNumber(stats.averageMobility, 4)}</strong></div>
                  <div>Connectivity components: <strong>{stats.connectivity?.componentCount ?? '—'}</strong></div>
                  <div>Largest backbone fraction: <strong>{formatNumber(stats.connectivity?.largestComponentFraction, 4)}</strong></div>
                </>
              )}
            </div>
          )}

          {hud.error && (
            <div
              style={{
                marginTop: 12,
                padding: 10,
                borderRadius: 12,
                background: 'rgba(255, 82, 82, 0.14)',
                border: '1px solid rgba(255, 82, 82, 0.28)',
                color: '#ffd6d6',
                fontSize: 12,
              }}
            >
              {hud.error}
            </div>
          )}
        </div>

        <div style={panelStyle}>
          <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 10 }}>
            Site inspector
          </div>

          {!selectedSite ? (
            <div style={{ fontSize: 13, color: 'rgba(232,238,249,0.72)' }}>
              Click on a site in the microscope to inspect its local physics.
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 8, fontSize: 13 }}>
              <div>Index: <strong>{selectedSite.index}</strong></div>
              <div>Grid position: <strong>({selectedSite.x}, {selectedSite.y})</strong></div>
              <div>Type: <strong>{selectedSite.siteType}</strong></div>
              <div>Occupancy: <strong>{selectedSite.occupancy}</strong></div>
              <div>Flags: <strong>{selectedSite.flags.join(', ')}</strong></div>
              <div>Energy barrier: <strong>{formatNumber(selectedSite.energyBarrier, 4)} eV</strong></div>
              <div>Trap strength: <strong>{formatNumber(selectedSite.trapStrength, 4)}</strong></div>
              <div>Cluster field: <strong>{formatNumber(selectedSite.clusterField, 4)}</strong></div>
              <div>Mobility: <strong>{formatNumber(selectedSite.mobilityField, 4)}</strong></div>
              <div>Heatmap: <strong>{formatNumber(selectedSite.heatmap, 4)}</strong></div>
              <div>Backbone: <strong>{selectedSite.backbone ? 'Yes' : 'No'}</strong></div>
            </div>
          )}
        </div>
      </div>
    )}
  </div>

  {hud.error && !showControls && (
    <div
      style={{
        marginTop: 12,
        padding: 10,
        borderRadius: 12,
        background: 'rgba(255, 82, 82, 0.14)',
        border: '1px solid rgba(255, 82, 82, 0.28)',
        color: '#ffd6d6',
        fontSize: 12,
      }}
    >
      {hud.error}
    </div>
  )}
</div>
```

);
});

TransportMicroscope.displayName = 'TransportMicroscope';

export default TransportMicroscope;
