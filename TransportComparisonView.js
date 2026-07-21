import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

/* ------------------ Utilities ------------------ */

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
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
      // fall through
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
  for (const key of Object.keys(value)) out[key] = safeStructuredClone(value[key]);
  return out;
}

function maybeClone(value, shouldClone) {
  return shouldClone ? safeStructuredClone(value) : value;
}

function normalizeError(error, fallbackMessage = 'Simulation error') {
  if (error instanceof Error) return error;
  if (isObjectLike(error) && typeof error.message === 'string') {
    const err = new Error(error.message);
    err.name = typeof error.name === 'string' ? error.name : err.name;
    return err;
  }
  return new Error(String(error ?? fallbackMessage));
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
    lastUpdatedAt: nowMs(),
  };

  if (!source) return baseStatus;

  let srcStatus = null;
  if (typeof source.readStatus === 'function') srcStatus = source.readStatus();
  else if (typeof source.getStatus === 'function') srcStatus = source.getStatus();
  else if ('status' in source && isObjectLike(source.status)) srcStatus = source.status;

  return { ...baseStatus, ...(srcStatus || {}), lastUpdatedAt: nowMs() };
}

function shallowObjectEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!isObjectLike(a) || !isObjectLike(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

function resolveSourceBindingKey(source, sourceKey = null) {
  if (sourceKey != null) return String(sourceKey);
  if (!source) return null;
  const candidate = source.sessionKey ?? source.sourceKey ?? source.id ?? source.mode ?? null;
  return candidate == null ? source : String(candidate);
}

function inferTimeout(metaTimeoutMs, defaultTimeoutMs) {
  if (Number.isFinite(metaTimeoutMs) && metaTimeoutMs > 0) return metaTimeoutMs;
  if (Number.isFinite(defaultTimeoutMs) && defaultTimeoutMs > 0) return defaultTimeoutMs;
  return 0;
}

function createEventBus() {
  const channels = new Map();

  function ensureChannel(name) {
    if (!channels.has(name)) channels.set(name, new Set());
    return channels.get(name);
  }

  function subscribe(name, listener) {
    if (typeof listener !== 'function') return () => {};
    const channel = ensureChannel(name);
    channel.add(listener);
    return () => channel.delete(listener);
  }

  function emit(name, payload) {
    const channel = channels.get(name);
    if (channel) {
      for (const listener of channel) {
        try {
          listener(payload);
        } catch {
          // never let a consumer break the bus
        }
      }
    }

    if (name !== 'all') {
      const allChannel = channels.get('all');
      if (allChannel) {
        const event = { type: name, ...payload };
        for (const listener of allChannel) {
          try {
            listener(event);
          } catch {
            // never let a consumer break the bus
          }
        }
      }
    }
  }

  function clear() {
    channels.clear();
  }

  return { subscribe, emit, clear };
}

/* ------------------ External Store ------------------ */

class ControllerStore {
  constructor(initialState, initialStatus, selectState, selectStatus) {
    this.selectState = selectState || ((s) => s);
    this.selectStatus = selectStatus || ((s) => s);

    this.rawState = initialState;
    this.rawStatus = initialStatus;
    this.state = this._prepareState(this.rawState);
    this.status = this._prepareStatus(this.rawStatus);
    this.revision = 0;

    this.snapshot = this._buildSnapshot();
    this.listeners = new Set();
    this.batchDepth = 0;
    this.pendingEmit = false;
  }

  updateOptions({ selectState, selectStatus }) {
    let changed = false;

    if (typeof selectState === 'function' && this.selectState !== selectState) {
      this.selectState = selectState;
      changed = true;
    }
    if (typeof selectStatus === 'function' && this.selectStatus !== selectStatus) {
      this.selectStatus = selectStatus;
      changed = true;
    }

    if (changed) {
      const nextState = this._prepareState(this.rawState);
      const nextStatus = this._prepareStatus(this.rawStatus);
      const nextChanged = !Object.is(this.state, nextState) || !Object.is(this.status, nextStatus);
      this.state = nextState;
      this.status = nextStatus;
      if (nextChanged) this._emit();
    }
  }

  _prepareState(rawState) {
    return this.selectState(rawState);
  }

  _prepareStatus(rawStatus) {
    return this.selectStatus(rawStatus);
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
    for (const listener of this.listeners) listener();
  }

  publishState(nextRawState) {
    const nextState = this._prepareState(nextRawState);
    if (Object.is(this.state, nextState) && Object.is(this.rawState, nextRawState)) return this.state;
    this.rawState = nextRawState;
    this.state = nextState;
    this.revision += 1;
    this._emit();
    return this.state;
  }

  publishStatus(nextRawStatus) {
    const nextStatus = this._prepareStatus(nextRawStatus);
    if (Object.is(this.status, nextStatus) && Object.is(this.rawStatus, nextRawStatus)) return this.status;
    this.rawStatus = nextRawStatus;
    this.status = nextStatus;
    this.revision += 1;
    this._emit();
    return this.status;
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

  getSnapshot = () => this.snapshot;

  subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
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
    maxPendingCommands = 256,
    cloneState = false,
    selectState = (s) => s,
    selectStatus = (s) => s,
    debug = false,
    onDebug = () => {},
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
    onDebug,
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
      onDebug,
      onReady,
      onError,
      onStateChange,
      onStatusChange,
      onCommandStart,
      onCommandEnd,
      onDispose,
    };
  }, [onDebug, onReady, onError, onStateChange, onStatusChange, onCommandStart, onCommandEnd, onDispose]);

  /* ---------- Core Refs ---------- */
  const sourceRef = useRef(source);
  const mountedRef = useRef(false);
  const disposedRef = useRef(false);
  const boundRef = useRef(false);
  const boundKeyRef = useRef(null);
  const unsubscribeRef = useRef(null);
  const lifecycleTokenRef = useRef(0);

  /* ---------- Command Pipeline Refs ---------- */
  const commandQueueRef = useRef([]);
  const pendingCommandsRef = useRef(new Map());
  const currentCommandRef = useRef(null);
  const processingRef = useRef(false);
  const activeCommandCountRef = useRef(0);
  const commandSeqRef = useRef(0);
  const queueTaskRef = useRef(Promise.resolve());

  /* ---------- Event Bus ---------- */
  const busRef = useRef(null);
  if (!busRef.current) busRef.current = createEventBus();

  /* ---------- External Store ---------- */
  const storeRef = useRef(null);
  if (!storeRef.current) {
    const initStatus = { ...readStatusFromSource(source), sessionKey };
    storeRef.current = new ControllerStore(
      readStateFromSource(source),
      initStatus,
      selectState,
      selectStatus
    );
  }
  const store = storeRef.current;

  useEffect(() => {
    store.updateOptions({ selectState, selectStatus });
  }, [store, selectState, selectStatus]);

  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const { state, status, revision } = snapshot;

  const sourceBindingKey = useMemo(() => resolveSourceBindingKey(source, sourceKey), [source, sourceKey]);
  const shouldCloneReads = !!cloneState;

  /* ---------- Internal Event Bus ---------- */
  const emitEvent = useCallback((type, payload = {}) => {
    const event = { type, timestamp: nowMs(), ...payload };
    busRef.current.emit(type, event);
    if (debug) {
      try {
        callbacksRef.current.onDebug(event);
      } catch {
        // never let debug hooks break runtime flow
      }
    }
  }, [debug]);

  const on = useCallback((type, listener) => busRef.current.subscribe(type, listener), []);
  const subscribeEvent = on;

  /* ---------- Status/State Publish ---------- */
  const publishState = useCallback(
    (nextState, meta = {}) => {
      if (disposedRef.current) return store.getState();
      const published = store.publishState(nextState);
      callbacksRef.current.onStateChange(published, meta);
      emitEvent('state', { state: published, meta });
      return published;
    },
    [emitEvent, store]
  );

  const publishStatus = useCallback(
    (patch, meta = {}) => {
      if (disposedRef.current && !meta?.allowAfterDispose) return store.getStatus();
      const current = store.getStatus();
      const nextStatus = {
        ...current,
        ...(patch || {}),
        lastUpdatedAt: nowMs(),
      };
      const published = store.publishStatus(nextStatus);
      callbacksRef.current.onStatusChange(published, meta);
      emitEvent('status', { status: published, meta });
      return published;
    },
    [emitEvent, store]
  );

  const reportError = useCallback(
    (error, meta = {}) => {
      const normalized = normalizeError(error);
      publishStatus({ error: normalized, ready: false, busy: false }, meta);
      callbacksRef.current.onError(normalized, meta);
      emitEvent('error', { error: normalized, meta });
      return normalized;
    },
    [emitEvent, publishStatus]
  );

  const bumpLifecycle = useCallback(() => {
    lifecycleTokenRef.current += 1;
    return lifecycleTokenRef.current;
  }, []);

  /* ---------- Source Sync ---------- */
  const syncFromSource = useCallback(
    async (reason = 'sync', payload = null, lifecycleToken = lifecycleTokenRef.current) => {
      const src = sourceRef.current;
      if (!src || disposedRef.current || lifecycleToken !== lifecycleTokenRef.current) return null;

      try {
        let nextState = readStateFromSource(src);
        let nextStatus = readStatusFromSource(src);

        if (payload && typeof payload === 'object') {
          if ('state' in payload && payload.state !== undefined) nextState = payload.state;
          if ('status' in payload && isObjectLike(payload.status)) nextStatus = { ...nextStatus, ...payload.status };
        }

        await store.batch(async () => {
          if (lifecycleToken !== lifecycleTokenRef.current || disposedRef.current) return;
          if (nextState !== undefined && nextState !== null) publishState(nextState, { reason, ...payload });
          if (nextStatus !== undefined && nextStatus !== null) publishStatus(nextStatus, { reason, ...payload });
        });

        return nextState;
      } catch (error) {
        return reportError(error, { reason });
      }
    },
    [publishState, publishStatus, reportError, store]
  );

  /* ---------- Stable Event Handler ---------- */
  const handleSourceEvent = useCallback(
    (evt) => {
      if (!evt || disposedRef.current) return;

      void store.batch(async () => {
        if (evt.state !== undefined) publishState(evt.state, evt);
        if (evt.status !== undefined) publishStatus(evt.status, evt);
      });

      if (evt.type === 'ready') {
        callbacksRef.current.onReady(evt);
        emitEvent('ready', evt);
      }

      if (evt.type === 'error') {
        reportError(evt.error, evt);
      }
    },
    [emitEvent, publishState, publishStatus, reportError, store]
  );

  const handleSourceEventRef = useRef(handleSourceEvent);
  useEffect(() => {
    handleSourceEventRef.current = handleSourceEvent;
  }, [handleSourceEvent]);

  /* ---------- Queue Management ---------- */
  const settleEntry = useCallback(
    (entry, outcome) => {
      if (!entry || entry.settled) return false;
      entry.settled = true;
      if (entry.timeoutId) clearTimeout(entry.timeoutId);
      pendingCommandsRef.current.delete(entry.commandId);

      const endedAt = nowMs();
      const durationMs = endedAt - entry.startedAt;

      if (outcome.ok) entry.resolve(outcome.value);
      else entry.reject(outcome.error);

      callbacksRef.current.onCommandEnd(entry.name, {
        id: entry.commandId,
        ok: outcome.ok,
        error: outcome.ok ? undefined : outcome.error,
        startedAt: entry.startedAt,
        finishedAt: endedAt,
        durationMs,
        meta: entry.meta,
        timedOut: !!outcome.timedOut,
        cancelled: !!outcome.cancelled,
        stale: !!outcome.stale,
      });

      emitEvent('command', {
        phase: 'end',
        name: entry.name,
        id: entry.commandId,
        ok: outcome.ok,
        error: outcome.ok ? undefined : outcome.error,
        startedAt: entry.startedAt,
        finishedAt: endedAt,
        durationMs,
        meta: entry.meta,
        timedOut: !!outcome.timedOut,
        cancelled: !!outcome.cancelled,
        stale: !!outcome.stale,
      });

      publishStatus({
        busy: activeCommandCountRef.current > 0 || pendingCommandsRef.current.size > 0,
        pendingCommands: pendingCommandsRef.current.size,
      }, { commandId: entry.commandId, name: entry.name });

      return true;
    },
    [emitEvent, publishStatus]
  );

  const rejectQueuedEntry = useCallback(
    (entry, error, extra = {}) => {
      if (!entry || entry.settled) return false;
      return settleEntry(entry, { ok: false, error, ...extra });
    },
    [settleEntry]
  );

  const invalidateActiveAndQueue = useCallback(
    (reason = 'Command queue cleared', includeActive = true) => {
      bumpLifecycle();
      const error = normalizeError(reason);

      const queued = [...commandQueueRef.current];
      commandQueueRef.current.length = 0;

      for (const entry of queued) {
        if (entry.timeoutId) clearTimeout(entry.timeoutId);
        pendingCommandsRef.current.delete(entry.commandId);
        entry.settled = true;
        entry.cancelled = true;
        try {
          entry.reject(error);
        } catch {
          // ignore
        }
        callbacksRef.current.onCommandEnd(entry.name, {
          id: entry.commandId,
          ok: false,
          error,
          startedAt: entry.startedAt || entry.enqueuedAt,
          finishedAt: nowMs(),
          durationMs: 0,
          meta: entry.meta,
          cancelled: true,
        });
        emitEvent('command', { phase: 'cancelled', name: entry.name, id: entry.commandId, error, meta: entry.meta });
      }

      if (includeActive && currentCommandRef.current && !currentCommandRef.current.settled) {
        const active = currentCommandRef.current;
        if (active.timeoutId) clearTimeout(active.timeoutId);
        pendingCommandsRef.current.delete(active.commandId);
        active.settled = true;
        active.cancelled = true;
        try {
          active.reject(error);
        } catch {
          // ignore
        }
        callbacksRef.current.onCommandEnd(active.name, {
          id: active.commandId,
          ok: false,
          error,
          startedAt: active.startedAt || active.enqueuedAt,
          finishedAt: nowMs(),
          durationMs: 0,
          meta: active.meta,
          cancelled: true,
        });
        emitEvent('command', { phase: 'cancelled', name: active.name, id: active.commandId, error, meta: active.meta });
      }

      activeCommandCountRef.current = 0;
      currentCommandRef.current = null;
      publishStatus({ pendingCommands: pendingCommandsRef.current.size, busy: false, lastUpdatedAt: nowMs() }, { reason });
    },
    [bumpLifecycle, emitEvent, publishStatus]
  );

  const drainQueue = useCallback(async () => {
    if (processingRef.current) return;
    processingRef.current = true;

    try {
      while (!disposedRef.current) {
        const entry = commandQueueRef.current.shift();
        if (!entry) break;

        currentCommandRef.current = entry;
        activeCommandCountRef.current = 1;

        if (entry.cancelled || entry.settled) {
          currentCommandRef.current = null;
          activeCommandCountRef.current = 0;
          continue;
        }

        const lifecycleTokenAtStart = lifecycleTokenRef.current;
        entry.startedAt = nowMs();

        if (entry.lifecycleToken !== lifecycleTokenAtStart || disposedRef.current) {
          rejectQueuedEntry(entry, new Error(`Command cancelled before start: ${entry.name}`), { cancelled: true, stale: true });
          currentCommandRef.current = null;
          activeCommandCountRef.current = 0;
          continue;
        }

        callbacksRef.current.onCommandStart(entry.name, {
          id: entry.commandId,
          startedAt: entry.startedAt,
          meta: entry.meta,
        });

        emitEvent('command', {
          phase: 'start',
          name: entry.name,
          id: entry.commandId,
          startedAt: entry.startedAt,
          meta: entry.meta,
        });

        publishStatus({
          busy: true,
          pendingCommands: pendingCommandsRef.current.size,
          lastCommand: {
            id: entry.commandId,
            name: entry.name,
            startedAt: entry.startedAt,
            meta: entry.meta,
          },
        }, { commandId: entry.commandId, name: entry.name });

        const timeoutMs = inferTimeout(entry.meta?.timeoutMs, commandTimeoutMs);
        if (timeoutMs > 0) {
          entry.timeoutId = setTimeout(() => {
            if (entry.settled) return;
            const timeoutError = new Error(`Command timed out: ${entry.name}`);
            rejectQueuedEntry(entry, timeoutError, { timedOut: true });
          }, timeoutMs);
        }

        try {
          const result = await entry.executor({
            commandId: entry.commandId,
            startedAt: entry.startedAt,
            meta: entry.meta,
            lifecycleToken: lifecycleTokenAtStart,
          });

          if (!entry.settled) {
            settleEntry(entry, { ok: true, value: result });
          }
        } catch (error) {
          if (!entry.settled) {
            const normalized = reportError(error, entry.meta);
            settleEntry(entry, { ok: false, error: normalized });
          }
        } finally {
          currentCommandRef.current = null;
          activeCommandCountRef.current = 0;
          publishStatus({
            busy: activeCommandCountRef.current > 0 || pendingCommandsRef.current.size > 0,
            pendingCommands: pendingCommandsRef.current.size,
          }, { commandId: entry.commandId, name: entry.name, phase: 'finalize' });
        }
      }
    } finally {
      processingRef.current = false;
      if (commandQueueRef.current.length > 0 && !disposedRef.current) {
        void drainQueue();
      }
    }
  }, [commandTimeoutMs, emitEvent, publishStatus, rejectQueuedEntry, reportError, settleEntry]);

  const enqueueCommand = useCallback(
    (name, executor, meta = {}) => {
      if (disposedRef.current) return Promise.reject(new Error('Controller is disposed'));
      if (typeof executor !== 'function') return Promise.reject(new Error(`Invalid executor for command: ${name}`));
      if (pendingCommandsRef.current.size >= maxPendingCommands) return Promise.reject(new Error('Command queue overflow'));

      const commandId = createId();
      const priority = Number.isFinite(meta?.priority) ? Number(meta.priority) : 0;
      const lifecycleToken = Number.isFinite(meta?.lifecycleToken) ? Number(meta.lifecycleToken) : lifecycleTokenRef.current;
      const enqueuedAt = nowMs();

      let resolveOuter;
      let rejectOuter;
      const promise = new Promise((resolve, reject) => {
        resolveOuter = resolve;
        rejectOuter = reject;
      });

      const entry = {
        commandId,
        name,
        executor,
        meta: { ...meta, priority, lifecycleToken },
        priority,
        lifecycleToken,
        seq: commandSeqRef.current += 1,
        enqueuedAt,
        startedAt: 0,
        timeoutId: null,
        resolve: resolveOuter,
        reject: rejectOuter,
        settled: false,
        cancelled: false,
      };

      pendingCommandsRef.current.set(commandId, entry);
      commandQueueRef.current.push(entry);
      commandQueueRef.current.sort((a, b) => (b.priority - a.priority) || (a.seq - b.seq));

      emitEvent('command', {
        phase: 'queued',
        name,
        id: commandId,
        priority,
        enqueuedAt,
        meta: entry.meta,
      });

      publishStatus({
        pendingCommands: pendingCommandsRef.current.size,
        busy: true,
        lastQueuedCommand: { id: commandId, name, priority, enqueuedAt, meta: entry.meta },
      }, { commandId, name, phase: 'queued' });

      promise.catch(() => {});
      
      const trigger = async () => {
        if (!processingRef.current) void drainQueue();
      };
      
      queueTaskRef.current = queueTaskRef.current.then(trigger, trigger);

      return promise;
    },
    [drainQueue, emitEvent, maxPendingCommands, publishStatus]
  );

  /* ---------- Binding / Cleanup ---------- */
  const detachSource = useCallback(
    async ({ source: sourceToDetach = sourceRef.current, disposeSource = false, clearSourceRef = false } = {}) => {
      if (unsubscribeRef.current) {
        try {
          unsubscribeRef.current();
        } catch {
          // ignore
        }
        unsubscribeRef.current = null;
      }

      if (sourceToDetach && disposeSource && typeof sourceToDetach.dispose === 'function' && !disposedRef.current) {
        try {
          const result = sourceToDetach.dispose();
          if (result && typeof result.then === 'function') await result;
        } catch (error) {
          reportError(error, { reason: 'disposeSource' });
        }
      }

      boundRef.current = false;
      boundKeyRef.current = null;

      if (clearSourceRef) sourceRef.current = null;
    },
    [reportError]
  );

  const bindSource = useCallback(
    async (nextSource, nextKey = null) => {
      const lifecycleToken = bumpLifecycle();
      const resolvedKey = nextKey == null ? resolveSourceBindingKey(nextSource) : String(nextKey);

      // Rebind Storm Protection
      if (boundRef.current && sourceRef.current === nextSource && Object.is(boundKeyRef.current, resolvedKey)) {
        return nextSource;
      }

      await detachSource({ source: sourceRef.current, disposeSource: autoDisposeSource, clearSourceRef: false });
      if (disposedRef.current || lifecycleToken !== lifecycleTokenRef.current) return null;

      sourceRef.current = nextSource || null;

      if (!nextSource) {
        store.publishStatus({
          ...store.getStatus(),
          ready: false,
          disposed: false,
          busy: false,
          error: null,
          lastUpdatedAt: nowMs(),
        });
        return null;
      }

      if (typeof nextSource.subscribe === 'function') {
        const unsub = nextSource.subscribe((e) => {
          if (disposedRef.current || lifecycleToken !== lifecycleTokenRef.current) return;
          handleSourceEventRef.current(e);
        });
        if (typeof unsub === 'function') unsubscribeRef.current = unsub;
        boundRef.current = true;
      } else if (typeof nextSource.addEventListener === 'function') {
        const listener = (e) => {
          if (disposedRef.current || lifecycleToken !== lifecycleTokenRef.current) return;
          handleSourceEventRef.current(e?.detail ?? e);
        };
        nextSource.addEventListener('change', listener);
        unsubscribeRef.current = () => nextSource.removeEventListener('change', listener);
        boundRef.current = true;
      } else if (nextSource.controls && typeof nextSource.controls.subscribe === 'function') {
        const unsub = nextSource.controls.subscribe((e) => {
          if (disposedRef.current || lifecycleToken !== lifecycleTokenRef.current) return;
          handleSourceEventRef.current(e);
        });
        if (typeof unsub === 'function') unsubscribeRef.current = unsub;
        boundRef.current = true;
      } else {
        boundRef.current = false;
      }

      boundKeyRef.current = resolvedKey;

      await syncFromSource('bind', null, lifecycleToken);
      if (disposedRef.current || lifecycleToken !== lifecycleTokenRef.current) return nextSource;

      store.publishStatus({
        ...store.getStatus(),
        sessionKey,
        ready: true,
        disposed: false,
        error: null,
        lastUpdatedAt: nowMs(),
      });

      callbacksRef.current.onReady({ source: nextSource, sessionKey });
      emitEvent('ready', { source: nextSource, sessionKey });

      return nextSource;
    },
    [autoDisposeSource, bumpLifecycle, detachSource, emitEvent, sessionKey, store, syncFromSource]
  );

  const dispose = useCallback(
    async (meta = {}) => {
      if (disposedRef.current) return;
      disposedRef.current = true;
      bumpLifecycle();

      invalidateActiveAndQueue('Simulation controller disposed', true);
      await detachSource({ source: sourceRef.current, disposeSource: autoDisposeSource, clearSourceRef: true });

      store.publishStatus({
        ...store.getStatus(),
        ready: false,
        running: false,
        paused: true,
        disposed: true,
        busy: false,
        error: null,
        lastUpdatedAt: nowMs(),
      });

      callbacksRef.current.onDispose({ sessionKey, meta });
      emitEvent('disposed', { sessionKey, meta });
      busRef.current.clear();
    },
    [autoDisposeSource, bumpLifecycle, detachSource, emitEvent, invalidateActiveAndQueue, sessionKey, store]
  );

  /* ---------- Engine Calls ---------- */
  const runEngineMethod = useCallback(
    async (methodName, args = [], fallbackStatus = null, meta = {}, lifecycleToken = lifecycleTokenRef.current) => {
      const src = sourceRef.current;
      if (!src || disposedRef.current || lifecycleToken !== lifecycleTokenRef.current) {
        throw new Error('Controller is disposed or source binding changed');
      }

      const target = src?.controls && typeof src.controls[methodName] === 'function' ? src.controls : src;
      const method = target && typeof target[methodName] === 'function' ? target[methodName] : null;
      if (!method) throw new Error(`Source method not found: ${methodName}`);

      let result = method.apply(target, args);
      if (result && typeof result.then === 'function') result = await result;

      if (disposedRef.current || lifecycleToken !== lifecycleTokenRef.current) return result;

      await store.batch(async () => {
        if (disposedRef.current || lifecycleToken !== lifecycleTokenRef.current) return;
        if (result !== undefined && result !== null && typeof result === 'object' && 'state' in result && result.state !== undefined) {
          publishState(result.state, { methodName, ...meta });
        }
        if (fallbackStatus) {
          publishStatus(fallbackStatus, { methodName, ...meta });
        }
      });

      return result;
    },
    [publishState, publishStatus, store]
  );

  const executeEngineCall = useCallback(
    (methodName, args = [], fallbackStatus = null, meta = {}, priority = 0) => {
      const lifecycleToken = lifecycleTokenRef.current;
      return enqueueCommand(
        methodName,
        (ctx) => runEngineMethod(methodName, args, fallbackStatus, meta, ctx.lifecycleToken),
        { ...meta, priority, lifecycleToken }
      );
    },
    [enqueueCommand, runEngineMethod]
  );

  /* ---------- Public Actions ---------- */
  const createInnerApi = useCallback(
    (token = lifecycleTokenRef.current) => ({
      state: store.getState(),
      status: store.getStatus(),
      setState: (s, m = {}) => runEngineMethod('setState', [s, m], null, m, token),
      start: (m = {}) => runEngineMethod('start', [m], { running: true, paused: false }, m, token),
      pause: (m = {}) => runEngineMethod('pause', [m], { running: false, paused: true }, m, token),
      resume: (m = {}) => runEngineMethod('resume', [m], { running: true, paused: false }, m, token),
      step: (n = 1, m = {}) => runEngineMethod('step', [n, m], null, m, token),
      reset: (s = null, m = {}) => runEngineMethod('reset', [s, m], { running: false, paused: true }, m, token),
      setSpeed: (v, m = {}) => runEngineMethod('setSpeed', [v, m], { speed: v }, m, token),
      setParams: (p, m = {}) => runEngineMethod('setParams', [p, m], null, m, token),
      captureSnapshot: (m = {}) => runEngineMethod('captureSnapshot', [m], null, m, token),
      undo: (m = {}) => runEngineMethod('undo', [m], null, m, token),
      redo: (m = {}) => runEngineMethod('redo', [m], null, m, token),
      jumpToSnapshot: (id, m = {}) => runEngineMethod('jumpToSnapshot', [id, m], null, m, token),
      publishState: (s, m = {}) => publishState(s, m),
      publishStatus: (p, m = {}) => publishStatus(p, m),
    }),
    [publishState, publishStatus, runEngineMethod, store]
  );

  const start = useCallback((m = {}) => executeEngineCall('start', [m], { running: true, paused: false }, m, 10), [executeEngineCall]);
  const pause = useCallback((m = {}) => executeEngineCall('pause', [m], { running: false, paused: true }, m, 20), [executeEngineCall]);
  const resume = useCallback((m = {}) => executeEngineCall('resume', [m], { running: true, paused: false }, m, 10), [executeEngineCall]);
  const toggle = useCallback((m = {}) => (store.getStatus().running ? pause(m) : resume(m)), [pause, resume, store]);
  const step = useCallback((n = 1, m = {}) => executeEngineCall('step', [n, m], null, m, 5), [executeEngineCall]);
  const reset = useCallback((s = null, m = {}) => executeEngineCall('reset', [s, m], { running: false, paused: true }, m, 100), [executeEngineCall]);
  const setSpeed = useCallback((v, m = {}) => executeEngineCall('setSpeed', [v, m], { speed: v }, m, 0), [executeEngineCall]);
  const setParams = useCallback((p, m = {}) => executeEngineCall('setParams', [p, m], null, m, 0), [executeEngineCall]);
  const captureSnapshot = useCallback((m = {}) => executeEngineCall('captureSnapshot', [m], null, m, 0), [executeEngineCall]);
  const undo = useCallback((m = {}) => executeEngineCall('undo', [m], null, m, 25), [executeEngineCall]);
  const redo = useCallback((m = {}) => executeEngineCall('redo', [m], null, m, 25), [executeEngineCall]);
  const jumpToSnapshot = useCallback((id, m = {}) => executeEngineCall('jumpToSnapshot', [id, m], null, m, 80), [executeEngineCall]);
  const setSourceState = useCallback((s, m = {}) => executeEngineCall('setState', [s, m], null, m, 0), [executeEngineCall]);

  const batchCommands = useCallback(
    (commandsArray, meta = {}) => {
      if (!Array.isArray(commandsArray)) return Promise.reject(new Error('batchCommands expects an array of command functions'));
      return enqueueCommand(
        'batchCommands',
        async (ctx) => {
          return store.batch(async () => {
            const innerApi = createInnerApi(ctx.lifecycleToken);
            const results = [];
            for (const cmd of commandsArray) {
              if (typeof cmd !== 'function') throw new Error('Every batched command must be a function');
              results.push(await cmd(innerApi));
            }
            return results;
          });
        },
        { ...meta, priority: Number.isFinite(meta?.priority) ? meta.priority : 0, lifecycleToken: lifecycleTokenRef.current }
      );
    },
    [createInnerApi, enqueueCommand, store]
  );

  const transaction = useCallback(
    (fn, meta = {}) => {
      if (typeof fn !== 'function') return Promise.reject(new Error('transaction expects a function'));
      return enqueueCommand(
        'transaction',
        async (ctx) => {
          return store.batch(async () => {
            const innerApi = createInnerApi(ctx.lifecycleToken);
            return await fn(innerApi);
          });
        },
        { ...meta, priority: Number.isFinite(meta?.priority) ? meta.priority : 0, lifecycleToken: lifecycleTokenRef.current }
      );
    },
    [createInnerApi, enqueueCommand, store]
  );

  const refresh = useCallback((reason = 'refresh', payload = null) => syncFromSource(reason, payload, lifecycleTokenRef.current), [syncFromSource]);

  const unbind = useCallback(async () => {
    await detachSource({ disposeSource: autoDisposeSource });
    store.publishStatus({
      ...store.getStatus(),
      ready: false,
      running: false,
      paused: true,
      disposed: false,
      busy: false,
      error: null,
      lastUpdatedAt: nowMs(),
    });
  }, [autoDisposeSource, detachSource, store]);

  const cancelPendingCommands = useCallback((reason = 'Pending commands cleared') => {
  invalidateActiveAndQueue(reason, true);
}, [invalidateActiveAndQueue]);

  const clearPendingCommands = useCallback((reason = 'Pending commands cleared') => {
    invalidateActiveAndQueue(reason, true);
  }, [invalidateActiveAndQueue]);

  const subscribe = useCallback((listener, selector = null, isEqual = Object.is) => {
  if (typeof listener !== 'function') return () => {};

  if (typeof selector !== 'function') {
    return store.subscribe(listener);
  }

  let lastSlice = selector(store.getSnapshot());

  const wrapped = () => {
    const nextSlice = selector(store.getSnapshot());
    if (!isEqual(lastSlice, nextSlice)) {
      lastSlice = nextSlice;
      listener(nextSlice);
    }
  };

  return store.subscribe(wrapped);
}, [store]);

  /* ---------- Effects ---------- */
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    sourceRef.current = source;
  }, [source]);

  useEffect(() => {
    if (!autoBind) return undefined;

    let cancelled = false;
    void (async () => {
      if (!source || cancelled) return;
      await bindSource(source, sourceBindingKey);
    })();

    return () => {
      cancelled = true;
      void detachSource({ disposeSource: autoDisposeSource });
    };
  }, [autoBind, autoDisposeSource, bindSource, detachSource, source, sourceBindingKey]);

  useEffect(() => {
    return () => {
      if (!disposedRef.current) {
        void dispose({ allowAfterDispose: true });
      }
    };
  }, [dispose]);

  /* ---------- Return Object ---------- */
  return useMemo(
    () => ({
      state,
      status,
      revision,

      readState: () => maybeClone(store.getState(), shouldCloneReads),
      readStatus: () => maybeClone(store.getStatus(), shouldCloneReads),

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
      unbind,
      dispose,
      refresh,

      command: enqueueCommand,
      reportError,
      cancelPendingCommands,
      clearPendingCommands,
      sourceBindingKey,

      subscribe,
      on,
      subscribeEvent,
    }),
    [
      batchCommands,
      bindSource,
      captureSnapshot,
      cancelPendingCommands,
      clearPendingCommands,
      dispose,
      enqueueCommand,
      jumpToSnapshot,
      on,
      pause,
      redo,
      refresh,
      reportError,
      reset,
      resume,
      sessionKey,
      setParams,
      setSourceState,
      setSpeed,
      shouldCloneReads,
      start,
      state,
      status,
      step,
      subscribe,
      subscribeEvent,
      transaction,
      toggle,
      unbind,
      undo,
      revision,
      sourceBindingKey,
      store,
    ]
  );
}