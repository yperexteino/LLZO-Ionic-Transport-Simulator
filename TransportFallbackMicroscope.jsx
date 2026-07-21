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
  createSnapshot,
  getRuntimeRng,
  restoreLatticeState,
  SITE_FLAGS,
  SITE_TYPE,
  updateHeatmap,
  updatePhase,
  validateLatticeState,
} from '../../engine/transport/latticeState';

function clampNumber(value, min, max, fallback = min) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function formatNumber(value, digits = 3) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toFixed(digits);
}

function phaseLabel(phase) {
  return phase === 1 ? 'Production' : 'Burn-in';
}

function sanitizeFallbackConfig(config = {}) {
  return {
    width: Math.max(8, Math.floor(Number(config.width) || 48)),
    height: Math.max(8, Math.floor(Number(config.height) || 48)),
    seed: Number.isFinite(config.seed) ? config.seed >>> 0 : 12345,
    temperature: Number.isFinite(config.temperature) ? config.temperature : 300,
    doping: Number.isFinite(config.doping) ? config.doping : 0.03,
    calibration: config.calibration && typeof config.calibration === 'object'
      ? { ...config.calibration }
      : undefined,
    speedMultiplier: clampNumber(config.speedMultiplier ?? 1, 0.25, 24, 1),
    burnInSteps: Math.max(0, Math.floor(Number(config.burnInSteps) || 5000)),
    stepsPerTick: Math.max(1, Math.floor(Number(config.stepsPerTick) || 200)),
    frameIntervalMs: Math.max(8, Math.floor(Number(config.frameIntervalMs) || 16)),
  };
}

function buildSiteInfo(state, siteIndex) {
  if (!state || siteIndex < 0 || siteIndex >= state.meta.numSites) return null;

  const flags = [];
  if (state.siteFlags[siteIndex] & SITE_FLAGS.DOPANT) flags.push('Dopant');
  if (state.siteFlags[siteIndex] & SITE_FLAGS.ASSOCIATION_TRAP) flags.push('Association trap');
  if (state.siteFlags[siteIndex] & SITE_FLAGS.CLUSTER) flags.push('Cluster');
  if (state.siteFlags[siteIndex] & SITE_FLAGS.BOUNDARY) flags.push('Boundary');
  if (flags.length === 0) flags.push('Normal');

  return {
    index: siteIndex,
    x: siteIndex % state.meta.width,
    y: Math.floor(siteIndex / state.meta.width),
    siteType: state.siteType[siteIndex] === SITE_TYPE.DOPANT ? 'F dopant' : 'Normal',
    occupancy: state.occupancy[siteIndex],
    flags,
    energyBarrier: state.energyBarrier[siteIndex],
    mobilityField: state.mobilityField[siteIndex],
    heatmap: state.heatmap[siteIndex],
    backbone: false,
  };
}

function computeConnectivity(state) {
  const total = state.meta.numSites;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const threshold = 0.05;
  let accessibleCount = 0;
  let componentCount = 0;
  let largestComponent = 0;

  const isAccessible = (index) =>
    state.siteType[index] !== SITE_TYPE.DOPANT &&
    state.occupancy[index] === 0 &&
    state.mobilityField[index] > threshold;

  for (let i = 0; i < total; i += 1) {
    if (isAccessible(i)) accessibleCount += 1;
  }

  for (let start = 0; start < total; start += 1) {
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
      const offset = node * 4;
      for (let n = 0; n < 4; n += 1) {
        const next = state.neighbors[offset + n];
        if (next < 0 || visited[next] || !isAccessible(next)) continue;
        visited[next] = 1;
        queue[tail++] = next;
      }
    }

    if (size > largestComponent) largestComponent = size;
  }

  return {
    accessibleCount,
    componentCount,
    largestComponent,
    largestComponentFraction: accessibleCount > 0 ? largestComponent / accessibleCount : 0,
  };
}

