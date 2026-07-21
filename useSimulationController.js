import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

/* ------------------ Utilities ------------------ */

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

function nowMs() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function createId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `ctl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function safeStructuredClone(value) {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // fall through to custom clone
    }
  }

  if (!isObjectLike(value)) return value;

  if (value instanceof Error) {
    const err = new Error(value.message);
    err.name = value.name;
    err.stack = value.stack;
    return err;
  }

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

  if (Array.isArray(value)) return value.map(safeStructuredClone);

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

function normalizeError(error, fallbackMessage = 'Simulation error') {
  if (error instanceof Error) return error;
  return new Error(String(error?.message || fallbackMessage));
}

function readStateFromSource(source) {
  if (!source) return null;
  if (typeof source.readState === 'function') return source.readState();
  if (typeof source.getState === 'function') return source.getState();
  if ('state' in source) return source.state;
  return null;
}

function readStatusFromSource(source) {
  const baseStatus = {
    ready: false,
    running: false,
    paused: true,
    disposed: false,
    busy: false,
    error: null,
    sessionKey: null,
    pendingCommands: 0,
  };

  if (!source) return baseStatus;

  let srcStatus = null;
  if (typeof source.readStatus === 'function') srcStatus = source.readStatus();
  else if (typeof source.getStatus === 'function') srcStatus = source.getStatus();
  else if ('status' in source && isObjectLike(source.status)) srcStatus = source.status;

  return { ...baseStatus, ...(srcStatus || {}), lastUpdatedAt: nowMs() };
}

/* ------------------ External Store (React 18+) ------------------ */

class ControllerStore {
  constructor(initialState, initialStatus, selectState, selectStatus, cloneState) {
    this.selectState = selectState || ((s) => s);
    this.selectStatus = selectStatus || ((s) => s);
    this.cloneState = cloneState;

    this.state = this._prepareState(initialState);
    this.status = this._prepareStatus(initialStatus);
    this.revision = 0;

    this.snapshot = this._buildSnapshot();
    this.listeners = new Set();
    this.batchDepth = 0;
    this.pendingEmit = false;
  }

  updateOptions({ selectState, selectStatus, cloneState }) {
    if (typeof selectState === 'function') this.selectState = selectState;
    if (typeof selectStatus === 'function') this.selectStatus = selectStatus;
    if (typeof cloneState === 'boolean') this.cloneState = cloneState;
  }

  _prepareState(s) {
    const selected = this.selectState(s);
    return this.cloneState ? safeStructuredClone(selected) : selected;
  }

  _prepareStatus(st) {
    const selected = this.selectStatus(st);
    return this.cloneState ? safeStructuredClone(selected) : selected;
  }

  _buildSnapshot() {
    return Object.freeze({
      state: this.state,
      status: this.status,
      revision: this.revision,
    });
  }

  _emit() {
    if (this.batchDepth > 0) {
      this.pendingEmit = true;
      return;
    }

    this.snapshot = this._buildSnapshot();
    for (const listener of this.listeners) {
      listener(this.snapshot);
    }
  }

  publishState(s) {
    this.state = this._prepareState(s);
    this.revision += 1;
    this._emit();
  }

  publishStatus(patch) {
    this.status = this._prepareStatus({
      ...this.status,
      ...patch,
      lastUpdatedAt: nowMs(),
    });
    this.revision += 1;
    this._emit();
  }

  async batch(fn) {
    this.batchDepth += 1;
    try {
      return await fn();
    } finally {
      this.batchDepth -= 1;
      if (this.batchDepth === 0 && this.pendingEmit) {
        this.pendingEmit = false;
        this._emit();
      }
    }
  }

  getState() {
    return this.state;
  }

  getStatus() {
    return this.status;
  }

  subscribe = (listener, selector = null, isEqual = Object.is) => {
    if (!selector) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }

    let lastSlice = selector(this.snapshot);
    const wrappedListener = (snap) => {
      const nextSlice = selector(snap);
      if (!isEqual(lastSlice, nextSlice)) {
        lastSlice = nextSlice;
        listener(nextSlice);
      }
    };

    this.listeners.add(wrappedListener);
    return () => this.listeners.delete(wrappedListener);
  };

  getSnapshot = () => this.snapshot;
}

/* ------------------ Hook Implementation ------------------ */

export default function useSimulationController(options = {}) {
  const {
    source = null,
    autoBind = true,
    autoDisposeSource = false,
    sessionKey = 'default',
    sourceKey = null,
    commandTimeoutMs = 10000,
    cloneState = false,
    selectState = (s) => s,
    selectStatus = (s) => s,
    onReady = () => {},
    onError = () => {},
    onStateChange = () => {},
    onStatusChange = () => {},
    onCommandStart = () => {},
    onCommandEnd = () => {},
    onDispose = () => {},
  } = options;

  /* ---------- Callback Refs ---------- */
  const callbacksRef = useRef({
    onReady,
    onError,
    onStateChange,
    onStatusChange,
    onCommandStart,
    onCommandEnd,
    onDispose,
  });

  useEffect(() => {
    callbacksRef.current = {
      onReady,
      onError,
      onStateChange,
      onStatusChange,
      onCommandStart,
      onCommandEnd,
      onDispose,
    };
  }, [onReady, onError, onStateChange, onStatusChange, onCommandStart, onCommandEnd, onDispose]);

  /* ---------- Architecture Refs ---------- */
  const sourceRef = useRef(source);
  const disposedRef = useRef(false);
  const boundRef = useRef(false);
  const boundKeyRef = useRef(null);
  const unsubscribeRef = useRef(null);

  /* ---------- Command Pipeline Refs ---------- */
  const queueRef = useRef(Promise.resolve());
  const pendingCommandsRef = useRef(new Map());
  const activeCommandsRef = useRef(0);

  /* ---------- External Store ---------- */
  const storeRef = useRef(null);
  if (!storeRef.current) {
    const initStatus = { ...readStatusFromSource(source), sessionKey };
    storeRef.current = new ControllerStore(
      readStateFromSource(source),
      initStatus,
      selectState,
      selectStatus,
      cloneState,
    );
  }

  const store = storeRef.current;

  useEffect(() => {
    store.updateOptions({ selectState, selectStatus, cloneState });
  }, [store, selectState, selectStatus, cloneState]);

  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );

  const { state, status, revision } = snapshot;

  /* ---------- Source Identity ---------- */
  const sourceBindingKey = useMemo(() => {
    if (sourceKey != null) return String(sourceKey);
    if (!source) return null;
    const candidate = source.sessionKey ?? source.sourceKey ?? source.id ?? source.mode ?? null;
    return candidate == null ? source : String(candidate);
  }, [source, sourceKey]);

  /* ---------- Event Emission ---------- */
  const emitInternal = useCallback((evt) => {
    for (const fn of listenersRef.current) {
      try {
        fn(evt);
      } catch {
        // user listeners should not break the controller
      }
    }
  }, []);

  const listenersRef = useRef(new Set());

  /* ---------- Core Publish Helpers ---------- */
  const publishState = useCallback((nextState, meta = {}) => {
    store.publishState(nextState);
    const published = store.getState();
    callbacksRef.current.onStateChange(published, meta);
    emitInternal({ type: 'state', state: published, meta });
    return published;
  }, [emitInternal, store]);

  const publishStatus = useCallback((patch, meta = {}) => {
    store.publishStatus(patch);
    const published = store.getStatus();
    callbacksRef.current.onStatusChange(published, meta);
    emitInternal({ type: 'status', status: published, meta });
    return published;
  }, [emitInternal, store]);

  const reportError = useCallback((error, meta = {}) => {
    const normalized = normalizeError(error);
    publishStatus({ error: normalized, ready: false }, meta);
    callbacksRef.current.onError(normalized, meta);
    emitInternal({ type: 'error', error: normalized, meta });
    return normalized;
  }, [emitInternal, publishStatus]);

  /* ---------- Source Sync ---------- */
  const syncFromSource = useCallback(async (reason = 'sync', payload = null) => {
    const src = sourceRef.current;
    if (!src || disposedRef.current) return null;

    try {
      let nextState = readStateFromSource(src);
      let nextStatus = readStatusFromSource(src);

      if (payload && typeof payload === 'object') {
        if ('state' in payload && payload.state !== undefined) nextState = payload.state;
        if ('status' in payload && isObjectLike(payload.status)) {
          nextStatus = { ...nextStatus, ...payload.status };
        }
      }

      await store.batch(async () => {
        if (nextState !== undefined && nextState !== null) publishState(nextState, { reason, ...payload });
        if (nextStatus !== undefined && nextStatus !== null) publishStatus(nextStatus, { reason, ...payload });
      });

      return nextState;
    } catch (error) {
      return reportError(error, { reason });
    }
  }, [publishState, publishStatus, reportError, store]);

  /* ---------- Stable Event Handler ---------- */
  const handleSourceEvent = useCallback((evt) => {
    if (!evt || disposedRef.current) return;

    const process = async () => {
      await store.batch(async () => {
        if (evt.state !== undefined) {
          publishState(evt.state, evt);
        }
        if (evt.status !== undefined) {
          publishStatus(evt.status, evt);
        }
      });

      if (evt.type === 'ready') {
        callbacksRef.current.onReady(evt);
      }

      if (evt.type === 'error') {
        reportError(evt.error, evt);
      }
    };

    void process();
  }, [publishState, publishStatus, reportError, store]);

  const handleSourceEventRef = useRef(handleSourceEvent);
  useEffect(() => {
    handleSourceEventRef.current = handleSourceEvent;
  }, [handleSourceEvent]);

  /* ---------- Cleanup ---------- */
  const clearPendingCommands = useCallback((reason = 'Simulation controller disposed') => {
    const err = normalizeError(reason);

    for (const pending of pendingCommandsRef.current.values()) {
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pending.cancelled = true;
      try {
        pending.reject(err);
      } catch {
        // ignore
      }
    }

    pendingCommandsRef.current.clear();
    activeCommandsRef.current = 0;
    queueRef.current = Promise.resolve();
    store.publishStatus({ pendingCommands: 0, busy: false });
  }, [store]);

  const cleanupSource = useCallback(async () => {
    if (unsubscribeRef.current) {
      try {
        unsubscribeRef.current();
      } catch {
        // ignore
      }
      unsubscribeRef.current = null;
    }

    const src = sourceRef.current;
    if (src && autoDisposeSource && typeof src.dispose === 'function' && !disposedRef.current) {
      try {
        await src.dispose();
      } catch (error) {
        reportError(error, { reason: 'disposeSource' });
      }
    }

    boundRef.current = false;
    boundKeyRef.current = null;
  }, [autoDisposeSource, reportError]);

  const dispose = useCallback(async (meta = {}) => {
    if (disposedRef.current) return;
    disposedRef.current = true;

    clearPendingCommands('Simulation controller disposed');
    await cleanupSource();
    sourceRef.current = null;

    store.publishStatus({
      ready: false,
      running: false,
      paused: true,
      disposed: true,
      busy: false,
      error: null,
    });

    callbacksRef.current.onDispose({ sessionKey, meta });
    emitInternal({ type: 'disposed', sessionKey, meta });
  }, [clearPendingCommands, cleanupSource, emitInternal, sessionKey, store]);

  /* ---------- Binding ---------- */
  const bindSource = useCallback(async (nextSource, nextKey = null) => {
    const resolvedKey = nextKey == null ? null : String(nextKey);

    if (
      boundRef.current &&
      sourceRef.current === nextSource &&
      boundKeyRef.current === resolvedKey
    ) {
      return nextSource;
    }

    await cleanupSource();

    sourceRef.current = nextSource || null;
    disposedRef.current = false;

    if (!nextSource) {
      store.publishStatus({ ready: false, disposed: false, busy: false, error: null });
      return null;
    }

    if (typeof nextSource.subscribe === 'function') {
      const unsub = nextSource.subscribe((e) => handleSourceEventRef.current(e));
      if (typeof unsub === 'function') unsubscribeRef.current = unsub;
      boundRef.current = true;
    } else if (typeof nextSource.addEventListener === 'function') {
      const listener = (e) => handleSourceEventRef.current(e?.detail ?? e);
      nextSource.addEventListener('change', listener);
      unsubscribeRef.current = () => nextSource.removeEventListener('change', listener);
      boundRef.current = true;
    } else if (nextSource.controls && typeof nextSource.controls.subscribe === 'function') {
      const unsub = nextSource.controls.subscribe((e) => handleSourceEventRef.current(e));
      if (typeof unsub === 'function') unsubscribeRef.current = unsub;
      boundRef.current = true;
    } else {
      boundRef.current = false;
    }

    boundKeyRef.current = resolvedKey;

    await syncFromSource('bind');
    store.publishStatus({ sessionKey, ready: true, disposed: false, error: null });

    callbacksRef.current.onReady({ source: nextSource, sessionKey });
    emitInternal({ type: 'ready', source: nextSource, sessionKey });

    return nextSource;
  }, [cleanupSource, emitInternal, sessionKey, store, syncFromSource]);

  /* ---------- Command Queue ---------- */
  const enqueueCommand = useCallback((name, executor, meta = {}) => {
    if (disposedRef.current) {
      return Promise.reject(new Error('Controller is disposed'));
    }

    const commandId = createId();
    const startedAt = nowMs();

    let resolveOuter;
    let rejectOuter;

    const externalPromise = new Promise((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });

    const pending = {
      commandId,
      name,
      startedAt,
      resolve: resolveOuter,
      reject: rejectOuter,
      timeoutId: null,
      settled: false,
      cancelled: false,
    };

    pendingCommandsRef.current.set(commandId, pending);

    const settleResolve = (value) => {
      if (pending.settled) return;
      pending.settled = true;
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pendingCommandsRef.current.delete(commandId);
      resolveOuter(value);
      store.publishStatus({
        busy: activeCommandsRef.current > 0,
        pendingCommands: pendingCommandsRef.current.size,
      });
    };

    const settleReject = (error) => {
      if (pending.settled) return;
      pending.settled = true;
      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      pendingCommandsRef.current.delete(commandId);
      rejectOuter(error);
      store.publishStatus({
        busy: activeCommandsRef.current > 0,
        pendingCommands: pendingCommandsRef.current.size,
      });
    };

    if (Number.isFinite(commandTimeoutMs) && commandTimeoutMs > 0) {
      pending.timeoutId = setTimeout(() => {
        if (pending.settled) return;
        pending.cancelled = true;
        const timeoutError = new Error(`Command timed out: ${name}`);
        reportError(timeoutError, meta);
        callbacksRef.current.onCommandEnd(name, {
          id: commandId,
          ok: false,
          error: timeoutError,
          meta,
          timedOut: true,
        });
        settleReject(timeoutError);
      }, commandTimeoutMs);
    }

    const task = queueRef.current.then(async () => {
      if (disposedRef.current) {
        throw new Error('Controller is disposed');
      }

      if (pending.cancelled || pending.settled) {
        throw new Error(`Command cancelled: ${name}`);
      }

      activeCommandsRef.current += 1;
      store.publishStatus({
        busy: true,
        pendingCommands: pendingCommandsRef.current.size,
        lastCommand: {
          id: commandId,
          name,
          startedAt,
          meta,
        },
      });

      callbacksRef.current.onCommandStart(name, { id: commandId, startedAt, meta });

      try {
        const result = await executor({ commandId, startedAt });

        const finishedAt = nowMs();
        callbacksRef.current.onCommandEnd(name, {
          id: commandId,
          ok: true,
          startedAt,
          finishedAt,
          durationMs: finishedAt - startedAt,
          meta,
        });

        emitInternal({
          type: 'command',
          name,
          ok: true,
          id: commandId,
          startedAt,
          finishedAt,
          durationMs: finishedAt - startedAt,
          meta,
        });

        return result;
      } catch (error) {
        const normalized = reportError(error, meta);
        const finishedAt = nowMs();

        callbacksRef.current.onCommandEnd(name, {
          id: commandId,
          ok: false,
          error: normalized,
          startedAt,
          finishedAt,
          durationMs: finishedAt - startedAt,
          meta,
        });

        emitInternal({
          type: 'command',
          name,
          ok: false,
          id: commandId,
          startedAt,
          finishedAt,
          durationMs: finishedAt - startedAt,
          meta,
          error: normalized,
        });

        throw normalized;
      } finally {
        activeCommandsRef.current = Math.max(0, activeCommandsRef.current - 1);
        store.publishStatus({
          busy: activeCommandsRef.current > 0 || pendingCommandsRef.current.size > 0,
          pendingCommands: pendingCommandsRef.current.size,
        });
      }
    });

    queueRef.current = task.catch(() => {});

    task.then((result) => {
      if (pending.cancelled || pending.settled) return;
      settleResolve(result);
    }).catch((error) => {
      if (pending.cancelled || pending.settled) return;
      settleReject(error);
    });

    return externalPromise;
  }, [commandTimeoutMs, emitInternal, reportError, store]);

  /* ---------- Engine Calls ---------- */
  const executeEngineCall = useCallback((methodName, args = [], fallbackStatus = null) => {
    return enqueueCommand(methodName, async () => {
      const src = sourceRef.current;
      const ctrls = src?.controls || src;

      const method =
        src && typeof src[methodName] === 'function'
          ? src[methodName]
          : ctrls && typeof ctrls[methodName] === 'function'
            ? ctrls[methodName]
            : null;

      if (!method) {
        throw new Error(`Source method not found: ${methodName}`);
      }

      let result = method.apply(src && typeof src[methodName] === 'function' ? src : ctrls, args);
      if (result && typeof result.then === 'function') result = await result;

      if (result && typeof result === 'object' && 'state' in result && result.state !== undefined) {
        publishState(result.state, { methodName });
      }

      if (fallbackStatus) {
        publishStatus(fallbackStatus, { methodName });
      }

      return result;
    });
  }, [enqueueCommand, publishState, publishStatus]);

  const setSourceState = useCallback((s, meta) => executeEngineCall('setState', [s, meta]), [executeEngineCall]);
  const start = useCallback((m) => executeEngineCall('start', [m], { running: true, paused: false }), [executeEngineCall]);
  const pause = useCallback((m) => executeEngineCall('pause', [m], { running: false, paused: true }), [executeEngineCall]);
  const resume = useCallback((m) => executeEngineCall('resume', [m], { running: true, paused: false }), [executeEngineCall]);

  const toggle = useCallback((m) => {
    return store.getStatus().running ? pause(m) : resume(m);
  }, [pause, resume, store]);

  const step = useCallback((n, m) => executeEngineCall('step', [n, m]), [executeEngineCall]);
  const reset = useCallback((s, m) => executeEngineCall('reset', [s, m], { running: false, paused: true }), [executeEngineCall]);
  const setSpeed = useCallback((v, m) => executeEngineCall('setSpeed', [v, m], { speed: v }), [executeEngineCall]);
  const setParams = useCallback((p, m) => executeEngineCall('setParams', [p, m]), [executeEngineCall]);
  const captureSnapshot = useCallback((m) => executeEngineCall('captureSnapshot', [m]), [executeEngineCall]);
  const undo = useCallback((m) => executeEngineCall('undo', [m]), [executeEngineCall]);
  const redo = useCallback((m) => executeEngineCall('redo', [m]), [executeEngineCall]);
  const jumpToSnapshot = useCallback((id, m) => executeEngineCall('jumpToSnapshot', [id, m]), [executeEngineCall]);

  const batchCommands = useCallback((commandsArray, meta = {}) => {
    return enqueueCommand('batchCommands', async () => {
      return store.batch(async () => {
        const results = [];
        for (const cmd of commandsArray) {
          results.push(await cmd());
        }
        return results;
      });
    }, meta);
  }, [enqueueCommand, store]);

  const transaction = useCallback((fn, meta = {}) => {
    return enqueueCommand('transaction', async () => {
      return store.batch(async () => {
        return await fn({
          state: store.getState(),
          status: store.getStatus(),
          setState: (s) => {
            store.publishState(s);
            return s;
          },
          publishStatus: (p) => {
            store.publishStatus(p);
            return p;
          },
          start,
          pause,
          resume,
          step,
          reset,
          setSpeed,
          setParams,
          captureSnapshot,
          undo,
          redo,
          jumpToSnapshot,
        });
      });
    }, meta);
  }, [
    enqueueCommand,
    store,
    start,
    pause,
    resume,
    step,
    reset,
    setSpeed,
    setParams,
    captureSnapshot,
    undo,
    redo,
    jumpToSnapshot,
  ]);

  /* ---------- Visibility / Source Effects ---------- */
  useEffect(() => {
    sourceRef.current = source;
  }, [source]);

  useEffect(() => {
    if (autoBind && source) {
      void bindSource(source, sourceBindingKey);
    }

    return () => {
      void dispose();
    };
  }, [autoBind, bindSource, dispose, source, sourceBindingKey]);

  /* ---------- Public API ---------- */
  return useMemo(() => ({
    state,
    status,
    revision,

    readState: () => store.getState(),
    readStatus: () => store.getStatus(),

    ready: !!status?.ready,
    running: !!status?.running,
    paused: !!status?.paused,
    disposed: !!status?.disposed,
    busy: !!status?.busy,
    error: status?.error ?? null,
    sessionKey,

    setState: setSourceState,
    start,
    pause,
    resume,
    toggle,
    step,
    reset,
    setSpeed,
    setParams,
    captureSnapshot,
    undo,
    redo,
    jumpToSnapshot,

    transaction,
    batch: batchCommands,

    bind: bindSource,
    rebind: bindSource,
    unbind: async () => {
      await cleanupSource();
      sourceRef.current = null;
      store.publishStatus({
        ready: false,
        running: false,
        paused: true,
        disposed: false,
        busy: false,
        error: null,
      });
    },
    dispose,
    refresh: syncFromSource,

    command: enqueueCommand,
    reportError,
    sourceBindingKey,

    subscribe: store.subscribe,
  }), [
    state,
    status,
    revision,
    store,
    sessionKey,
    setSourceState,
    start,
    pause,
    resume,
    toggle,
    step,
    reset,
    setSpeed,
    setParams,
    captureSnapshot,
    undo,
    redo,
    jumpToSnapshot,
    transaction,
    batchCommands,
    bindSource,
    cleanupSource,
    dispose,
    syncFromSource,
    enqueueCommand,
    reportError,
    sourceBindingKey,
  ]);
}