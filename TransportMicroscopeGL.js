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
  rebuildDerivedFields,
  PHASE,
  SITE_FLAGS,
  SITE_TYPE,
} from '../engine/transport/latticeState';

const DEFAULT_WORKER_URL = new URL(
  '../engine/transport/transportSimulator.js',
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

const VERTEX_SHADER = `
attribute vec2 a_position;
varying vec2 v_ndc;

void main() {
  v_ndc = a_position;
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `
precision highp float;

uniform sampler2D u_occupancy;
uniform sampler2D u_heatmap;
uniform sampler2D u_backbone;
uniform sampler2D u_siteType;
uniform sampler2D u_siteFlags;

uniform float u_cols;
uniform float u_rows;
uniform float u_heatMax;
uniform float u_heatmapNormalized;

uniform float u_showHeatmap;
uniform float u_showGrid;
uniform float u_showIons;
uniform float u_showVacancies;
uniform float u_showDopants;
uniform float u_showTraps;
uniform float u_showClusters;
uniform float u_showBackbone;

uniform float u_flagTrap;
uniform float u_flagCluster;

uniform float u_hoverIndex;
uniform float u_selectedIndex;

uniform vec2 u_gridOriginPx;
uniform vec2 u_gridSizePx;
uniform vec2 u_cellSizePx;

varying vec2 v_ndc;

float hasFlag(float value, float flag) {
  if (flag <= 0.0) return 0.0;
  return step(0.5, mod(floor(value / flag), 2.0));
}

vec3 heatColor(float norm) {
  float t = clamp(norm, 0.0, 1.0);
  float r = 0.11 + 0.85 * t;
  float g = 0.08 + 0.60 * max(0.0, t - 0.15);
  float b = 0.28 + 0.45 * (1.0 - t);
  return vec3(r, g, b);
}

void main() {
  vec2 fragPx = gl_FragCoord.xy;
  vec3 bg = vec3(0.03, 0.067, 0.113);

  vec2 local = fragPx - u_gridOriginPx;
  if (
    local.x < 0.0 ||
    local.y < 0.0 ||
    local.x >= u_gridSizePx.x ||
    local.y >= u_gridSizePx.y
  ) {
    gl_FragColor = vec4(bg, 1.0);
    return;
  }

  vec2 cell = floor(local / u_cellSizePx);
  vec2 cellUv = fract(local / u_cellSizePx);
  vec2 texUv = (cell + 0.5) / vec2(u_cols, u_rows);
  float idx = cell.y * u_cols + cell.x;

  float occ = texture2D(u_occupancy, texUv).r;
  float heatSample = texture2D(u_heatmap, texUv).r;
  float backbone = texture2D(u_backbone, texUv).r;
  float siteType = floor(texture2D(u_siteType, texUv).r * 255.0 + 0.5);
  float flagsVal = floor(texture2D(u_siteFlags, texUv).r * 255.0 + 0.5);

  vec3 color = bg;

  if (u_showHeatmap > 0.5 && u_heatMax > 0.0) {
    float heat = heatSample;
    if (u_heatmapNormalized > 0.5) {
      heat = heatSample * u_heatMax;
    }
    if (heat > 0.0) {
      float norm = log(1.0 + heat) / log(1.0 + u_heatMax);
      color = mix(color, heatColor(norm), 0.10 + 0.58 * norm);
    }
  }

  if (u_showBackbone > 0.5 && backbone > 0.5) {
    color = mix(color, vec3(0.27, 0.90, 0.55), 0.10);
  }

  float dist = length(cellUv - vec2(0.5));
  float borderDist = min(
    min(cellUv.x, 1.0 - cellUv.x),
    min(cellUv.y, 1.0 - cellUv.y)
  );

  if (u_showDopants > 0.5 && siteType > 0.5) {
    float box = 1.0 - smoothstep(0.28, 0.34, max(abs(cellUv.x - 0.5), abs(cellUv.y - 0.5)));
    color = mix(color, vec3(0.75, 0.37, 1.0), box);
  } else {
    if (u_showVacancies > 0.5 && occ < 0.5) {
      float vacRing = 1.0 - smoothstep(0.16, 0.20, dist);
      color = mix(color, vec3(0.72, 0.84, 1.0), vacRing * 0.14);
    }

    if (u_showIons > 0.5 && occ > 0.5) {
      float radius = (u_showBackbone > 0.5 && backbone > 0.5) ? 0.28 : 0.26;
      float aa = smoothstep(radius, radius - 0.03, dist);
      vec3 ionColor = (u_showBackbone > 0.5 && backbone > 0.5)
        ? vec3(0.37, 1.0, 0.68)
        : vec3(0.32, 0.86, 1.0);
      color = mix(color, ionColor, aa * 0.95);
    }
  }

  if (u_showTraps > 0.5 && hasFlag(flagsVal, u_flagTrap) > 0.5) {
    float ring = 1.0 - smoothstep(0.32, 0.36, abs(dist - 0.34));
    color = mix(color, vec3(1.0, 0.72, 0.30), ring * 0.35);
  }

  if (u_showClusters > 0.5 && hasFlag(flagsVal, u_flagCluster) > 0.5) {
    float ring2 = 1.0 - smoothstep(0.38, 0.42, abs(dist - 0.42));
    color = mix(color, vec3(1.0, 0.34, 0.34), ring2 * 0.35);
  }

  if (u_showGrid > 0.5) {
    float line = 1.0 - smoothstep(0.0, 0.04, borderDist);
    color = mix(color, vec3(1.0), line * 0.06);
  }

  float hoverHit = 1.0 - step(0.5, abs(idx - u_hoverIndex));
  if (hoverHit > 0.5) {
    float ringH = 1.0 - smoothstep(0.44, 0.50, dist);
    color = mix(color, vec3(1.0), ringH * 0.60);
  }

  float selectedHit = 1.0 - step(0.5, abs(idx - u_selectedIndex));
  if (selectedHit > 0.5) {
    float ringS = 1.0 - smoothstep(0.50, 0.56, dist);
    color = mix(color, vec3(1.0), ringS * 0.92);
  }

  gl_FragColor = vec4(color, 1.0);
}
`;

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

  let componentCount = 0;
  let largestComponent = 0;

  for (let start = 0; start < numSites; start++) {
    if (!isAccessible(start) || visited[start]) continue;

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
      for (let n = 0; n < 4; n++) {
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
      for (let i = 0; i < tail; i++) {
        mask[queue[i]] = 1;
      }
    }
  }

  return {
    accessibleCount,
    componentCount,
    largestComponent,
    largestComponentFraction: largestComponent / accessibleCount,
  };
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

function createShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);

  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) || 'Unknown shader error';
    gl.deleteShader(shader);
    throw new Error(info);
  }

  return shader;
}

function createProgram(gl, vertexShader, fragmentShader) {
  const program = gl.createProgram();
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program) || 'Unknown program link error';
    gl.deleteProgram(program);
    throw new Error(info);
  }

  return program;
}

function makeTextureSpec(gl, isWebGL2, kind) {
  const isFloat = kind === 'float';
  if (isWebGL2) {
    if (isFloat) {
      return {
        internalFormat: gl.R32F,
        format: gl.RED,
        type: gl.FLOAT,
      };
    }

    return {
      internalFormat: gl.R8,
      format: gl.RED,
      type: gl.UNSIGNED_BYTE,
    };
  }

  if (isFloat) {
    return {
      internalFormat: gl.LUMINANCE,
      format: gl.LUMINANCE,
      type: gl.FLOAT,
    };
  }

  return {
    internalFormat: gl.LUMINANCE,
    format: gl.LUMINANCE,
    type: gl.UNSIGNED_BYTE,
  };
}

function makeTexture(gl) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

function initTexture2D(gl, tex, spec, width, height) {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    spec.internalFormat,
    width,
    height,
    0,
    spec.format,
    spec.type,
    null
  );
}

function uploadTexture2D(gl, tex, spec, width, height, data) {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texSubImage2D(
    gl.TEXTURE_2D,
    0,
    0,
    0,
    width,
    height,
    spec.format,
    spec.type,
    data
  );
}

function createTextureRecord(gl, spec, width = 1, height = 1) {
  const texture = makeTexture(gl);
  initTexture2D(gl, texture, spec, width, height);
  return {
    texture,
    spec,
    width,
    height,
  };
}

function ensureTextureRecord(gl, recordRef, spec, width, height) {
  if (!recordRef.current) {
    recordRef.current = createTextureRecord(gl, spec, width, height);
    return recordRef.current;
  }

  const record = recordRef.current;
  if (
    record.width !== width ||
    record.height !== height ||
    record.spec.internalFormat !== spec.internalFormat ||
    record.spec.format !== spec.format ||
    record.spec.type !== spec.type
  ) {
    record.spec = spec;
    record.width = width;
    record.height = height;
    initTexture2D(gl, record.texture, spec, width, height);
  }

  return record;
}

function resizeCanvasToDisplaySize(canvas, cssWidth, cssHeight, dpr) {
  const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
  const pixelHeight = Math.max(1, Math.round(cssHeight * dpr));
  const needsResize = canvas.width !== pixelWidth || canvas.height !== pixelHeight;

  if (needsResize) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }

  return needsResize;
}

function drawCompositePng(baseCanvas, overlayCanvas) {
  const canvas = document.createElement('canvas');
  canvas.width = baseCanvas.width;
  canvas.height = baseCanvas.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);

  ctx.drawImage(baseCanvas, 0, 0);
  ctx.drawImage(overlayCanvas, 0, 0);

  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/png');
  });
}

const TransportMicroscopeGL = forwardRef(function TransportMicroscopeGL(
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
    title = 'LLZO Transport Microscope (WebGL)',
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

  const wrapperRef = useRef(null);
  const glCanvasRef = useRef(null);
  const overlayCanvasRef = useRef(null);

  const workerRef = useRef(null);
  const animationRef = useRef(0);
  const resizeObserverRef = useRef(null);

  const glRef = useRef(null);
  const programRef = useRef(null);
  const uniformLocationsRef = useRef(null);
  const attribLocationsRef = useRef(null);

  const occupancyTexRef = useRef(null);
  const heatmapTexRef = useRef(null);
  const backboneTexRef = useRef(null);
  const siteTypeTexRef = useRef(null);
  const siteFlagsTexRef = useRef(null);

  const heatmapEncodeBufferRef = useRef(null);

  const gpuReadyRef = useRef(false);
  const isWebGL2Ref = useRef(false);
  const hasFloatTextureRef = useRef(false);

  const textureSizeRef = useRef({ width: 0, height: 0 });
  const staticTexturesDirtyRef = useRef(true);
  const dynamicTexturesDirtyRef = useRef(true);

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

  const heatmapMaxRef = useRef(0);
  const lastHeatmapFrameRef = useRef(-1);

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

  const postToWorker = useCallback((type, payload = {}) => {
    const worker = workerRef.current;
    if (!worker) return false;
    worker.postMessage({ type, payload });
    return true;
  }, []);

  const updateHudSnapshot = useCallback((force = false) => {
    const now = performance.now();
    if (!force && now - lastHudUpdateRef.current < 120) return;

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
  }, []);

  const setSelectedSiteInfo = useCallback(
    (info, notify = false) => {
      selectedSiteSnapshotRef.current = info;
      setSelectedSite(info);
      if (notify && info) onSiteSelect?.(info);
    },
    [onSiteSelect]
  );

  const ensureGpuTextureState = useCallback((gl, width, height) => {
    const isWebGL2 = isWebGL2Ref.current;
    const heatKind = hasFloatTextureRef.current ? 'float' : 'u8';
    const u8Spec = makeTextureSpec(gl, isWebGL2, 'u8');
    const heatSpec = makeTextureSpec(gl, isWebGL2, heatKind);

    ensureTextureRecord(gl, occupancyTexRef, u8Spec, width, height);
    ensureTextureRecord(gl, backboneTexRef, u8Spec, width, height);
    ensureTextureRecord(gl, siteTypeTexRef, u8Spec, width, height);
    ensureTextureRecord(gl, siteFlagsTexRef, u8Spec, width, height);
    ensureTextureRecord(gl, heatmapTexRef, heatSpec, width, height);

    textureSizeRef.current = { width, height };
  }, []);

  const encodeHeatmapToBytes = useCallback((heatmap, maxHeat) => {
    if (!heatmap || heatmap.length === 0) return null;
    if (
      !heatmapEncodeBufferRef.current ||
      heatmapEncodeBufferRef.current.length !== heatmap.length
    ) {
      heatmapEncodeBufferRef.current = new Uint8Array(heatmap.length);
    }

    const out = heatmapEncodeBufferRef.current;

    if (!Number.isFinite(maxHeat) || maxHeat <= 0) {
      out.fill(0);
      return out;
    }

    const inv = 1 / maxHeat;
    for (let i = 0; i < heatmap.length; i++) {
      const v = heatmap[i] * inv;
      out[i] = Math.max(0, Math.min(255, Math.round(v * 255)));
    }
    return out;
  }, []);

  const uploadStaticTextures = useCallback((gl, shadow) => {
    if (!gl || !shadow?.meta) return;

    const { width, height, numSites } = shadow.meta;
    ensureGpuTextureState(gl, width, height);

    const siteType = shadow.siteType || new Uint8Array(numSites);
    const siteFlags = shadow.siteFlags || new Uint8Array(numSites);

    const u8Spec = makeTextureSpec(gl, isWebGL2Ref.current, 'u8');

    uploadTexture2D(gl, occupancyTexRef.current.texture, u8Spec, width, height, shadow.occupancy || new Uint8Array(numSites));
    uploadTexture2D(gl, backboneTexRef.current.texture, u8Spec, width, height, backboneMaskRef.current || new Uint8Array(numSites));
    uploadTexture2D(gl, siteTypeTexRef.current.texture, u8Spec, width, height, siteType);
    uploadTexture2D(gl, siteFlagsTexRef.current.texture, u8Spec, width, height, siteFlags);

    staticTexturesDirtyRef.current = false;
  }, [ensureGpuTextureState]);

  const uploadDynamicTextures = useCallback((gl, shadow, occupancy, heatmap, backboneMask) => {
    if (!gl || !shadow?.meta || !occupancy || !heatmap) return;

    const { width, height } = shadow.meta;
    ensureGpuTextureState(gl, width, height);

    const u8Spec = makeTextureSpec(gl, isWebGL2Ref.current, 'u8');
    const heatSpec = makeTextureSpec(
      gl,
      isWebGL2Ref.current,
      hasFloatTextureRef.current ? 'float' : 'u8'
    );

    uploadTexture2D(gl, occupancyTexRef.current.texture, u8Spec, width, height, occupancy);

    if (hasFloatTextureRef.current) {
      uploadTexture2D(gl, heatmapTexRef.current.texture, heatSpec, width, height, heatmap);
    } else {
      const encoded = encodeHeatmapToBytes(heatmap, heatmapMaxRef.current);
      uploadTexture2D(gl, heatmapTexRef.current.texture, heatSpec, width, height, encoded);
    }

    uploadTexture2D(
      gl,
      backboneTexRef.current.texture,
      u8Spec,
      width,
      height,
      backboneMask || new Uint8Array(width * height)
    );

    dynamicTexturesDirtyRef.current = false;
  }, [encodeHeatmapToBytes, ensureGpuTextureState]);

  const computeBackboneIfNeeded = useCallback((force = false) => {
    const shadow = shadowStateRef.current;
    const occ = occupancyRef.current;
    if (!shadow || !occ) return backboneStatsRef.current;

    const now = performance.now();
    if (
      !force &&
      !backboneDirtyRef.current &&
      now - lastBackboneComputeRef.current < 250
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
      occ,
      backboneVisitedRef.current,
      backboneQueueRef.current,
      backboneMaskRef.current,
      0.05
    );

    backboneStatsRef.current = stats;
    backboneDirtyRef.current = false;
    lastBackboneComputeRef.current = now;
    dynamicTexturesDirtyRef.current = true;
    return stats;
  }, []);

  const syncShadowFromSnapshot = useCallback(
    (snapshot) => {
      if (!snapshot?.meta) return;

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
        staticTexturesDirtyRef.current = true;
        dynamicTexturesDirtyRef.current = true;

        return restored;
      } catch (err) {
        errorRef.current = err?.message || 'Failed to hydrate local snapshot';
        onError?.(errorRef.current);
        return null;
      }
    },
    [onError]
  );

  const syncSnapshotFromFrame = useCallback(
    (payload = {}) => {
      const mode = payload.mode || modeRef.current || 'clone';
      modeRef.current = mode;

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
      } else if (occupancyChanged) {
        backboneDirtyRef.current = true;
      }

      if (
        payload.frameId !== lastHeatmapFrameRef.current &&
        heatmapRef.current
      ) {
        let max = 0;
        const hm = heatmapRef.current;
        for (let i = 0; i < hm.length; i++) {
          if (hm[i] > max) max = hm[i];
        }
        heatmapMaxRef.current = max;
        lastHeatmapFrameRef.current = payload.frameId;
        dynamicTexturesDirtyRef.current = true;
      }

      if (occupancyRef.current) {
        const occ = occupancyRef.current;
        if (
          !prevOccupancyRef.current ||
          prevOccupancyRef.current.length !== occ.length
        ) {
          prevOccupancyRef.current = new Int8Array(occ.length);
        }

        const prev = prevOccupancyRef.current;
        const flashes = flashesRef.current;
        const now = performance.now();

        let changed = false;
        for (let i = 0; i < occ.length; i++) {
          if (prev[i] !== occ[i]) {
            changed = true;
            flashes.push({
              siteIndex: i,
              from: prev[i],
              to: occ[i],
              t: now,
            });
          }
        }

        if (changed || occupancyChanged) backboneDirtyRef.current = true;
        prev.set(occ);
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

      onFrame?.(snapshot);
      updateHudSnapshot(false);
    },
    [onDiagnostics, onFrame, updateHudSnapshot]
  );

  const buildSelectedSiteInfo = useCallback((siteIndex) => {
    const shadow = shadowStateRef.current;
    const occupancy = occupancyRef.current;
    const heatmap = heatmapRef.current;
    const meta = frameMetaRef.current || shadow?.meta || null;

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
  }, []);

  const buildCsv = useCallback(() => {
    const shadow = shadowStateRef.current;
    const meta = frameMetaRef.current || shadow?.meta;
    const occupancy = occupancyRef.current || shadow?.occupancy;
    const heatmap = heatmapRef.current || shadow?.heatmap;
    if (!shadow || !meta || !occupancy) return '';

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

    for (let i = 0; i < meta.numSites; i++) {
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
  }, [computeBackboneIfNeeded, title]);

  const saveSnapshot = useCallback(
    (options = {}) => {
      return new Promise((resolve, reject) => {
        if (!workerRef.current) {
          reject(new Error('Worker not ready'));
          return;
        }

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
  );

  const loadSnapshot = useCallback(
    (snapshot) => {
      return new Promise((resolve, reject) => {
        if (!workerRef.current) {
          reject(new Error('Worker not ready'));
          return;
        }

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
  );

  const getSnapshot = useCallback(async () => {
    if (!workerRef.current) return frameSnapshotRef.current;
    postToWorker('GET_STATE');
    return frameSnapshotRef.current;
  }, [postToWorker]);

  const exportSnapshot = useCallback(async () => {
    const snap = await saveSnapshot({
      mode: 'light',
      includeStatic: false,
      includeDerived: false,
      includePhysics: true,
      includeHash: true,
    });

    if (!snap) return;
    const text = JSON.stringify(snap, null, 2);
    const name = `llzo_snapshot_${snap.meta?.runId || 'run'}_${snap.meta?.stepCount ?? 0}.json`;
    downloadText(text, name);
  }, [saveSnapshot]);

  const exportCsv = useCallback(() => {
    const csv = buildCsv();
    if (!csv) return;
    const name = `llzo_transport_${frameSnapshotRef.current?.frameId ?? 0}.csv`;
    downloadText(csv, name);
  }, [buildCsv]);

  const exportPng = useCallback(async () => {
    const glCanvas = glCanvasRef.current;
    const overlayCanvas = overlayCanvasRef.current;
    if (!glCanvas || !overlayCanvas) return;
    const blob = await drawCompositePng(glCanvas, overlayCanvas);
    if (!blob) return;
    const name = `llzo_transport_${frameSnapshotRef.current?.frameId ?? 0}.png`;
    downloadBlob(blob, name);
  }, []);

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
      if (!shadowStateRef.current) return;

      const clean = {};

      if (Number.isFinite(patch.temperature)) {
        clean.temperature = patch.temperature;
        shadowStateRef.current.meta.temperature = patch.temperature;
      }

      if (Number.isFinite(patch.burnInSteps)) {
        clean.burnInSteps = clampInt(patch.burnInSteps, 0, 100000000, 5000);
      }

      if (patch.calibration && isPlainObject(patch.calibration)) {
        clean.calibration = cloneCalibration(patch.calibration);
        rebuildDerivedFields(shadowStateRef.current, clean.calibration);
      }

      postToWorker('UPDATE_PARAMS', clean);
      updateHudSnapshot(true);
    },
    [postToWorker, updateHudSnapshot]
  );

  const resetSimulation = useCallback(
    (patch = {}) => {
      const next = {
        ...workerConfig,
        ...patch,
      };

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
      staticTexturesDirtyRef.current = true;
      dynamicTexturesDirtyRef.current = true;

      pendingStartRef.current = controlledMode ? false : Boolean(autoStart);
      postToWorker('RESET', sanitized);
      updateHudSnapshot(true);
    },
    [autoStart, controlledMode, postToWorker, updateHudSnapshot, workerConfig]
  );

  const setDebugMode = useCallback(
    (enabled) => {
      postToWorker('DEBUG', { enabled: Boolean(enabled) });
    },
    [postToWorker]
  );

  const handleCanvasMove = useCallback((event) => {
    const canvas = overlayCanvasRef.current;
    const shadow = shadowStateRef.current;
    if (!canvas || !shadow) return;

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
  }, []);

  const handleCanvasLeave = useCallback(() => {
    hoverSiteRef.current = -1;
  }, []);

  const handleCanvasClick = useCallback(
    (event) => {
      const canvas = overlayCanvasRef.current;
      const shadow = shadowStateRef.current;
      if (!canvas || !shadow) return;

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

    const glCanvas = glCanvasRef.current;
    const overlayCanvas = overlayCanvasRef.current;

    if (!glCanvas || !overlayCanvas) {
      errorRef.current = 'Canvas elements are unavailable';
      updateHudSnapshot(true);
      onError?.(errorRef.current);
      return undefined;
    }

    let gl = null;
    try {
      gl = glCanvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false })
        || glCanvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false });
    } catch (err) {
      gl = null;
    }

    if (!gl) {
      errorRef.current = 'WebGL is not available in this browser or device.';
      updateHudSnapshot(true);
      onError?.(errorRef.current);
      return undefined;
    }

    glRef.current = gl;
    isWebGL2Ref.current = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    hasFloatTextureRef.current = Boolean(
      isWebGL2Ref.current ||
        gl.getExtension('OES_texture_float')
    );

    const extShader = gl.getExtension('OES_standard_derivatives');
    void extShader;

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);

    const vertexShader = createShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragmentShader = createShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    const program = createProgram(gl, vertexShader, fragmentShader);
    programRef.current = program;
    gl.useProgram(program);

    const quadBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([
        -1, -1,
         1, -1,
        -1,  1,
         1,  1,
      ]),
      gl.STATIC_DRAW
    );

    const attribLocations = {
      a_position: gl.getAttribLocation(program, 'a_position'),
    };

    gl.enableVertexAttribArray(attribLocations.a_position);
    gl.vertexAttribPointer(attribLocations.a_position, 2, gl.FLOAT, false, 0, 0);
    attribLocationsRef.current = attribLocations;

    uniformLocationsRef.current = {
      u_occupancy: gl.getUniformLocation(program, 'u_occupancy'),
      u_heatmap: gl.getUniformLocation(program, 'u_heatmap'),
      u_backbone: gl.getUniformLocation(program, 'u_backbone'),
      u_siteType: gl.getUniformLocation(program, 'u_siteType'),
      u_siteFlags: gl.getUniformLocation(program, 'u_siteFlags'),
      u_cols: gl.getUniformLocation(program, 'u_cols'),
      u_rows: gl.getUniformLocation(program, 'u_rows'),
      u_heatMax: gl.getUniformLocation(program, 'u_heatMax'),
      u_heatmapNormalized: gl.getUniformLocation(program, 'u_heatmapNormalized'),
      u_showHeatmap: gl.getUniformLocation(program, 'u_showHeatmap'),
      u_showGrid: gl.getUniformLocation(program, 'u_showGrid'),
      u_showIons: gl.getUniformLocation(program, 'u_showIons'),
      u_showVacancies: gl.getUniformLocation(program, 'u_showVacancies'),
      u_showDopants: gl.getUniformLocation(program, 'u_showDopants'),
      u_showTraps: gl.getUniformLocation(program, 'u_showTraps'),
      u_showClusters: gl.getUniformLocation(program, 'u_showClusters'),
      u_showBackbone: gl.getUniformLocation(program, 'u_showBackbone'),
      u_flagTrap: gl.getUniformLocation(program, 'u_flagTrap'),
      u_flagCluster: gl.getUniformLocation(program, 'u_flagCluster'),
      u_hoverIndex: gl.getUniformLocation(program, 'u_hoverIndex'),
      u_selectedIndex: gl.getUniformLocation(program, 'u_selectedIndex'),
      u_gridOriginPx: gl.getUniformLocation(program, 'u_gridOriginPx'),
      u_gridSizePx: gl.getUniformLocation(program, 'u_gridSizePx'),
      u_cellSizePx: gl.getUniformLocation(program, 'u_cellSizePx'),
    };

    ensureGpuTextureState(gl, shadow.meta.width, shadow.meta.height);
    staticTexturesDirtyRef.current = true;
    dynamicTexturesDirtyRef.current = true;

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

          staticTexturesDirtyRef.current = true;
          dynamicTexturesDirtyRef.current = true;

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

          staticTexturesDirtyRef.current = true;
          dynamicTexturesDirtyRef.current = true;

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
            dynamicTexturesDirtyRef.current = true;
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
            backboneStatsRef.current =
              payload.diagnostics?.connectivity || backboneStatsRef.current;
          }
          staticTexturesDirtyRef.current = true;
          dynamicTexturesDirtyRef.current = true;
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

    const renderOverlay = (ctx, cssWidth, cssHeight, dpr) => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssWidth, cssHeight);

      const overlay = overlayStateRef.current;
      const shadow = shadowStateRef.current;
      const meta = frameMetaRef.current || shadow?.meta || null;
      if (!meta) return;

      const layout = layoutRef.current;
      const { cellSize, offsetX, offsetY } = layout;
      const cols = meta.width;

      if (overlay.flashes && flashesRef.current.length > 0) {
        const now = performance.now();
        const keep = [];

        for (let i = 0; i < flashesRef.current.length; i++) {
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

      if (overlay.labels && selectedSiteSnapshotRef.current) {
        const selected = selectedSiteSnapshotRef.current;
        ctx.fillStyle = 'rgba(5, 10, 18, 0.65)';
        ctx.fillRect(16, 16, 260, 92);

        ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
        ctx.font = '600 12px ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
        ctx.fillText(`Selected site: ${selected.index}`, 28, 38);
        ctx.font = '12px ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
        ctx.fillText(`Type: ${selected.siteType} | ${selected.occupancy}`, 28, 56);
        ctx.fillText(`Barrier: ${formatNumber(selected.energyBarrier, 3)} eV`, 28, 74);
        ctx.fillText(
          `Mobility: ${formatNumber(selected.mobilityField, 3)} | Heat: ${formatNumber(selected.heatmap, 2)}`,
          28,
          92
        );
      }
    };

    const animate = () => {
      const gl = glRef.current;
      const glCanvas = glCanvasRef.current;
      const overlayCanvas = overlayCanvasRef.current;
      const overlayCtx = overlayCanvas?.getContext('2d', { alpha: true, desynchronized: true });
      const shadowNow = shadowStateRef.current;

      if (gl && glCanvas && overlayCanvas && shadowNow) {
        const container = wrapperRef.current;
        if (container) {
          const rect = container.getBoundingClientRect();
          const dpr = Math.max(1, window.devicePixelRatio || 1);
          const cssWidth = Math.max(1, Math.floor(rect.width));
          const cssHeight = Math.max(1, Math.floor(rect.height));

          const canvasAreaWidth = glCanvas.width;
          const canvasAreaHeight = glCanvas.height;

          if (
            resizeCanvasToDisplaySize(glCanvas, cssWidth, cssHeight, dpr) ||
            resizeCanvasToDisplaySize(overlayCanvas, cssWidth, cssHeight, dpr) ||
            canvasAreaWidth !== glCanvas.width ||
            canvasAreaHeight !== glCanvas.height
          ) {
            const meta = frameMetaRef.current || shadowNow.meta;
            if (meta) {
              layoutRef.current = getGridLayout(cssWidth, cssHeight, meta.width, meta.height);
            }
          }

          const meta = frameMetaRef.current || shadowNow.meta;
          if (meta) {
            const overlay = overlayStateRef.current;
            const occ = occupancyRef.current || shadowNow.occupancy;
            const heat = heatmapRef.current || shadowNow.heatmap;

            if (
              textureSizeRef.current.width !== meta.width ||
              textureSizeRef.current.height !== meta.height
            ) {
              ensureGpuTextureState(gl, meta.width, meta.height);
              staticTexturesDirtyRef.current = true;
              dynamicTexturesDirtyRef.current = true;
            }

            if (staticTexturesDirtyRef.current) {
              uploadStaticTextures(gl, shadowNow);
            }

            if (dynamicTexturesDirtyRef.current) {
              const backboneMask = overlay.backbone
                ? (computeBackboneIfNeeded() ? backboneMaskRef.current : backboneMaskRef.current)
                : backboneMaskRef.current;
              uploadDynamicTextures(gl, shadowNow, occ, heat, backboneMask);
            }

            gl.viewport(0, 0, glCanvas.width, glCanvas.height);
            gl.clearColor(0.03, 0.067, 0.113, 1.0);
            gl.clear(gl.COLOR_BUFFER_BIT);

            gl.useProgram(programRef.current);

            const uniforms = uniformLocationsRef.current;
            const layout = layoutRef.current;

            gl.uniform1f(uniforms.u_cols, meta.width);
            gl.uniform1f(uniforms.u_rows, meta.height);
            gl.uniform1f(uniforms.u_heatMax, Math.max(0, heatmapMaxRef.current || 0));
            gl.uniform1f(uniforms.u_heatmapNormalized, hasFloatTextureRef.current ? 0.0 : 1.0);

            gl.uniform1f(uniforms.u_showHeatmap, overlay.heatmap ? 1.0 : 0.0);
            gl.uniform1f(uniforms.u_showGrid, overlay.grid ? 1.0 : 0.0);
            gl.uniform1f(uniforms.u_showIons, overlay.ions ? 1.0 : 0.0);
            gl.uniform1f(uniforms.u_showVacancies, overlay.vacancies ? 1.0 : 0.0);
            gl.uniform1f(uniforms.u_showDopants, overlay.dopants ? 1.0 : 0.0);
            gl.uniform1f(uniforms.u_showTraps, overlay.traps ? 1.0 : 0.0);
            gl.uniform1f(uniforms.u_showClusters, overlay.clusters ? 1.0 : 0.0);
            gl.uniform1f(uniforms.u_showBackbone, overlay.backbone ? 1.0 : 0.0);

            gl.uniform1f(uniforms.u_flagTrap, SITE_FLAGS.ASSOCIATION_TRAP || 2.0);
            gl.uniform1f(uniforms.u_flagCluster, SITE_FLAGS.CLUSTER || 4.0);

            gl.uniform1f(uniforms.u_hoverIndex, hoverSiteRef.current);
            gl.uniform1f(uniforms.u_selectedIndex, selectedSiteRef.current);

            gl.uniform2f(uniforms.u_gridOriginPx, layout.offsetX, layout.offsetY);
            gl.uniform2f(uniforms.u_gridSizePx, layout.gridWidth, layout.gridHeight);
            gl.uniform2f(uniforms.u_cellSizePx, layout.cellSize, layout.cellSize);

            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, occupancyTexRef.current.texture);
            gl.uniform1i(uniforms.u_occupancy, 0);

            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, heatmapTexRef.current.texture);
            gl.uniform1i(uniforms.u_heatmap, 1);

            gl.activeTexture(gl.TEXTURE2);
            gl.bindTexture(gl.TEXTURE_2D, backboneTexRef.current.texture);
            gl.uniform1i(uniforms.u_backbone, 2);

            gl.activeTexture(gl.TEXTURE3);
            gl.bindTexture(gl.TEXTURE_2D, siteTypeTexRef.current.texture);
            gl.uniform1i(uniforms.u_siteType, 3);

            gl.activeTexture(gl.TEXTURE4);
            gl.bindTexture(gl.TEXTURE_2D, siteFlagsTexRef.current.texture);
            gl.uniform1i(uniforms.u_siteFlags, 4);

            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

            if (overlayCtx) {
              renderOverlay(overlayCtx, cssWidth, cssHeight, dpr);
            }
          }
        }
      }

      animationRef.current = requestAnimationFrame(animate);
    };

    animationRef.current = requestAnimationFrame(animate);

    if (wrapperRef.current && typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => {
        const glCanvasNow = glCanvasRef.current;
        const overlayCanvasNow = overlayCanvasRef.current;
        const containerNow = wrapperRef.current;
        if (!glCanvasNow || !overlayCanvasNow || !containerNow) return;

        const rect = containerNow.getBoundingClientRect();
        const dpr = Math.max(1, window.devicePixelRatio || 1);
        const cssWidth = Math.max(1, Math.floor(rect.width));
        const cssHeight = Math.max(1, Math.floor(rect.height));

        resizeCanvasToDisplaySize(glCanvasNow, cssWidth, cssHeight, dpr);
        resizeCanvasToDisplaySize(overlayCanvasNow, cssWidth, cssHeight, dpr);

        const meta = frameMetaRef.current || shadowStateRef.current?.meta;
        if (meta) {
          layoutRef.current = getGridLayout(cssWidth, cssHeight, meta.width, meta.height);
        }
      });
      observer.observe(wrapperRef.current);
      resizeObserverRef.current = observer;
    }

    return () => {
      runningRef.current = false;
      pendingStartRef.current = false;

      if (animationRef.current) cancelAnimationFrame(animationRef.current);

      if (resizeObserverRef.current) {
        resizeObserverRef.current.disconnect();
        resizeObserverRef.current = null;
      }

      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }

      if (glRef.current) {
        const glCurrent = glRef.current;
        const textures = [
          occupancyTexRef.current?.texture,
          heatmapTexRef.current?.texture,
          backboneTexRef.current?.texture,
          siteTypeTexRef.current?.texture,
          siteFlagsTexRef.current?.texture,
        ];
        textures.forEach((tex) => {
          if (tex) glCurrent.deleteTexture(tex);
        });
      }

      glRef.current = null;
      programRef.current = null;
      uniformLocationsRef.current = null;
      attribLocationsRef.current = null;
    };
  }, [
    autoStart,
    controlledMode,
    computeBackboneIfNeeded,
    ensureGpuTextureState,
    onDiagnostics,
    onError,
    onFrame,
    onReady,
    title,
    updateHudSnapshot,
    uploadDynamicTextures,
    uploadStaticTextures,
    workerConfig,
    workerUrlResolved,
    syncSnapshotFromFrame,
    syncShadowFromSnapshot,
  ]);

  const meta = hud.meta || currentMeta || shadowStateRef.current?.meta || null;
  const stats = hud.stats || statsRef.current || null;

  const snapshotSave = useCallback(async () => {
    const snapshot = await saveSnapshot({
      mode: 'light',
      includeStatic: false,
      includeDerived: false,
      includePhysics: true,
      includeHash: true,
    });
    if (snapshot) onSnapshot?.({ action: 'save', snapshot });
    return snapshot;
  }, [onSnapshot, saveSnapshot]);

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
        <div style={{ marginBottom: 14, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <div style={{ fontSize: 22, fontWeight: 800, letterSpacing: 0.2 }}>{title}</div>
            <div style={{ fontSize: 13, color: 'rgba(232,238,249,0.72)', marginTop: 4 }}>
              Live lattice transport, traps, clusters, and pathway connectivity
            </div>
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <span style={chipStyle}>Phase: {hud.phaseText}</span>
            <span style={chipStyle}>Mode: {hud.mode}</span>
            <span style={chipStyle}>Ready: {hud.ready ? 'Yes' : 'No'}</span>
            <span style={chipStyle}>Running: {hud.running ? 'Yes' : 'No'}</span>
            {controlledMode && <span style={chipStyle}>Controlled</span>}
          </div>
        </div>
      )}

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
            ref={glCanvasRef}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              display: 'block',
              pointerEvents: 'none',
              background: '#08111d',
            }}
          />
          <canvas
            ref={overlayCanvasRef}
            onMouseMove={handleCanvasMove}
            onMouseLeave={handleCanvasLeave}
            onClick={handleCanvasClick}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              display: 'block',
              cursor: 'crosshair',
              background: 'transparent',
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
                      <hr
                        style={{
                          border: 0,
                          borderTop: '1px solid rgba(255,255,255,0.08)',
                          margin: '8px 0',
                        }}
                      />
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
  );
});

TransportMicroscopeGL.displayName = 'TransportMicroscopeGL';

export default TransportMicroscopeGL;