function computeDiagnostics(state) {
  const transport = state.physics?.transport || {};
  const connectivity = computeConnectivity(state);
  const validation = validateLatticeState(state);

  let barrierSum = 0;
  let mobilitySum = 0;
  let normalSites = 0;
  let vacancies = 0;
  let occupied = 0;

  for (let i = 0; i < state.meta.numSites; i += 1) {
    if (state.siteType[i] === SITE_TYPE.DOPANT) continue;
    normalSites += 1;
    barrierSum += state.energyBarrier[i];
    mobilitySum += state.mobilityField[i];
    if (state.occupancy[i] === 1) occupied += 1;
    else vacancies += 1;
  }

  const backboneFraction = connectivity.largestComponentFraction;
  const activityFactor = Math.max(0.15, backboneFraction * (transport.mobilityFactor ?? 1));

  return {
    frameId: state.meta.stepCount,
    stepCount: state.meta.stepCount,
    simulationTime: state.meta.simulationTime,
    msd: 0,
    theoreticalConductivity: transport.conductivity ?? 0,
    theoreticalDiffusion: transport.diffusion ?? 0,
    activationEnergy: transport.activationEnergy ?? 0,
    conductivityProxy: (transport.conductivity ?? 0) * activityFactor,
    diffusionProxy: (transport.diffusion ?? 0) * activityFactor,
    carrierFraction: normalSites > 0 ? occupied / normalSites : 0,
    activeIonFraction: backboneFraction,
    averageBarrier: normalSites > 0 ? barrierSum / normalSites : 0,
    averageMobility: normalSites > 0 ? mobilitySum / normalSites : 0,
    occupancyFraction: state.meta.numSites > 0 ? occupied / state.meta.numSites : 0,
    vacancyFraction: state.meta.numSites > 0 ? vacancies / state.meta.numSites : 0,
    connectivity,
    phase: state.meta.phase,
    validation,
  };
}

function chooseHopTarget(state, siteIndex, rng) {
  const offset = siteIndex * 4;
  const candidates = [];
  let total = 0;

  for (let i = 0; i < 4; i += 1) {
    const target = state.neighbors[offset + i];
    if (target < 0) continue;
    if (state.siteType[target] === SITE_TYPE.DOPANT) continue;
    if (state.occupancy[target] !== 0) continue;

    const barrier = Math.max(0.01, state.energyBarrier[target] + 0.35 * state.energyBarrier[siteIndex]);
    const mobility = Math.max(1e-6, state.mobilityField[siteIndex] * state.mobilityField[target]);
    const weight = mobility * Math.exp(-barrier / Math.max(1e-6, state.physics?.transport?.thermalEnergy ?? 0.025));

    candidates.push({ target, weight: Math.max(1e-6, weight) });
    total += Math.max(1e-6, weight);
  }

  if (candidates.length === 0) return -1;

  let pick = rng() * total;
  for (const candidate of candidates) {
    pick -= candidate.weight;
    if (pick <= 0) return candidate.target;
  }

  return candidates[candidates.length - 1].target;
}

function stepState(state, speedMultiplier = 1) {
  const rng = getRuntimeRng(state);
  if (!rng || state.meta.numIons <= 0) return false;

  const tries = Math.max(4, Math.floor(state.meta.numIons * 0.2));
  let moved = false;

  for (let attempt = 0; attempt < tries; attempt += 1) {
    const ionIdx = Math.floor(rng() * Math.max(1, state.meta.numIons));
    const currentSite = state.ionPositions[ionIdx];
    if (currentSite < 0) continue;

    const target = chooseHopTarget(state, currentSite, rng);
    if (target < 0) continue;

    state.occupancy[currentSite] = 0;
    state.ionIndex[currentSite] = -1;
    state.occupancy[target] = 1;
    state.ionIndex[target] = ionIdx;
    state.ionPositions[ionIdx] = target;
    updateHeatmap(state, target, 0.992);
    updateHeatmap(state, currentSite, 0.996);
    state.meta.simulationTime += 0.0005 * Math.max(0.1, speedMultiplier);
    state.meta.stepCount += 1;
    updatePhase(state);
    moved = true;
    break;
  }

  if (!moved) {
    state.meta.simulationTime += 0.0001 * Math.max(0.1, speedMultiplier);
    state.meta.stepCount += 1;
    updatePhase(state);
  }

  return moved;
}

