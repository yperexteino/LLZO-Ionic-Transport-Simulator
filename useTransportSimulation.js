import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

function createId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function safeStructuredClone(value) {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // fall through
    }
  }

  if (!isObjectLike(value)) return value;

  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) {
      const copied = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
      return new DataView(copied);
    }
    return new value.constructor(value);
  }

  if (value instanceof ArrayBuffer) return value.slice(0);
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);

  if (Array.isArray(value)) {
    return value.map((item) => safeStructuredClone(item));
  }

  if (value instanceof Map) {
    const out = new Map();
    for (const [k, v] of value.entries()) out.set(safeStructuredClone(k), safeStructuredClone(v));
    return out;
  }

  if (value instanceof Set) {
    const out = new Set();
    for (const v of value.values()) out.add(safeStructuredClone(v));
    return out;
  }

  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = safeStructuredClone(value[key]);
  }
  return out;
}

function defaultSelectState(state) {
  return state;
}

function noop() {}

export default function useTransportSimulation(options = {}) {
  const {
    mode = 'auto',
    sessionKey = 'default',
    createEngine = null,
    worker = null,
    createWorker = null,
    initialState = null,
    initialParams = {},
    autoStart = false,
    fixedStepMs = 16.6667,
    maxStepsPerFrame = 5,
    speed: initialSpeed = 1,
    pauseWhenHidden = true,
    autoResumeWhenVisible = false,
    clonePublishedState = false,
    commandTimeoutMs = 10000,
    selectState = defaultSelectState,
    snapshotManager = null,
    snapshotSelector = null,
    snapshotEvery = 0,
    onFrame = noop,
    onState = noop,
    onError = noop,
    onSnapshot = noop,
    onReady = noop,
    onStop = noop,
  } = options;

  const modeRef = useRef(mode);
  const sessionKeyRef = useRef(sessionKey);
  const createEngineRef = useRef(createEngine);
  const createWorkerRef = useRef(createWorker);
  const externalWorkerRef = useRef(worker);
  const snapshotManagerRef = useRef(snapshotManager);
  const selectStateRef = useRef(selectState);
  const snapshotSelectorRef = useRef(snapshotSelector);
  const onFrameRef = useRef(onFrame);
  const onStateRef = useRef(onState);
  const onErrorRef = useRef(onError);
  const onSnapshotRef = useRef(onSnapshot);
  const onReadyRef = useRef(onReady);
  const onStopRef = useRef(onStop);

  const visibilitySettingsRef = useRef({ pauseWhenHidden, autoResumeWhenVisible });

  const initialConfigRef = useRef({
    initialState,
    initialParams,
    autoStart,
    fixedStepMs,
    maxStepsPerFrame,
    initialSpeed,
    clonePublishedState,
    snapshotEvery,
    commandTimeoutMs,
  });

  const mountedRef = useRef(false);
  const engineRef = useRef(null);
  const workerRef = useRef(null);
  const ownsWorkerRef = useRef(false);

  const rafRef = useRef(0);
  const lastTickRef = useRef(0);
  const accumulatorRef = useRef(0);

  const runningRef = useRef(false);
  const pausedRef = useRef(!autoStart);
  const speedRef = useRef(initialSpeed);
  const frameRef = useRef(0);
  const simTimeRef = useRef(0);
  const lagMsRef = useRef(0);

  const readyRef = useRef(false);
  const workerReadyRef = useRef(false);
  const errorRef = useRef(null);

  const latestRawStateRef = useRef(initialState);
  const latestPublishedStateRef = useRef(
    clonePublishedState ? safeStructuredClone(selectState(initialState)) : selectState(initialState),
  );

  const pendingCommandsRef = useRef(new Map());
  const visibilityWasRunningRef = useRef(false);

  const [view, setView] = useState(() => ({
    state: clonePublishedState ? safeStructuredClone(selectState(initialState)) : selectState(initialState),
    revision: 0,
    running: false,
    paused: !autoStart,
    ready: false,
    workerReady: false,
    mode,
    frame: 0,
    simTime: 0,
    speed: initialSpeed,
    lagMs: 0,
    error: null,
    lastSnapshotId: null,
  }));

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    sessionKeyRef.current = sessionKey;
  }, [sessionKey]);

  useEffect(() => {
    createEngineRef.current = createEngine;
  }, [createEngine]);

  useEffect(() => {
    createWorkerRef.current = createWorker;
  }, [createWorker]);

  useEffect(() => {
    externalWorkerRef.current = worker;
  }, [worker]);

  useEffect(() => {
    snapshotManagerRef.current = snapshotManager;
  }, [snapshotManager]);

  useEffect(() => {
    selectStateRef.current = selectState;
  }, [selectState]);

  useEffect(() => {
    snapshotSelectorRef.current = snapshotSelector;
  }, [snapshotSelector]);

  useEffect(() => {
    onFrameRef.current = onFrame;
  }, [onFrame]);

  useEffect(() => {
    onStateRef.current = onState;
  }, [onState]);

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  useEffect(() => {
    onSnapshotRef.current = onSnapshot;
  }, [onSnapshot]);

  useEffect(() => {
    onReadyRef.current = onReady;
  }, [onReady]);

  useEffect(() => {
    onStopRef.current = onStop;
  }, [onStop]);

  useEffect(() => {
    visibilitySettingsRef.current = { pauseWhenHidden, autoResumeWhenVisible };
  }, [pauseWhenHidden, autoResumeWhenVisible]);

  const reportError = useCallback((err) => {
    const normalized = err instanceof Error ? err : new Error(String(err?.message || err));
    errorRef.current = normalized;
    setView((prev) => ({ ...prev, error: normalized, revision: prev.revision + 1 }));
    try {
      onErrorRef.current?.(normalized);
    } catch {
      // ignore
    }
  }, []);

  const publishState = useCallback((rawState, extra = {}) => {
    latestRawStateRef.current = rawState;

    const selected = selectStateRef.current ? selectStateRef.current(rawState) : rawState;
    const published = clonePublishedState ? safeStructuredClone(selected) : selected;
    latestPublishedStateRef.current = published;

    setView((prev) => ({
      ...prev,
      state: published,
      revision: prev.revision + 1,
      running: runningRef.current,
      paused: pausedRef.current,
      ready: readyRef.current,
      workerReady: workerReadyRef.current,
      mode: modeRef.current,
      frame: frameRef.current,
      simTime: simTimeRef.current,
      speed: speedRef.current,
      lagMs: lagMsRef.current,
      error: extra.error === undefined ? prev.error : extra.error,
      lastSnapshotId: extra.lastSnapshotId === undefined ? prev.lastSnapshotId : extra.lastSnapshotId,
    }));

    try {
      onStateRef.current?.(published);
    } catch (err) {
      reportError(err);
    }
  }, [clonePublishedState, reportError]);

  const emitFrame = useCallback((reason = 'tick') => {
    const snapshot = {
      state: latestPublishedStateRef.current,
      frame: frameRef.current,
      simTime: simTimeRef.current,
      speed: speedRef.current,
      lagMs: lagMsRef.current,
      running: runningRef.current,
      paused: pausedRef.current,
      reason,
    };

    try {
      onFrameRef.current?.(snapshot);
    } catch (err) {
      reportError(err);
    }
  }, [reportError]);

  const rejectPendingCommands = useCallback((reason = 'Simulation disposed') => {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    for (const pending of pendingCommandsRef.current.values()) {
      try {
        pending.reject(error);
      } catch {
        // ignore
      }
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
    }
    pendingCommandsRef.current.clear();
  }, []);

  const postWorkerCommand = useCallback((type, payload = {}, timeoutMs = commandTimeoutMs) => {
    const w = workerRef.current;
    if (!w) return Promise.reject(new Error('Worker is not available'));

    const id = createId();

    return new Promise((resolve, reject) => {
      const timeoutId =
        Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => {
              if (!pendingCommandsRef.current.has(id)) return;
              pendingCommandsRef.current.delete(id);
              reject(new Error(`Worker command timed out: ${type}`));
            }, timeoutMs)
          : null;

      pendingCommandsRef.current.set(id, { resolve, reject, timeoutId, type });

      try {
        w.postMessage({ type, id, payload });
      } catch (err) {
        pendingCommandsRef.current.delete(id);
        if (timeoutId) clearTimeout(timeoutId);
        reject(err);
      }
    });
  }, [commandTimeoutMs]);

  const applyStateToLocalEngine = useCallback(async (nextState, meta = {}) => {
    const engine = engineRef.current;
    if (!engine) {
      publishState(nextState, meta);
      return nextState;
    }

    if (typeof engine.setState === 'function') {
      const result = engine.setState(nextState, meta);
      if (result && typeof result.then === 'function') await result;
    } else if (typeof engine.reset === 'function') {
      const result = engine.reset(nextState, meta);
      if (result && typeof result.then === 'function') await result;
    } else if ('state' in engine) {
      engine.state = nextState;
    }

    publishState(nextState, meta);
    return nextState;
  }, [publishState]);

  const applyState = useCallback(async (nextState, meta = {}) => {
    if (modeRef.current === 'worker') {
      await postWorkerCommand('setState', { state: nextState, meta });
      publishState(nextState, meta);
      return nextState;
    }
    return applyStateToLocalEngine(nextState, meta);
  }, [applyStateToLocalEngine, postWorkerCommand, publishState]);

  const getEngineState = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return latestRawStateRef.current;

    if (typeof engine.getState === 'function') return engine.getState();
    if ('state' in engine) return engine.state;
    return latestRawStateRef.current;
  }, []);

  const maybeAutoSnapshot = useCallback(async (reason = 'tick') => {
    const manager = snapshotManagerRef.current;
    const every = initialConfigRef.current.snapshotEvery;
    if (!manager || typeof manager.capture !== 'function') return null;
    if (!every || every <= 0) return null;
    if (frameRef.current === 0 || frameRef.current % every !== 0) return null;

    const raw = getEngineState();
    const snapshotState = snapshotSelectorRef.current ? snapshotSelectorRef.current(raw) : raw;

    const snapshot = manager.capture(snapshotState, {
      reason,
      frame: frameRef.current,
      simTime: simTimeRef.current,
      speed: speedRef.current,
      kind: 'auto',
    });

    try {
      onSnapshotRef.current?.(snapshot);
    } catch (err) {
      reportError(err);
    }

    if (snapshot?.id) {
      setView((prev) => ({
        ...prev,
        lastSnapshotId: snapshot.id,
        revision: prev.revision + 1,
      }));
    }

    return snapshot;
  }, [getEngineState, reportError]);

  const captureSnapshot = useCallback(async (meta = {}) => {
    const manager = snapshotManagerRef.current;
    const raw = getEngineState();
    const snapshotState = snapshotSelectorRef.current ? snapshotSelectorRef.current(raw) : raw;

    const snapshotMeta = {
      ...meta,
      frame: frameRef.current,
      simTime: simTimeRef.current,
      speed: speedRef.current,
      kind: meta.kind || 'snapshot',
    };

    let snapshotResult = null;

    if (manager && typeof manager.capture === 'function') {
      snapshotResult = manager.capture(snapshotState, snapshotMeta);
    } else if (engineRef.current && typeof engineRef.current.captureSnapshot === 'function') {
      snapshotResult = await engineRef.current.captureSnapshot(snapshotMeta);
    }

    try {
      onSnapshotRef.current?.(snapshotResult);
    } catch (err) {
      reportError(err);
    }

    if (snapshotResult?.id) {
      setView((prev) => ({
        ...prev,
        lastSnapshotId: snapshotResult.id,
        revision: prev.revision + 1,
      }));
    }

    return snapshotResult;
  }, [getEngineState, reportError]);

  const stepLocalEngine = useCallback(async (deltaSeconds, reason = 'tick') => {
    const engine = engineRef.current;
    if (!engine) return;

    if (typeof engine.step === 'function') {
      const out = engine.step(deltaSeconds, {
        frame: frameRef.current,
        simTime: simTimeRef.current,
        speed: speedRef.current,
        reason,
      });
      if (out && typeof out.then === 'function') await out;
    }

    frameRef.current += 1;
    simTimeRef.current += deltaSeconds * 1000;

    const currentState = getEngineState();
    publishState(currentState);
    await maybeAutoSnapshot(reason);
    emitFrame(reason);
  }, [emitFrame, getEngineState, maybeAutoSnapshot, publishState]);

  const pause = useCallback(async () => {
    pausedRef.current = true;
    runningRef.current = false;
    lastTickRef.current = 0;
    accumulatorRef.current = 0;

    if (rafRef.current && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }

    if (modeRef.current === 'worker' && workerRef.current) {
      try {
        await postWorkerCommand('pause', {});
      } catch (err) {
        reportError(err);
      }
    }

    setView((prev) => ({
      ...prev,
      running: false,
      paused: true,
      revision: prev.revision + 1,
    }));

    try {
      onStopRef.current?.();
    } catch (err) {
      reportError(err);
    }
  }, [postWorkerCommand, reportError]);

  const startLoop = useCallback(() => {
    if (runningRef.current) return;

    runningRef.current = true;
    pausedRef.current = false;
    readyRef.current = true;

    setView((prev) => ({
      ...prev,
      running: true,
      paused: false,
      ready: true,
      revision: prev.revision + 1,
    }));

    const tick = async (ts) => {
      if (!runningRef.current) return;

      if (!lastTickRef.current) lastTickRef.current = ts;

      const elapsedMs = Math.max(0, ts - lastTickRef.current);
      lastTickRef.current = ts;

      const scaledElapsedMs = elapsedMs * speedRef.current;
      accumulatorRef.current += scaledElapsedMs;
      lagMsRef.current = accumulatorRef.current;

      const fixed = initialConfigRef.current.fixedStepMs;
      const maxSteps = Math.max(1, initialConfigRef.current.maxStepsPerFrame);

      let steps = 0;
      while (accumulatorRef.current >= fixed && steps < maxSteps && runningRef.current && !pausedRef.current) {
        accumulatorRef.current -= fixed;
        steps += 1;

        if (modeRef.current === 'worker') {
          try {
            await postWorkerCommand('step', {
              deltaSeconds: fixed / 1000,
              frame: frameRef.current,
              simTime: simTimeRef.current,
              speed: speedRef.current,
            });
          } catch (err) {
            reportError(err);
            await pause();
            break;
          }

          frameRef.current += 1;
          simTimeRef.current += fixed;
          publishState(latestRawStateRef.current);
          await maybeAutoSnapshot('tick');
          emitFrame('tick');
        } else {
          await stepLocalEngine(fixed / 1000, 'tick');
        }
      }

      if (runningRef.current && !pausedRef.current) {
        rafRef.current = requestAnimationFrame(tick);
      }

      setView((prev) => ({
        ...prev,
        lagMs: lagMsRef.current,
        revision: prev.revision + 1,
      }));
    };

    if (typeof requestAnimationFrame === 'function') {
      rafRef.current = requestAnimationFrame(tick);
    }
  }, [emitFrame, maybeAutoSnapshot, pause, postWorkerCommand, publishState, reportError, stepLocalEngine]);

  const resume = useCallback(async () => {
    pausedRef.current = false;

    if (modeRef.current === 'worker' && workerRef.current) {
      try {
        await postWorkerCommand('resume', {});
      } catch (err) {
        reportError(err);
      }
    }

    startLoop();
  }, [postWorkerCommand, reportError, startLoop]);

  const toggle = useCallback(async () => {
    if (runningRef.current && !pausedRef.current) {
      await pause();
    } else {
      await resume();
    }
  }, [pause, resume]);

  const reset = useCallback(async (nextState = initialConfigRef.current.initialState, meta = {}) => {
    frameRef.current = 0;
    simTimeRef.current = 0;
    accumulatorRef.current = 0;
    lagMsRef.current = 0;
    lastTickRef.current = 0;
    errorRef.current = null;

    if (modeRef.current === 'worker' && workerRef.current) {
      try {
        await postWorkerCommand('reset', {
          state: nextState,
          meta,
          params: initialConfigRef.current.initialParams,
        });
      } catch (err) {
        reportError(err);
      }
    } else if (engineRef.current) {
      if (typeof engineRef.current.reset === 'function') {
        const result = engineRef.current.reset(nextState, {
          ...meta,
          params: initialConfigRef.current.initialParams,
        });
        if (result && typeof result.then === 'function') await result;
      } else if (typeof engineRef.current.setState === 'function') {
        const result = engineRef.current.setState(nextState, {
          ...meta,
          params: initialConfigRef.current.initialParams,
        });
        if (result && typeof result.then === 'function') await result;
      } else if ('state' in engineRef.current) {
        engineRef.current.state = nextState;
      }
    }

    publishState(nextState, { ...meta, error: null, lastSnapshotId: null });

    setView((prev) => ({
      ...prev,
      frame: 0,
      simTime: 0,
      lagMs: 0,
      error: null,
      lastSnapshotId: null,
      revision: prev.revision + 1,
    }));

    if (initialConfigRef.current.autoStart) {
      pausedRef.current = false;
      runningRef.current = true;
      startLoop();
    } else {
      runningRef.current = false;
      pausedRef.current = true;
    }

    return nextState;
  }, [postWorkerCommand, publishState, reportError, startLoop]);

  const setSpeed = useCallback((nextSpeed) => {
    const safeSpeed = Number.isFinite(nextSpeed) ? nextSpeed : 1;
    speedRef.current = safeSpeed;
    setView((prev) => ({ ...prev, speed: safeSpeed, revision: prev.revision + 1 }));
    return safeSpeed;
  }, []);

  const setParams = useCallback(async (params = {}) => {
    if (modeRef.current === 'worker' && workerRef.current) {
      try {
        await postWorkerCommand('setParams', { params });
      } catch (err) {
        reportError(err);
      }
    } else if (engineRef.current) {
      if (typeof engineRef.current.setParams === 'function') {
        const result = engineRef.current.setParams(params);
        if (result && typeof result.then === 'function') await result;
      } else if (typeof engineRef.current.updateParams === 'function') {
        const result = engineRef.current.updateParams(params);
        if (result && typeof result.then === 'function') await result;
      } else {
        engineRef.current.params = {
          ...(engineRef.current.params || {}),
          ...params,
        };
      }
    }

    setView((prev) => ({ ...prev, revision: prev.revision + 1 }));
    return params;
  }, [postWorkerCommand, reportError]);

  const undo = useCallback(async () => {
    const manager = snapshotManagerRef.current;

    if (manager && typeof manager.undo === 'function') {
      const restoredState = manager.undo();
      if (restoredState == null) return null;
      await applyState(restoredState, { reason: 'undo' });
      return restoredState;
    }

    if (engineRef.current && typeof engineRef.current.undo === 'function') {
      const restoredState = engineRef.current.undo();
      if (restoredState && typeof restoredState.then === 'function') {
        const result = await restoredState;
        publishState(result, { reason: 'undo' });
        return result;
      }
      publishState(restoredState, { reason: 'undo' });
      return restoredState;
    }

    return null;
  }, [applyState, publishState]);

  const redo = useCallback(async () => {
    const manager = snapshotManagerRef.current;

    if (manager && typeof manager.redo === 'function') {
      const restoredState = manager.redo();
      if (restoredState == null) return null;
      await applyState(restoredState, { reason: 'redo' });
      return restoredState;
    }

    if (engineRef.current && typeof engineRef.current.redo === 'function') {
      const restoredState = engineRef.current.redo();
      if (restoredState && typeof restoredState.then === 'function') {
        const result = await restoredState;
        publishState(result, { reason: 'redo' });
        return result;
      }
      publishState(restoredState, { reason: 'redo' });
      return restoredState;
    }

    return null;
  }, [applyState, publishState]);

  const jumpToSnapshot = useCallback(async (snapshotOrId) => {
    const manager = snapshotManagerRef.current;

    if (manager && typeof manager.restore === 'function') {
      const restoredState = manager.restore(snapshotOrId);
      await applyState(restoredState, { reason: 'restore' });
      return restoredState;
    }

    if (engineRef.current && typeof engineRef.current.goToSnapshot === 'function') {
      const result = engineRef.current.goToSnapshot(snapshotOrId);
      const restoredState = result && typeof result.then === 'function' ? await result : result;
      publishState(restoredState, { reason: 'restore' });
      return restoredState;
    }

    return null;
  }, [applyState, publishState]);

  const step = useCallback(async (count = 1) => {
    const steps = Math.max(1, Math.floor(count));

    if (modeRef.current === 'worker' && workerRef.current) {
      const deltaSeconds = (initialConfigRef.current.fixedStepMs / 1000) * steps;
      try {
        await postWorkerCommand('step', {
          deltaSeconds,
          frame: frameRef.current,
          simTime: simTimeRef.current,
          speed: speedRef.current,
          steps,
          reason: 'manual',
        });
      } catch (err) {
        reportError(err);
      }
      return true;
    }

    for (let i = 0; i < steps; i += 1) {
      await stepLocalEngine(initialConfigRef.current.fixedStepMs / 1000, 'manual');
    }
    return true;
  }, [postWorkerCommand, reportError, stepLocalEngine]);

  const flushAndTerminateWorker = useCallback(async () => {
    const w = workerRef.current;
    if (!w) return;

    rejectPendingCommands('Simulation disposed');

    if (ownsWorkerRef.current && typeof w.terminate === 'function') {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }

    workerRef.current = null;
    ownsWorkerRef.current = false;
    workerReadyRef.current = false;
  }, [rejectPendingCommands]);

  const dispose = useCallback(async () => {
    await pause();
    await flushAndTerminateWorker();

    const engine = engineRef.current;
    if (engine && typeof engine.dispose === 'function') {
      try {
        const result = engine.dispose();
        if (result && typeof result.then === 'function') await result;
      } catch (err) {
        reportError(err);
      }
    }

    engineRef.current = null;
    readyRef.current = false;
    workerReadyRef.current = false;
  }, [flushAndTerminateWorker, pause, reportError]);

  useEffect(() => {
    mountedRef.current = true;

    const config = initialConfigRef.current;
    const wantsWorker =
      modeRef.current === 'worker' ||
      (modeRef.current === 'auto' && (externalWorkerRef.current || createWorkerRef.current));

    let cancelled = false;

    const setup = async () => {
      try {
        if (wantsWorker) {
          const w = externalWorkerRef.current || (typeof createWorkerRef.current === 'function' ? createWorkerRef.current() : null);

          if (!w) {
            throw new Error('Worker mode was selected, but no worker instance or factory was provided.');
          }

          workerRef.current = w;
          ownsWorkerRef.current = !externalWorkerRef.current;

          w.onmessage = async (event) => {
            const msg = event?.data || {};
            const { type, id, replyTo, ok = true, payload = {}, error = null } = msg;

            const correlationId = replyTo || id;
            if (correlationId && pendingCommandsRef.current.has(correlationId)) {
              const pending = pendingCommandsRef.current.get(correlationId);
              pendingCommandsRef.current.delete(correlationId);
              if (pending.timeoutId) clearTimeout(pending.timeoutId);

              if (ok === false || error) {
                pending.reject(error instanceof Error ? error : new Error(error?.message || 'Worker command failed'));
              } else {
                pending.resolve(payload);
              }
            }

            if (cancelled) return;

            if (type === 'ready') {
              workerReadyRef.current = true;
              readyRef.current = true;

              const nextState = payload.state !== undefined ? payload.state : config.initialState;
              if (nextState !== undefined) {
                publishState(nextState, { error: null });
              }

              setView((prev) => ({
                ...prev,
                ready: true,
                workerReady: true,
                mode: 'worker',
                revision: prev.revision + 1,
              }));

              try {
                onReadyRef.current?.(payload);
              } catch (err) {
                reportError(err);
              }
            }

            if (type === 'state') {
              if (payload.state !== undefined) {
                frameRef.current = Number.isFinite(payload.frame) ? payload.frame : frameRef.current;
                simTimeRef.current = Number.isFinite(payload.simTime) ? payload.simTime : simTimeRef.current;
                lagMsRef.current = Number.isFinite(payload.lagMs) ? payload.lagMs : lagMsRef.current;
                publishState(payload.state, {
                  frame: frameRef.current,
                  simTime: simTimeRef.current,
                  lagMs: lagMsRef.current,
                  error: null,
                });
                emitFrame(payload.reason || 'worker');
              }
            }

            if (type === 'snapshot') {
              try {
                onSnapshotRef.current?.(payload.snapshot);
              } catch (err) {
                reportError(err);
              }

              if (payload.snapshot?.id) {
                setView((prev) => ({
                  ...prev,
                  lastSnapshotId: payload.snapshot.id,
                  revision: prev.revision + 1,
                }));
              }
            }

            if (type === 'error') {
              reportError(payload instanceof Error ? payload : new Error(payload?.message || 'Worker error'));
            }
          };

          w.onerror = (err) => {
            reportError(err instanceof Error ? err : new Error(String(err?.message || err)));
            rejectPendingCommands('Worker crashed');
          };

          try {
            w.postMessage({
              type: 'init',
              id: createId(),
              payload: {
                initialState: config.initialState,
                initialParams: config.initialParams,
                options: {
                  fixedStepMs: config.fixedStepMs,
                  maxStepsPerFrame: config.maxStepsPerFrame,
                  speed: config.initialSpeed,
                },
              },
            });
          } catch (err) {
            reportError(err);
          }

          if (config.initialState !== undefined) {
            publishState(config.initialState, { error: null });
          }

          readyRef.current = true;
          workerReadyRef.current = true;

          setView((prev) => ({
            ...prev,
            ready: true,
            workerReady: true,
            mode: 'worker',
            revision: prev.revision + 1,
          }));

          try {
            onReadyRef.current?.({ mode: 'worker' });
          } catch (err) {
            reportError(err);
          }

          if (config.autoStart) {
            pausedRef.current = false;
            runningRef.current = true;
            startLoop();
          } else {
            pausedRef.current = true;
            runningRef.current = false;
          }
        } else {
          const engineFactory = createEngineRef.current;
          const engine = typeof engineFactory === 'function'
            ? engineFactory({
                initialState: config.initialState,
                initialParams: config.initialParams,
                fixedStepMs: config.fixedStepMs,
                maxStepsPerFrame: config.maxStepsPerFrame,
                speed: config.initialSpeed,
                sessionKey: sessionKeyRef.current,
              })
            : null;

          if (!engine) {
            throw new Error('Local mode was selected, but createEngine was not provided or returned null.');
          }

          engineRef.current = engine;

          if (typeof engine.initialize === 'function') {
            const result = engine.initialize({
              state: config.initialState,
              params: config.initialParams,
              fixedStepMs: config.fixedStepMs,
              maxStepsPerFrame: config.maxStepsPerFrame,
              speed: config.initialSpeed,
              sessionKey: sessionKeyRef.current,
            });
            if (result && typeof result.then === 'function') await result;
          }

          const currentState = getEngineState();
          publishState(currentState, { error: null });

          readyRef.current = true;
          workerReadyRef.current = false;

          setView((prev) => ({
            ...prev,
            ready: true,
            workerReady: false,
            mode: 'local',
            revision: prev.revision + 1,
          }));

          try {
            onReadyRef.current?.({ mode: 'local' });
          } catch (err) {
            reportError(err);
          }

          if (config.autoStart) {
            pausedRef.current = false;
            runningRef.current = true;
            startLoop();
          } else {
            pausedRef.current = true;
            runningRef.current = false;
          }
        }
      } catch (err) {
        reportError(err);
      }
    };

    setup();

    const onVisibilityChange = () => {
      const settings = visibilitySettingsRef.current;
      if (!settings.pauseWhenHidden || typeof document === 'undefined') return;

      if (document.hidden) {
        visibilityWasRunningRef.current = runningRef.current && !pausedRef.current;
        void pause();
      } else if (settings.autoResumeWhenVisible && visibilityWasRunningRef.current) {
        void resume();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      cancelled = true;

      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }

      void dispose();
    };
  }, [
    dispose,
    emitFrame,
    getEngineState,
    pause,
    publishState,
    reportError,
    resume,
    startLoop,
  ]);

  const controls = useMemo(() => ({
    start: resume,
    pause,
    resume,
    toggle,
    reset,
    step,
    setSpeed,
    setParams,
    captureSnapshot,
    undo,
    redo,
    jumpToSnapshot,
    dispose,
    flushPendingCommands: () => rejectPendingCommands('Simulation disposed'),
  }), [
    captureSnapshot,
    dispose,
    pause,
    redo,
    reset,
    resume,
    setParams,
    setSpeed,
    step,
    toggle,
    undo,
    jumpToSnapshot,
    rejectPendingCommands,
  ]);

  return useMemo(() => ({
    state: view.state,
    revision: view.revision,
    running: view.running,
    paused: view.paused,
    ready: view.ready,
    workerReady: view.workerReady,
    mode: view.mode,
    frame: view.frame,
    simTime: view.simTime,
    speed: view.speed,
    lagMs: view.lagMs,
    error: view.error,
    lastSnapshotId: view.lastSnapshotId,
    controls,
  }), [controls, view]);
}