const TransportFallbackMicroscope = forwardRef(function TransportFallbackMicroscope(
  {
    initialConfig = {},
    onFrame,
    onDiagnostics,
    onSnapshot,
    onError,
    onSiteSelect,
    title = 'LLZO Transport Microscope (Fallback)',
  },
  ref
) {
  const baseConfig = useMemo(
    () => sanitizeFallbackConfig(initialConfig),
    [initialConfig]
  );

  const canvasRef = useRef(null);
  const animationRef = useRef(0);
  const timerRef = useRef(0);
  const stateRef = useRef(createLatticeState(baseConfig));
  const runningRef = useRef(true);
  const speedRef = useRef(baseConfig.speedMultiplier || 1);
  const [diagnostics, setDiagnostics] = useState(() => computeDiagnostics(stateRef.current));
  const [selectedSite, setSelectedSite] = useState(null);
  const [, setRevision] = useState(0);
  const [runtimeState, setRuntimeState] = useState('ready');

  const rebuildState = useCallback((configPatch = {}) => {
    const nextConfig = sanitizeFallbackConfig({
      ...baseConfig,
      ...configPatch,
    });
    stateRef.current = createLatticeState(nextConfig);
    speedRef.current = nextConfig.speedMultiplier;
    return nextConfig;
  }, [baseConfig]);

  const publish = useCallback(() => {
    const nextDiagnostics = computeDiagnostics(stateRef.current);
    setDiagnostics(nextDiagnostics);
    setRevision((value) => value + 1);
    setRuntimeState(
      runningRef.current
        ? nextDiagnostics.phase === 1
          ? 'production'
          : 'burn-in'
        : 'paused'
    );
    onDiagnostics?.(nextDiagnostics);
    onFrame?.({
      frameId: nextDiagnostics.frameId,
      meta: { ...stateRef.current.meta },
      stats: nextDiagnostics,
      occupancy: stateRef.current.occupancy,
      heatmap: stateRef.current.heatmap,
      mode: 'fallback',
      runtimeState: runningRef.current ? 'running' : 'paused',
    });
  }, [onDiagnostics, onFrame]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const state = stateRef.current;
    if (!canvas || !state) return;

    const width = canvas.clientWidth || 960;
    const height = canvas.clientHeight || 640;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#08111d';
    ctx.fillRect(0, 0, width, height);

    const cols = state.meta.width;
    const rows = state.meta.height;
    const cell = Math.max(4, Math.floor(Math.min((width - 32) / cols, (height - 32) / rows)));
    const gridWidth = cell * cols;
    const gridHeight = cell * rows;
    const offsetX = Math.floor((width - gridWidth) / 2);
    const offsetY = Math.floor((height - gridHeight) / 2);

    for (let i = 0; i < state.meta.numSites; i += 1) {
      const x = i % cols;
      const y = Math.floor(i / cols);
      const cx = offsetX + x * cell + cell / 2;
      const cy = offsetY + y * cell + cell / 2;

      const heat = clampNumber(state.heatmap[i], 0, 5, 0) / 5;
      let fill = `rgba(56, 189, 248, ${0.08 + heat * 0.55})`;

      if (state.siteType[i] === SITE_TYPE.DOPANT) fill = 'rgba(244, 114, 182, 0.75)';
      else if (state.occupancy[i] === 1) fill = 'rgba(45, 212, 191, 0.9)';
      else if (state.siteFlags[i] & SITE_FLAGS.CLUSTER) fill = 'rgba(251, 191, 36, 0.65)';
      else if (state.siteFlags[i] & SITE_FLAGS.ASSOCIATION_TRAP) fill = 'rgba(248, 113, 113, 0.65)';

      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(2, cell * 0.18), 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
    }
  }, []);

  useEffect(() => {
    publish();
  }, [publish]);

  useEffect(() => {
    let cancelled = false;

    const loop = () => {
      if (cancelled) return;

      if (runningRef.current) {
        const targetSteps = Math.max(
          1,
          Math.floor((baseConfig.stepsPerTick || 120) * Math.max(0.25, speedRef.current))
        );
        const chunkSize = Math.min(24, targetSteps);

        for (let i = 0; i < targetSteps; i += chunkSize) {
          const batch = Math.min(chunkSize, targetSteps - i);
          for (let stepIndex = 0; stepIndex < batch; stepIndex += 1) {
            stepState(stateRef.current, speedRef.current);
          }
        }

        if (stateRef.current.meta.phase === 1) {
          setRuntimeState('production');
        } else {
          setRuntimeState('burn-in');
        }
        publish();
      } else {
        setRuntimeState('paused');
      }

      draw();
      timerRef.current = window.setTimeout(() => {
        animationRef.current = requestAnimationFrame(loop);
      }, baseConfig.frameIntervalMs || 16);
    };

    animationRef.current = requestAnimationFrame(loop);
    return () => {
      cancelled = true;
      if (timerRef.current) window.clearTimeout(timerRef.current);
      cancelAnimationFrame(animationRef.current);
    };
  }, [baseConfig.frameIntervalMs, baseConfig.stepsPerTick, draw, publish]);

  useEffect(() => {
    rebuildState(baseConfig);
    setSelectedSite(null);
    runningRef.current = true;
    publish();
  }, [baseConfig, publish, rebuildState]);

  const handleReset = useCallback(() => {
    try {
      rebuildState();
      runningRef.current = true;
      setSelectedSite(null);
      publish();
    } catch (error) {
      onError?.(error?.message || 'Fallback reset failed');
    }
  }, [onError, publish, rebuildState]);

  const handleSaveSnapshot = useCallback(async () => {
    const snapshot = createSnapshot(stateRef.current, {
      includePhysics: true,
      includeDerived: true,
    });
    onSnapshot?.({ action: 'save', snapshot });
    return snapshot;
  }, [onSnapshot]);

  const handleExportSnapshot = useCallback(async () => {
    const snapshot = await handleSaveSnapshot();
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `transport-fallback-${Date.now()}.json`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    return snapshot;
  }, [handleSaveSnapshot]);

  const handleLoadSnapshot = useCallback(async (snapshot) => {
    stateRef.current = restoreLatticeState(snapshot, {
      rebuildDerived: true,
      verifyChecksum: false,
    });
    runningRef.current = false;
    publish();
    onSnapshot?.({ action: 'load', snapshot });
    return snapshot;
  }, [onSnapshot, publish]);

  useImperativeHandle(ref, () => ({
    play: () => {
      runningRef.current = true;
      setRuntimeState('running');
      setRevision((value) => value + 1);
    },
    pause: () => {
      runningRef.current = false;
      setRuntimeState('paused');
      setRevision((value) => value + 1);
    },
    step: (count = 1) => {
      const steps = Math.max(1, Math.floor(Number(count) || 1));
      for (let i = 0; i < steps; i += 1) {
          stepState(stateRef.current, speedRef.current);
        }
      publish();
    },
    reset: handleReset,
    setSpeed: (nextSpeed) => {
      speedRef.current = clampNumber(nextSpeed, 0.25, 24, 1);
      setRevision((value) => value + 1);
    },
    updateParameters: (patch = {}) => {
      rebuildState({
        temperature: Number.isFinite(patch.temperature) ? patch.temperature : stateRef.current.meta.temperature,
        doping: Number.isFinite(patch.doping) ? patch.doping : stateRef.current.meta.doping,
        calibration: patch.calibration || baseConfig.calibration,
        speedMultiplier: Number.isFinite(patch.speedMultiplier) ? patch.speedMultiplier : speedRef.current,
        burnInSteps: Number.isFinite(patch.burnInSteps) ? patch.burnInSteps : baseConfig.burnInSteps,
        stepsPerTick: Number.isFinite(patch.stepsPerTick) ? patch.stepsPerTick : baseConfig.stepsPerTick,
      });
      publish();
    },
    saveSnapshot: handleSaveSnapshot,
    loadSnapshot: handleLoadSnapshot,
    exportSnapshot: handleExportSnapshot,
    exportCsv: async () => null,
    exportPng: async () => null,
    getSnapshot: () => createSnapshot(stateRef.current, { includePhysics: true, includeDerived: true }),
    getState: () => ({
      meta: { ...stateRef.current.meta },
      diagnostics: computeDiagnostics(stateRef.current),
      runtimeState,
      mode: 'fallback-main-thread',
    }),
    setDebugMode: () => {},
  }), [
    baseConfig.burnInSteps,
    baseConfig.calibration,
    baseConfig.stepsPerTick,
    handleExportSnapshot,
    handleLoadSnapshot,
    handleReset,
    handleSaveSnapshot,
    publish,
    rebuildState,
    runtimeState,
  ]);

  const meta = stateRef.current.meta;

  return (
    <div
      style={{
        width: '100%',
        minHeight: 720,
        background: 'radial-gradient(circle at top left, rgba(28, 58, 88, 0.35), rgba(7, 12, 20, 1) 55%)',
        borderRadius: 24,
        padding: 16,
        color: '#fff',
      }}
    >
      <div style={{ marginBottom: 14, display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontSize: 22, fontWeight: 800 }}>{title}</div>
          <div style={{ fontSize: 13, color: 'rgba(232,238,249,0.72)', marginTop: 4 }}>
            Main-thread deterministic fallback using the shared LLZO model.
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ padding: '8px 12px', borderRadius: 999, background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(255,255,255,0.08)' }}>
            Phase: {phaseLabel(meta.phase)}
          </span>
          <span style={{ padding: '8px 12px', borderRadius: 999, background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(255,255,255,0.08)' }}>
            Mode: fallback-main-thread
          </span>
          <span style={{ padding: '8px 12px', borderRadius: 999, background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(255,255,255,0.08)' }}>
            State: {runtimeState}
          </span>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 720px', minWidth: 320, minHeight: 640, borderRadius: 20, overflow: 'hidden', border: '1px solid rgba(255,255,255,0.08)', background: '#08111d' }}>
          <canvas
            ref={canvasRef}
            style={{ width: '100%', height: '100%', display: 'block', cursor: 'crosshair' }}
            onClick={(event) => {
              const rect = canvasRef.current?.getBoundingClientRect();
              if (!rect) return;
              const cols = meta.width;
              const rows = meta.height;
              const cell = Math.max(4, Math.floor(Math.min((rect.width - 32) / cols, (rect.height - 32) / rows)));
              const gridWidth = cell * cols;
              const gridHeight = cell * rows;
              const offsetX = Math.floor((rect.width - gridWidth) / 2);
              const offsetY = Math.floor((rect.height - gridHeight) / 2);
              const x = Math.floor((event.clientX - rect.left - offsetX) / cell);
              const y = Math.floor((event.clientY - rect.top - offsetY) / cell);
              if (x < 0 || y < 0 || x >= cols || y >= rows) return;
              const siteIndex = y * cols + x;
              const info = buildSiteInfo(stateRef.current, siteIndex);
              setSelectedSite(info);
              onSiteSelect?.(info);
            }}
          />
        </div>

        <div style={{ width: 340, minWidth: 300, display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ borderRadius: 16, background: 'rgba(8,17,29,0.82)', padding: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 10 }}>Fallback controls</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <button type="button" onClick={() => { runningRef.current = !runningRef.current; setRevision((v) => v + 1); }} style={buttonStyle}>
                {runningRef.current ? 'Pause' : 'Play'}
              </button>
              <button type="button" onClick={() => { stepState(stateRef.current, speedRef.current); publish(); }} style={buttonStyle}>Step 1</button>
              <button type="button" onClick={() => { for (let i = 0; i < 50; i += 1) stepState(stateRef.current, speedRef.current); publish(); }} style={buttonStyle}>Step 50</button>
              <button type="button" onClick={handleReset} style={buttonStyle}>Reset</button>
              <button type="button" onClick={handleSaveSnapshot} style={buttonStyle}>Save Snapshot</button>
              <button
                type="button"
                onClick={async () => {
                  const snapshot = await handleSaveSnapshot();
                  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
                  const url = URL.createObjectURL(blob);
                  const anchor = document.createElement('a');
                  anchor.href = url;
                  anchor.download = `transport-fallback-${Date.now()}.json`;
                  anchor.click();
                  URL.revokeObjectURL(url);
                }}
                style={buttonStyle}
              >
                Export JSON
              </button>
            </div>
            <div style={{ marginTop: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 6 }}>
                <span>Speed</span>
                <span>x{formatNumber(speedRef.current, 1)}</span>
              </div>
              <input
                type="range"
                min="0.25"
                max="24"
                step="0.25"
                defaultValue={speedRef.current}
                onChange={(event) => {
                  speedRef.current = Number(event.target.value);
                  setRevision((value) => value + 1);
                }}
                style={{ width: '100%' }}
              />
            </div>
          </div>

          <div style={{ borderRadius: 16, background: 'rgba(8,17,29,0.82)', padding: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 10 }}>Fallback diagnostics</div>
            <div style={{ display: 'grid', gap: 8, fontSize: 13 }}>
              <div>Temperature: <strong>{Math.round(meta.temperature)} K</strong></div>
              <div>Doping: <strong>{formatNumber(meta.doping * 100, 2)}%</strong></div>
              <div>Conductivity: <strong>{formatNumber(diagnostics.theoreticalConductivity, 6)}</strong></div>
              <div>Diffusion: <strong>{formatNumber(diagnostics.theoreticalDiffusion, 6)}</strong></div>
              <div>Activation energy: <strong>{formatNumber(diagnostics.activationEnergy, 4)} eV</strong></div>
              <div>Largest backbone: <strong>{formatNumber((diagnostics.connectivity?.largestComponentFraction ?? 0) * 100, 1)}%</strong></div>
            </div>
          </div>

          <div style={{ borderRadius: 16, background: 'rgba(8,17,29,0.82)', padding: 14, border: '1px solid rgba(255,255,255,0.08)' }}>
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 10 }}>Site inspector</div>
            {selectedSite ? (
              <div style={{ display: 'grid', gap: 8, fontSize: 13 }}>
                <div>Index: <strong>{selectedSite.index}</strong></div>
                <div>Position: <strong>({selectedSite.x}, {selectedSite.y})</strong></div>
                <div>Type: <strong>{selectedSite.siteType}</strong></div>
                <div>Flags: <strong>{selectedSite.flags.join(', ')}</strong></div>
                <div>Barrier: <strong>{formatNumber(selectedSite.energyBarrier, 4)}</strong></div>
                <div>Mobility: <strong>{formatNumber(selectedSite.mobilityField, 4)}</strong></div>
              </div>
            ) : (
              <div style={{ fontSize: 13, color: 'rgba(232,238,249,0.72)' }}>Click a site to inspect it.</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

const buttonStyle = {
  padding: '11px 12px',
  borderRadius: 12,
  border: '1px solid rgba(255,255,255,0.12)',
  background: 'rgba(15,23,42,0.9)',
  color: '#f8fafc',
  cursor: 'pointer',
  fontWeight: 700,
};

TransportFallbackMicroscope.displayName = 'TransportFallbackMicroscope';

export default TransportFallbackMicroscope;
