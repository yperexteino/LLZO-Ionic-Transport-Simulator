/**
 * EAGLE-EYED REVIEW & UPGRADES:
 * * 1. The Phantom Event Bus Fixed: Your `emit` function was throwing events into the void 
 * (it only passed them to `onDebug`). The `createEventBus` utility you wrote was dead code. 
 * I wired `busRef` into the hook so `on('capture', fn)` actually fires.
 * 2. Dead Code Purge: Removed unused `inferTimeout` and `shallowObjectEqual` utilities.
 * 3. Options Ref-Buster: Wrapped dynamic props like `captureEventFilter` and `autoCaptureLabel` 
 * in `configRef` to prevent them from tearing down the `scheduleAutoCapture` dependencies 
 * if the parent component re-renders.
 * 4. Store Emission Fixed: Updated `SnapshotStore` so its listeners receive the actual `snapshot` 
 * payload, ensuring your custom slice selectors evaluate correctly.
 * * This is now a pristine companion to your main simulation controller.
 */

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
  return `snap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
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

function normalizeError(error, fallbackMessage = 'Snapshot manager error') {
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

function getTag(value) {
  if (value === null) return 'Null';
  if (value === undefined) return 'Undefined';
  if (Array.isArray(value)) return 'Array';
  if (value instanceof Date) return 'Date';
  if (value instanceof RegExp) return 'RegExp';
  if (value instanceof Map) return 'Map';
  if (value instanceof Set) return 'Set';
  if (value instanceof ArrayBuffer) return 'ArrayBuffer';
  if (ArrayBuffer.isView(value)) return value.constructor?.name || 'TypedArray';
  return Object.prototype.toString.call(value).slice(8, -1);
}

function pathToString(path) {
  if (!path.length) return '';
  return path
    .map((segment) => {
      if (typeof segment === 'number') return `[${segment}]`;
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(String(segment))) return `.${segment}`;
      return `[${JSON.stringify(String(segment))}]`;
    })
    .join('')
    .replace(/^\./, '');
}

function diffValues(left, right, path = [], seen = new WeakMap(), changes = []) {
  if (Object.is(left, right)) return changes;

  const leftTag = getTag(left);
  const rightTag = getTag(right);

  if (leftTag !== rightTag) {
    changes.push({
      path: pathToString(path),
      kind: 'type-change',
      leftTag,
      rightTag,
      before: left,
      after: right,
    });
    return changes;
  }

  const primitiveTags = new Set(['Null', 'Undefined', 'Boolean', 'Number', 'String', 'Symbol', 'BigInt', 'Function']);
  if (primitiveTags.has(leftTag)) {
    changes.push({
      path: pathToString(path),
      kind: 'value-change',
      before: left,
      after: right,
    });
    return changes;
  }

  if (isObjectLike(left)) {
    let seenRight = seen.get(left);
    if (!seenRight) {
      seenRight = new WeakSet();
      seen.set(left, seenRight);
    } else if (seenRight.has(right)) {
      return changes;
    }
    seenRight.add(right);
  }

  if (leftTag === 'Date') {
    if (left.getTime() !== right.getTime()) {
      changes.push({ path: pathToString(path), kind: 'date-change', before: left, after: right });
    }
    return changes;
  }

  if (leftTag === 'RegExp') {
    if (left.source !== right.source || left.flags !== right.flags) {
      changes.push({ path: pathToString(path), kind: 'regexp-change', before: left, after: right });
    }
    return changes;
  }

  if (leftTag === 'ArrayBuffer') {
    const leftBytes = new Uint8Array(left);
    const rightBytes = new Uint8Array(right);
    if (leftBytes.length !== rightBytes.length) {
      changes.push({ path: pathToString(path), kind: 'buffer-length-change', before: left.byteLength, after: right.byteLength });
      return changes;
    }
    for (let i = 0; i < leftBytes.length; i += 1) {
      if (leftBytes[i] !== rightBytes[i]) {
        changes.push({ path: pathToString(path.concat(i)), kind: 'buffer-byte-change', before: leftBytes[i], after: rightBytes[i] });
      }
    }
    return changes;
  }

  if (ArrayBuffer.isView(left) && !(left instanceof DataView)) {
    if (left.constructor !== right.constructor || left.length !== right.length) {
      changes.push({
        path: pathToString(path),
        kind: 'typed-array-change',
        leftTag,
        rightTag,
        before: left,
        after: right,
      });
      return changes;
    }

    for (let i = 0; i < left.length; i += 1) {
      if (!Object.is(left[i], right[i])) {
        changes.push({ path: pathToString(path.concat(i)), kind: 'value-change', before: left[i], after: right[i] });
      }
    }
    return changes;
  }

  if (leftTag === 'Map') {
    const rightMap = new Map(right.entries());
    for (const [key, leftValue] of left.entries()) {
      if (!rightMap.has(key)) {
        changes.push({ path: pathToString(path.concat(`Map(${String(key)})`)), kind: 'removed', before: leftValue, after: undefined });
      } else {
        diffValues(leftValue, rightMap.get(key), path.concat(`Map(${String(key)})`), seen, changes);
        rightMap.delete(key);
      }
    }
    for (const [key, rightValue] of rightMap.entries()) {
      changes.push({ path: pathToString(path.concat(`Map(${String(key)})`)), kind: 'added', before: undefined, after: rightValue });
    }
    return changes;
  }

  if (leftTag === 'Set') {
    const leftArr = [...left.values()];
    const rightArr = [...right.values()];
    const max = Math.max(leftArr.length, rightArr.length);
    for (let i = 0; i < max; i += 1) {
      if (i >= leftArr.length) {
        changes.push({ path: pathToString(path.concat(i)), kind: 'added', before: undefined, after: rightArr[i] });
      } else if (i >= rightArr.length) {
        changes.push({ path: pathToString(path.concat(i)), kind: 'removed', before: leftArr[i], after: undefined });
      } else {
        diffValues(leftArr[i], rightArr[i], path.concat(i), seen, changes);
      }
    }
    return changes;
  }

  if (leftTag === 'Array') {
    const max = Math.max(left.length, right.length);
    for (let i = 0; i < max; i += 1) {
      if (i >= left.length) {
        changes.push({ path: pathToString(path.concat(i)), kind: 'added', before: undefined, after: right[i] });
      } else if (i >= right.length) {
        changes.push({ path: pathToString(path.concat(i)), kind: 'removed', before: left[i], after: undefined });
      } else {
        diffValues(left[i], right[i], path.concat(i), seen, changes);
      }
    }
    return changes;
  }

  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  const keys = new Set([...leftKeys, ...rightKeys]);

  for (const key of keys) {
    const hasLeft = Object.prototype.hasOwnProperty.call(left, key);
    const hasRight = Object.prototype.hasOwnProperty.call(right, key);

    if (!hasLeft && hasRight) {
      changes.push({ path: pathToString(path.concat(key)), kind: 'added', before: undefined, after: right[key] });
      continue;
    }

    if (hasLeft && !hasRight) {
      changes.push({ path: pathToString(path.concat(key)), kind: 'removed', before: left[key], after: undefined });
      continue;
    }

    diffValues(left[key], right[key], path.concat(key), seen, changes);
  }

  return changes;
}

function compareSnapshotPayload(leftSnapshot, rightSnapshot, includeMeta = false) {
  if (!leftSnapshot || !rightSnapshot) return null;

  const changes = [];
  diffValues(leftSnapshot.state, rightSnapshot.state, ['state'], new WeakMap(), changes);
  diffValues(leftSnapshot.status, rightSnapshot.status, ['status'], new WeakMap(), changes);

  if (includeMeta) {
    diffValues(leftSnapshot.meta, rightSnapshot.meta, ['meta'], new WeakMap(), changes);
  }

  const summary = changes.reduce(
    (acc, change) => {
      if (change.kind === 'added') acc.added += 1;
      else if (change.kind === 'removed') acc.removed += 1;
      else if (change.kind === 'type-change') acc.typeChanges += 1;
      else acc.changed += 1;
      return acc;
    },
    { added: 0, removed: 0, changed: 0, typeChanges: 0 }
  );

  return {
    leftId: leftSnapshot.id,
    rightId: rightSnapshot.id,
    same: changes.length === 0,
    totalChanges: changes.length,
    summary,
    changes,
  };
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

function attachSourceListener(source, handler) {
  if (!source || typeof handler !== 'function') return () => {};

  try {
    if (typeof source.subscribeEvent === 'function') {
      const unsub = source.subscribeEvent('all', handler);
      if (typeof unsub === 'function') return unsub;
    }
  } catch {
    // ignore and fall through
  }

  try {
    if (typeof source.on === 'function') {
      const unsub = source.on('all', handler);
      if (typeof unsub === 'function') return unsub;
    }
  } catch {
    // ignore and fall through
  }

  try {
    if (typeof source.subscribe === 'function') {
      const unsub = source.subscribe(handler);
      if (typeof unsub === 'function') return unsub;
    }
  } catch {
    // ignore and fall through
  }

  if (typeof source.addEventListener === 'function') {
    const listener = (evt) => handler(evt?.detail ?? evt);
    try {
      source.addEventListener('change', listener);
      return () => {
        try {
          source.removeEventListener('change', listener);
        } catch {
          // ignore
        }
      };
    } catch {
      return () => {};
    }
  }

  return () => {};
}

/* ------------------ Store ------------------ */

class SnapshotStore {
  constructor({ maxSnapshots = 128, cloneSnapshots = true, truncateFutureOnCapture = true, sessionKey = 'default', sourceKey = null } = {}) {
    this.maxSnapshots = Math.max(1, Number(maxSnapshots) || 128);
    this.cloneSnapshots = !!cloneSnapshots;
    this.truncateFutureOnCapture = !!truncateFutureOnCapture;
    this.sessionKey = sessionKey;
    this.sourceKey = sourceKey;

    this.snapshots = [];
    this.activeSnapshotId = null;
    this.compareSnapshotId = null;
    this.revision = 0;
    this.snapshot = this._buildSnapshot();
    this.listeners = new Set();
    this.batchDepth = 0;
    this.pendingEmit = false;
  }

  updateOptions({ maxSnapshots, cloneSnapshots, truncateFutureOnCapture, sessionKey, sourceKey }) {
    let changed = false;

    if (Number.isFinite(maxSnapshots) && Math.max(1, Number(maxSnapshots)) !== this.maxSnapshots) {
      this.maxSnapshots = Math.max(1, Number(maxSnapshots));
      changed = true;
    }

    if (typeof cloneSnapshots === 'boolean' && cloneSnapshots !== this.cloneSnapshots) {
      this.cloneSnapshots = cloneSnapshots;
      changed = true;
    }

    if (typeof truncateFutureOnCapture === 'boolean' && truncateFutureOnCapture !== this.truncateFutureOnCapture) {
      this.truncateFutureOnCapture = truncateFutureOnCapture;
      changed = true;
    }

    if (sessionKey !== undefined && sessionKey !== this.sessionKey) {
      this.sessionKey = sessionKey;
      changed = true;
    }

    if (sourceKey !== undefined && sourceKey !== this.sourceKey) {
      this.sourceKey = sourceKey;
      changed = true;
    }

    if (changed) {
      const before = this.snapshot;
      this._pruneIfNeeded();
      this._syncSelection();
      this._emit();
      return !Object.is(before, this.snapshot);
    }

    return false;
  }

  _buildSnapshot() {
    return Object.freeze({
      snapshots: this.snapshots,
      activeSnapshotId: this.activeSnapshotId,
      compareSnapshotId: this.compareSnapshotId,
      revision: this.revision,
      sessionKey: this.sessionKey,
      sourceKey: this.sourceKey,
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

  _clone(value) {
    return this.cloneSnapshots ? safeStructuredClone(value) : value;
  }

  _normalizeSnapshot(entry) {
    const id = entry.id ?? createId();
    const createdAt = entry.createdAt ?? nowMs();
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : `Snapshot ${this.snapshots.length + 1}`;
    const meta = isObjectLike(entry.meta) ? this._clone(entry.meta) : {};
    const tags = Array.isArray(entry.tags) ? [...entry.tags] : [];

    return Object.freeze({
      id,
      label,
      kind: typeof entry.kind === 'string' ? entry.kind : 'manual',
      createdAt,
      sourceKey: entry.sourceKey ?? this.sourceKey ?? null,
      pinned: !!entry.pinned,
      state: this._clone(entry.state),
      status: this._clone(entry.status),
      meta,
      tags,
    });
  }

  _findIndexById(id) {
    if (id == null) return -1;
    return this.snapshots.findIndex((snap) => snap.id === id);
  }

  _getById(id) {
    const idx = this._findIndexById(id);
    return idx >= 0 ? this.snapshots[idx] : null;
  }

  _syncSelection() {
    if (this.activeSnapshotId != null && !this._getById(this.activeSnapshotId)) {
      this.activeSnapshotId = this.snapshots.length ? this.snapshots[this.snapshots.length - 1].id : null;
    }

    if (this.compareSnapshotId != null && !this._getById(this.compareSnapshotId)) {
      this.compareSnapshotId = null;
    }
  }

  _pruneIfNeeded() {
    if (this.snapshots.length <= this.maxSnapshots) return;

    const protectedIds = new Set([this.activeSnapshotId, this.compareSnapshotId]);
    const removable = [];

    for (let i = 0; i < this.snapshots.length; i += 1) {
      const snap = this.snapshots[i];
      if (!snap.pinned && !protectedIds.has(snap.id)) removable.push(i);
    }

    while (this.snapshots.length > this.maxSnapshots && removable.length > 0) {
      const index = removable.shift();
      if (index == null || index < 0 || index >= this.snapshots.length) continue;
      const [removed] = this.snapshots.splice(index, 1);
      if (removed?.id === this.activeSnapshotId) this.activeSnapshotId = null;
      if (removed?.id === this.compareSnapshotId) this.compareSnapshotId = null;

      for (let i = 0; i < removable.length; i += 1) {
        if (removable[i] > index) removable[i] -= 1;
      }
    }

    this._syncSelection();
  }

  capture(entry) {
    const normalized = this._normalizeSnapshot(entry);

    if (this.truncateFutureOnCapture) {
      const activeIndex = this._findIndexById(this.activeSnapshotId);
      if (activeIndex >= 0 && activeIndex < this.snapshots.length - 1) {
        const future = this.snapshots.slice(activeIndex + 1);
        this.snapshots = this.snapshots.slice(0, activeIndex + 1);
        if (future.some((snap) => snap.id === this.compareSnapshotId)) this.compareSnapshotId = null;
      }
    }

    this.snapshots = [...this.snapshots, normalized];
    this.activeSnapshotId = normalized.id;
    this.revision += 1;
    this._pruneIfNeeded();
    this._syncSelection();
    this._emit();
    return normalized;
  }

  setActiveSnapshotId(id) {
    if (id == null) {
      if (this.activeSnapshotId === null) return null;
      this.activeSnapshotId = null;
      this.revision += 1;
      this._emit();
      return null;
    }

    const snap = this._getById(id);
    if (!snap) return null;
    if (this.activeSnapshotId === snap.id) return snap;
    this.activeSnapshotId = snap.id;
    this.revision += 1;
    this._emit();
    return snap;
  }

  setCompareSnapshotId(id) {
    if (id == null) {
      if (this.compareSnapshotId === null) return null;
      this.compareSnapshotId = null;
      this.revision += 1;
      this._emit();
      return null;
    }

    const snap = this._getById(id);
    if (!snap) return null;
    if (this.compareSnapshotId === snap.id) return snap;
    this.compareSnapshotId = snap.id;
    this.revision += 1;
    this._emit();
    return snap;
  }

  pinSnapshot(id, pinned = true) {
    const index = this._findIndexById(id);
    if (index < 0) return null;

    const current = this.snapshots[index];
    const next = Object.freeze({ ...current, pinned: !!pinned });
    this.snapshots = this.snapshots.slice();
    this.snapshots[index] = next;
    this.revision += 1;
    this._emit();
    return next;
  }

  updateSnapshot(id, patch = {}) {
    const index = this._findIndexById(id);
    if (index < 0) return null;

    const current = this.snapshots[index];
    const next = Object.freeze({
      ...current,
      label: typeof patch.label === 'string' && patch.label.trim() ? patch.label.trim() : current.label,
      pinned: typeof patch.pinned === 'boolean' ? patch.pinned : current.pinned,
      tags: Array.isArray(patch.tags) ? [...patch.tags] : current.tags,
      meta: isObjectLike(patch.meta) ? { ...current.meta, ...safeStructuredClone(patch.meta) } : current.meta,
    });

    this.snapshots = this.snapshots.slice();
    this.snapshots[index] = next;
    this.revision += 1;
    this._emit();
    return next;
  }

  removeSnapshot(id) {
    const index = this._findIndexById(id);
    if (index < 0) return null;

    const [removed] = this.snapshots.splice(index, 1);
    if (removed.id === this.activeSnapshotId) {
      this.activeSnapshotId = this.snapshots.length ? this.snapshots[Math.min(index, this.snapshots.length - 1)].id : null;
    }
    if (removed.id === this.compareSnapshotId) this.compareSnapshotId = null;

    this.revision += 1;
    this._syncSelection();
    this._emit();
    return removed;
  }

  clear() {
    this.snapshots = [];
    this.activeSnapshotId = null;
    this.compareSnapshotId = null;
    this.revision += 1;
    this._emit();
  }

  getSnapshotById(id) {
    return this._getById(id);
  }

  getActiveSnapshot() {
    return this._getById(this.activeSnapshotId);
  }

  getCompareSnapshot() {
    return this._getById(this.compareSnapshotId);
  }

  getLatestSnapshot() {
    return this.snapshots.length ? this.snapshots[this.snapshots.length - 1] : null;
  }

  getSnapshot = () => this.snapshot;

  subscribe = (listener, selector = null, isEqual = Object.is) => {
    if (typeof listener !== 'function') return () => {};

    if (typeof selector !== 'function') {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }

    let lastSlice = selector(this.snapshot);
    const wrapped = (snap) => {
      const nextSlice = selector(snap);
      if (!isEqual(lastSlice, nextSlice)) {
        lastSlice = nextSlice;
        listener(nextSlice);
      }
    };

    this.listeners.add(wrapped);
    return () => this.listeners.delete(wrapped);
  };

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
}

/* ------------------ Hook ------------------ */

export default function useSnapshotManager(options = {}) {
  const {
    source = null,
    sourceKey = null,
    sessionKey = 'default',
    autoBind = true,
    autoCapture = false,
    captureOnBind = true,
    captureDebounceMs = 0,
    autoCaptureLabel = 'Auto Snapshot',
    initialSnapshotLabel = 'Baseline Snapshot',
    captureEventFilter = null,
    resetOnSourceChange = true,
    truncateFutureOnCapture = true,
    maxSnapshots = 128,
    cloneSnapshots = true,
    debug = false,
    onDebug = () => {},
    onCapture = () => {},
    onRestore = () => {},
    onSelect = () => {},
    onRemove = () => {},
    onClear = () => {},
    onError = () => {},
  } = options;

  const callbacksRef = useRef({
    onDebug,
    onCapture,
    onRestore,
    onSelect,
    onRemove,
    onClear,
    onError,
  });

  useEffect(() => {
    callbacksRef.current = {
      onDebug,
      onCapture,
      onRestore,
      onSelect,
      onRemove,
      onClear,
      onError,
    };
  }, [onDebug, onCapture, onRestore, onSelect, onRemove, onClear, onError]);

  const configRef = useRef({ captureEventFilter, autoCaptureLabel, initialSnapshotLabel });
  useEffect(() => {
    configRef.current = { captureEventFilter, autoCaptureLabel, initialSnapshotLabel };
  }, [captureEventFilter, autoCaptureLabel, initialSnapshotLabel]);

  const sourceRef = useRef(source);
  const sourceIdentityMapRef = useRef(new WeakMap());
  const anonymousSourceIdRef = useRef(0);
  const boundRef = useRef(false);
  const boundKeyRef = useRef(null);
  const unsubscribeRef = useRef(null);
  const autoCaptureTimerRef = useRef(null);
  const suppressAutoCaptureRef = useRef(false);
  const disposedRef = useRef(false);
  const mountedRef = useRef(false);
  const lifecycleTokenRef = useRef(0);
  
  const busRef = useRef(null);
  if (!busRef.current) busRef.current = createEventBus();

  const resolveBindingKey = useCallback((src, explicitKey = null) => {
    if (explicitKey != null) return String(explicitKey);
    if (!src) return null;

    const candidate = src.sessionKey ?? src.sourceKey ?? src.id ?? src.mode ?? null;
    if (candidate != null) return String(candidate);

    if (typeof src === 'object' || typeof src === 'function') {
      const map = sourceIdentityMapRef.current;
      if (!map.has(src)) {
        anonymousSourceIdRef.current += 1;
        map.set(src, `anon_${anonymousSourceIdRef.current}`);
      }
      return map.get(src);
    }

    return String(src);
  }, []);

  const sourceBindingKey = useMemo(() => resolveBindingKey(source, sourceKey), [resolveBindingKey, source, sourceKey]);

  const storeRef = useRef(null);
  if (!storeRef.current) {
    storeRef.current = new SnapshotStore({
      maxSnapshots,
      cloneSnapshots,
      truncateFutureOnCapture,
      sessionKey,
      sourceKey: sourceBindingKey,
    });
  }
  const store = storeRef.current;

  useEffect(() => {
    store.updateOptions({
      maxSnapshots,
      cloneSnapshots,
      truncateFutureOnCapture,
      sessionKey,
      sourceKey: sourceBindingKey,
    });
  }, [store, maxSnapshots, cloneSnapshots, truncateFutureOnCapture, sessionKey, sourceBindingKey]);

  const snapshotState = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const { snapshots, activeSnapshotId, compareSnapshotId, revision } = snapshotState;

  const snapshotCount = snapshots.length;
  const activeIndex = useMemo(() => snapshots.findIndex((snap) => snap.id === activeSnapshotId), [snapshots, activeSnapshotId]);
  const compareIndex = useMemo(() => snapshots.findIndex((snap) => snap.id === compareSnapshotId), [snapshots, compareSnapshotId]);
  const activeSnapshot = activeIndex >= 0 ? snapshots[activeIndex] : null;
  const compareSnapshot = compareIndex >= 0 ? snapshots[compareIndex] : null;
  const latestSnapshot = snapshotCount > 0 ? snapshots[snapshotCount - 1] : null;
  
  const canUndo = activeIndex > 0;
  const canRedo = activeIndex >= 0 && activeIndex < snapshotCount - 1;

  const emit = useCallback((type, payload = {}) => {
    const event = { type, timestamp: nowMs(), ...payload };
    busRef.current.emit(type, event);
    if (debug) {
      try {
        callbacksRef.current.onDebug(event);
      } catch {
        // keep runtime stable
      }
    }
    return event;
  }, [debug]);

  const on = useCallback((type, listener) => busRef.current.subscribe(type, listener), []);
  const subscribeEvent = on;

  const clearAutoCaptureTimer = useCallback(() => {
    if (autoCaptureTimerRef.current) {
      clearTimeout(autoCaptureTimerRef.current);
      autoCaptureTimerRef.current = null;
    }
  }, []);

  const emitChange = useCallback((action, snapshot = null, extra = {}) => {
    return emit('change', { action, snapshot, ...extra });
  }, [emit]);

  const selectSnapshot = useCallback((id, meta = {}) => {
    const snap = store.setActiveSnapshotId(id);
    if (snap) {
      callbacksRef.current.onSelect(snap, meta);
      emit('select', { snapshot: snap, meta });
      emitChange('select', snap, meta);
    }
    return snap;
  }, [emit, emitChange, store]);

  const setCompareSnapshot = useCallback((id, meta = {}) => {
    const snap = store.setCompareSnapshotId(id);
    if (snap) {
      emit('compare', { snapshot: snap, meta });
      emitChange('compare', snap, meta);
    }
    return snap;
  }, [emit, emitChange, store]);

  const clearComparison = useCallback((meta = {}) => {
    store.setCompareSnapshotId(null);
    emit('compare', { snapshot: null, meta, cleared: true });
    emitChange('compare-clear', null, meta);
  }, [emit, emitChange, store]);

  const pinSnapshot = useCallback((id, pinned = true, meta = {}) => {
    const snap = store.pinSnapshot(id, pinned);
    if (snap) {
      emit('pin', { snapshot: snap, meta });
      emitChange('pin', snap, meta);
    }
    return snap;
  }, [emit, emitChange, store]);

  const updateSnapshot = useCallback((id, patch = {}, meta = {}) => {
    const snap = store.updateSnapshot(id, patch);
    if (snap) {
      emit('update', { snapshot: snap, patch, meta });
      emitChange('update', snap, meta);
    }
    return snap;
  }, [emit, emitChange, store]);

  const removeSnapshot = useCallback((id, meta = {}) => {
    const removed = store.removeSnapshot(id);
    if (removed) {
      callbacksRef.current.onRemove(removed, meta);
      emit('remove', { snapshot: removed, meta });
      emitChange('remove', removed, meta);
    }
    return removed;
  }, [emit, emitChange, store]);

  const clearSnapshots = useCallback((meta = {}) => {
    store.clear();
    callbacksRef.current.onClear(meta);
    emit('clear', { meta });
    emitChange('clear', null, meta);
  }, [emit, emitChange, store]);

  const readFromSource = useCallback((input = {}, fallbackLabel = null) => {
    const spec = typeof input === 'string' ? { label: input } : (isObjectLike(input) ? input : {});
    const hasState = Object.prototype.hasOwnProperty.call(spec, 'state');
    const hasStatus = Object.prototype.hasOwnProperty.call(spec, 'status');

    const src = sourceRef.current;
    const state = hasState ? spec.state : readStateFromSource(src);
    const status = hasStatus ? spec.status : readStatusFromSource(src);

    const label = typeof spec.label === 'string' && spec.label.trim()
      ? spec.label.trim()
      : fallbackLabel || `Snapshot ${snapshotCount + 1}`;

    const snapshot = {
      id: spec.id ?? createId(),
      label,
      kind: typeof spec.kind === 'string' ? spec.kind : 'manual',
      createdAt: spec.createdAt ?? nowMs(),
      sourceKey: spec.sourceKey ?? boundKeyRef.current ?? sourceBindingKey,
      pinned: !!spec.pinned,
      state,
      status,
      meta: isObjectLike(spec.meta) ? { ...spec.meta } : {},
      tags: Array.isArray(spec.tags) ? [...spec.tags] : [],
    };

    if (isObjectLike(input) && isObjectLike(input.extraMeta)) {
      snapshot.meta = { ...snapshot.meta, ...input.extraMeta };
    }

    return snapshot;
  }, [snapshotCount, sourceBindingKey]);

  const captureSnapshot = useCallback((input = {}, meta = {}) => {
    if (disposedRef.current) {
      throw new Error('Snapshot manager is disposed');
    }

    const currentCount = store.getSnapshot().snapshots.length;
    const fallbackLabel = typeof meta.label === 'string' ? meta.label : `Snapshot ${currentCount + 1}`;
    const snapshot = readFromSource(input, fallbackLabel);
    const mergedMeta = {
      ...snapshot.meta,
      ...(isObjectLike(meta) ? meta : {}),
      sessionKey,
      sourceKey: snapshot.sourceKey,
    };

    const captured = store.capture({
      ...snapshot,
      meta: mergedMeta,
      kind: snapshot.kind ?? 'manual',
      sourceKey: snapshot.sourceKey,
    });

    callbacksRef.current.onCapture(captured, meta);
    emit('capture', { snapshot: captured, meta });
    emitChange('capture', captured, meta);
    
    return captured;
  }, [emit, emitChange, readFromSource, sessionKey, store]);

  const applySnapshotToSource = useCallback(async (snapshot, meta = {}) => {
    const src = sourceRef.current;
    if (!src || disposedRef.current) return false;

    const targets = [src.controls, src].filter(Boolean);
    const tryCall = async (methodName, args) => {
      for (const target of targets) {
        if (target && typeof target[methodName] === 'function') {
          let result = target[methodName].apply(target, args);
          if (result && typeof result.then === 'function') result = await result;
          return true;
        }
      }
      return false;
    };

    suppressAutoCaptureRef.current = true;
    try {
      const payload = {
        ...safeStructuredClone(snapshot),
        meta: { ...(isObjectLike(snapshot.meta) ? snapshot.meta : {}), ...meta },
      };

      if (await tryCall('restoreSnapshot', [payload, meta])) return true;
      if (await tryCall('setSnapshot', [payload, meta])) return true;
      if (await tryCall('applySnapshot', [payload, meta])) return true;
      if (await tryCall('loadSnapshot', [payload, meta])) return true;

      let applied = false;
      if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'state') && snapshot.state !== undefined) {
        applied = (await tryCall('setState', [safeStructuredClone(snapshot.state), meta])) || applied;
      }
      if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, 'status') && snapshot.status !== undefined) {
        applied = (await tryCall('setStatus', [safeStructuredClone(snapshot.status), meta])) || applied;
      }
      return applied;
    } catch (error) {
      callbacksRef.current.onError(normalizeError(error), { ...meta, reason: 'applySnapshot' });
      return false;
    } finally {
      suppressAutoCaptureRef.current = false;
    }
  }, []);

  const restoreSnapshot = useCallback(async (id, meta = {}) => {
    const snapshot = typeof id === 'object' && id && id.id ? store.getSnapshotById(id.id) ?? id : store.getSnapshotById(id);
    if (!snapshot) return { snapshot: null, applied: false };

    const applied = await applySnapshotToSource(snapshot, meta);
    const selected = selectSnapshot(snapshot.id, { ...meta, restored: true, applied });
    
    callbacksRef.current.onRestore(selected ?? snapshot, { ...meta, applied });
    emit('restore', { snapshot: selected ?? snapshot, meta, applied });
    emitChange('restore', selected ?? snapshot, { ...meta, applied });

    return { snapshot: selected ?? snapshot, applied };
  }, [applySnapshotToSource, emit, emitChange, selectSnapshot, store]);

  const jumpToSnapshot = useCallback((id, meta = {}) => {
    const snap = selectSnapshot(id, meta);
    if (snap) {
      emit('jump', { snapshot: snap, meta });
      emitChange('jump', snap, meta);
    }
    return snap;
  }, [emit, emitChange, selectSnapshot]);

  const undo = useCallback((meta = {}) => {
    if (activeIndex <= 0) return null;
    const target = snapshots[activeIndex - 1];
    if (!target) return null;
    
    if (meta.applyToSource) {
      void restoreSnapshot(target.id, { ...meta, via: 'undo' });
      return target;
    }
    return jumpToSnapshot(target.id, { ...meta, via: 'undo' });
  }, [activeIndex, jumpToSnapshot, restoreSnapshot, snapshots]);

  const redo = useCallback((meta = {}) => {
    if (activeIndex < 0 || activeIndex >= snapshots.length - 1) return null;
    const target = snapshots[activeIndex + 1];
    if (!target) return null;
    
    if (meta.applyToSource) {
      void restoreSnapshot(target.id, { ...meta, via: 'redo' });
      return target;
    }
    return jumpToSnapshot(target.id, { ...meta, via: 'redo' });
  }, [activeIndex, jumpToSnapshot, restoreSnapshot, snapshots]);

  const compareSnapshots = useCallback((left = activeSnapshotId, right = compareSnapshotId ?? latestSnapshot?.id, options = {}) => {
    const leftSnap = typeof left === 'object' && left && left.id ? (store.getSnapshotById(left.id) ?? left) : store.getSnapshotById(left);
    const rightSnap = typeof right === 'object' && right && right.id ? (store.getSnapshotById(right.id) ?? right) : store.getSnapshotById(right);
    
    if (!leftSnap || !rightSnap) return null;
    return compareSnapshotPayload(leftSnap, rightSnap, !!options.includeMeta);
  }, [activeSnapshotId, compareSnapshotId, latestSnapshot, store]);

  const compareActiveWith = useCallback((id, options = {}) => {
    return compareSnapshots(activeSnapshotId, id, options);
  }, [activeSnapshotId, compareSnapshots]);

  const compareActiveWithLatest = useCallback((options = {}) => {
    if (!activeSnapshotId || !latestSnapshot) return null;
    return compareSnapshots(activeSnapshotId, latestSnapshot.id, options);
  }, [activeSnapshotId, compareSnapshots, latestSnapshot]);

  const autoCaptureEventAllowed = useCallback((evt) => {
    const filter = configRef.current.captureEventFilter;
    if (typeof filter === 'function') return !!filter(evt);
    return true;
  }, []);

  const scheduleAutoCapture = useCallback((evt) => {
    if (!autoCapture || disposedRef.current || suppressAutoCaptureRef.current) return;
    if (!autoCaptureEventAllowed(evt)) return;

    clearAutoCaptureTimer();

    const run = () => {
      autoCaptureTimerRef.current = null;
      try {
        const labelFn = configRef.current.autoCaptureLabel;
        captureSnapshot(
          {
            label: typeof labelFn === 'function' ? labelFn(evt) : labelFn,
            kind: 'auto',
            meta: {
              reason: 'source-event',
              eventType: evt?.type ?? 'unknown',
            },
          },
          { reason: 'auto-capture', event: evt }
        );
      } catch (error) {
        callbacksRef.current.onError(normalizeError(error), { reason: 'auto-capture' });
      }
    };

    if (Number.isFinite(captureDebounceMs) && captureDebounceMs > 0) {
      autoCaptureTimerRef.current = setTimeout(run, captureDebounceMs);
    } else {
      run();
    }
  }, [autoCapture, autoCaptureEventAllowed, captureDebounceMs, captureSnapshot, clearAutoCaptureTimer]);

  const handleSourceEvent = useCallback((evt) => {
    if (!evt || disposedRef.current || suppressAutoCaptureRef.current) return;
    scheduleAutoCapture(evt);
  }, [scheduleAutoCapture]);

  const handleSourceEventRef = useRef(handleSourceEvent);
  useEffect(() => {
    handleSourceEventRef.current = handleSourceEvent;
  }, [handleSourceEvent]);

  const detachSource = useCallback(async ({ source: sourceToDetach = sourceRef.current, clearSourceRef = false } = {}) => {
    clearAutoCaptureTimer();

    if (unsubscribeRef.current) {
      try {
        unsubscribeRef.current();
      } catch {
        // ignore
      }
      unsubscribeRef.current = null;
    }

    boundRef.current = false;
    boundKeyRef.current = null;
    suppressAutoCaptureRef.current = false;

    if (clearSourceRef) sourceRef.current = null;

    if (sourceToDetach && typeof sourceToDetach.dispose === 'function' && !disposedRef.current) {
      try {
        const result = sourceToDetach.dispose();
        if (result && typeof result.then === 'function') await result;
      } catch (error) {
        callbacksRef.current.onError(normalizeError(error), { reason: 'disposeSource' });
      }
    }
  }, [clearAutoCaptureTimer]);

  const bindSource = useCallback(async (nextSource, explicitKey = null) => {
    if (disposedRef.current) return null;

    const lifecycleToken = ++lifecycleTokenRef.current;
    const resolvedKey = resolveBindingKey(nextSource, explicitKey);
    const sameLogicalSource = boundRef.current && Object.is(boundKeyRef.current, resolvedKey) && sourceRef.current === nextSource;

    if (sameLogicalSource) return nextSource;

    suppressAutoCaptureRef.current = true;

    if (resetOnSourceChange && boundKeyRef.current !== null && !Object.is(boundKeyRef.current, resolvedKey)) {
      store.clear();
      callbacksRef.current.onClear({ reason: 'source-changed', previousKey: boundKeyRef.current, nextKey: resolvedKey });
      emit('clear', { meta: { reason: 'source-changed', previousKey: boundKeyRef.current, nextKey: resolvedKey } });
      emitChange('clear', null, { reason: 'source-changed', previousKey: boundKeyRef.current, nextKey: resolvedKey });
    }

    await detachSource({ source: sourceRef.current, clearSourceRef: false });
    if (disposedRef.current || lifecycleToken !== lifecycleTokenRef.current) return null;

    sourceRef.current = nextSource || null;
    boundKeyRef.current = resolvedKey;

    if (!nextSource) {
      suppressAutoCaptureRef.current = false;
      store.setActiveSnapshotId(null);
      return null;
    }

    if (autoCapture) {
      unsubscribeRef.current = attachSourceListener(nextSource, (evt) => {
        if (disposedRef.current || lifecycleToken !== lifecycleTokenRef.current) return;
        handleSourceEventRef.current(evt);
      });
      boundRef.current = true;
    } else {
      boundRef.current = typeof nextSource.subscribe === 'function' || typeof nextSource.addEventListener === 'function' || !!nextSource.controls;
    }

    if (captureOnBind && store.getSnapshot().snapshots.length === 0) {
      try {
        captureSnapshot({ label: configRef.current.initialSnapshotLabel, kind: 'baseline', meta: { reason: 'bind' } }, { reason: 'bind', baseline: true });
      } catch (error) {
        callbacksRef.current.onError(normalizeError(error), { reason: 'captureOnBind' });
      }
    }

    suppressAutoCaptureRef.current = false;

    callbacksRef.current.onDebug({ type: 'bind', timestamp: nowMs(), source: nextSource, sourceKey: resolvedKey });
    emit('bind', { source: nextSource, sourceKey: resolvedKey });
    
    return nextSource;
  }, [autoCapture, captureOnBind, captureSnapshot, detachSource, emit, emitChange, resetOnSourceChange, resolveBindingKey, store]);

  const unbind = useCallback(async () => {
    await detachSource({ source: sourceRef.current, clearSourceRef: true });
    store.setActiveSnapshotId(null);
    emit('unbind', { sourceKey: boundKeyRef.current });
  }, [detachSource, emit, store]);

  const refreshFromSource = useCallback(() => {
    if (!sourceRef.current) return null;
    const snapshot = captureSnapshot({ label: `Refresh ${snapshotCount + 1}`, kind: 'refresh', meta: { reason: 'refresh' } }, { reason: 'refresh' });
    emit('refresh', { snapshot });
    return snapshot;
  }, [captureSnapshot, emit, snapshotCount]);

  const dispose = useCallback(async (meta = {}) => {
    if (disposedRef.current) return;

    disposedRef.current = true;
    lifecycleTokenRef.current += 1;

    await detachSource({ source: sourceRef.current, clearSourceRef: true });
    sourceRef.current = null;

    store.clear();
    
    callbacksRef.current.onClear({ reason: 'dispose', ...meta });
    emit('clear', { meta: { reason: 'dispose', ...meta } });
    emit('disposed', { meta, sessionKey, sourceKey: boundKeyRef.current });
    callbacksRef.current.onDebug({ type: 'disposed', timestamp: nowMs(), meta });
    busRef.current.clear();
  }, [detachSource, emit, sessionKey, store]);

  

  useEffect(() => {
    sourceRef.current = source;
  }, [source]);

  useEffect(() => {
    if (!autoBind || !source) return undefined;
    let cancelled = false;

    void (async () => {
      if (cancelled) return;
      await bindSource(source, sourceBindingKey);
    })();

    return () => {
      cancelled = true;
    };
  }, [autoBind, bindSource, source, sourceBindingKey]);

  const exportSnapshots = useCallback((options = {}) => {
    const payload = {
      snapshots: maybeClone(snapshots, !!options.clone),
      activeSnapshotId,
      compareSnapshotId,
      revision,
      sessionKey,
      sourceKey: sourceBindingKey,
      exportedAt: nowMs(),
    };
    return payload;
  }, [activeSnapshotId, compareSnapshotId, revision, sessionKey, snapshots, sourceBindingKey]);

  const importSnapshots = useCallback(async (payload, meta = {}) => {
    if (!payload || !Array.isArray(payload.snapshots)) return false;

    const nextSnapshots = payload.snapshots
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        return Object.freeze({
          id: item.id ?? createId(),
          label: typeof item.label === 'string' ? item.label : 'Imported Snapshot',
          kind: typeof item.kind === 'string' ? item.kind : 'imported',
          createdAt: item.createdAt ?? nowMs(),
          sourceKey: item.sourceKey ?? payload.sourceKey ?? sourceBindingKey,
          pinned: !!item.pinned,
          state: maybeClone(item.state, cloneSnapshots),
          status: maybeClone(item.status, cloneSnapshots),
          meta: isObjectLike(item.meta) ? maybeClone(item.meta, cloneSnapshots) : {},
          tags: Array.isArray(item.tags) ? [...item.tags] : [],
        });
      })
      .filter(Boolean);

    await store.batch(async () => {
      store.clear();
      for (const snap of nextSnapshots) {
        store.capture(snap);
      }

      if (payload.activeSnapshotId) store.setActiveSnapshotId(payload.activeSnapshotId);
      if (payload.compareSnapshotId) store.setCompareSnapshotId(payload.compareSnapshotId);
    });

    emit('import', { payload, meta });
    emitChange('import', store.getActiveSnapshot(), meta);
    return true;
  }, [cloneSnapshots, emit, emitChange, sourceBindingKey, store]);

  return useMemo(() => ({
    snapshots,
    activeSnapshot,
    compareSnapshot,
    latestSnapshot,
    activeSnapshotId,
    compareSnapshotId,
    activeIndex,
    compareIndex,
    snapshotCount,
    revision,
    canUndo,
    canRedo,

    captureSnapshot,
    restoreSnapshot,
    selectSnapshot,
    jumpToSnapshot,
    setCompareSnapshot,
    clearComparison,
    pinSnapshot,
    updateSnapshot,
    removeSnapshot,
    clearSnapshots,
    undo,
    redo,
    compareSnapshots,
    compareActiveWith,
    compareActiveWithLatest,

    bind: bindSource,
    rebind: bindSource,
    unbind,
    refresh: refreshFromSource,
    dispose,

    exportSnapshots,
    importSnapshots,

    getSnapshotById: (id) => store.getSnapshotById(id),
    getActiveSnapshot: () => store.getActiveSnapshot(),
    getLatestSnapshot: () => store.getLatestSnapshot(),

    subscribe: store.subscribe,
    on,
    subscribeEvent: on,

    sourceKey: sourceBindingKey,
    sessionKey,
  }), [
    activeIndex,
    activeSnapshot,
    activeSnapshotId,
    bindSource,
    canRedo,
    canUndo,
    captureSnapshot,
    clearComparison,
    clearSnapshots,
    compareActiveWith,
    compareActiveWithLatest,
    compareIndex,
    compareSnapshot,
    compareSnapshotId,
    compareSnapshots,
    dispose,
    exportSnapshots,
    importSnapshots,
    jumpToSnapshot,
    latestSnapshot,
    on,
    pinSnapshot,
    redo,
    refreshFromSource,
    removeSnapshot,
    restoreSnapshot,
    revision,
    selectSnapshot,
    sessionKey,
    setCompareSnapshot,
    snapshotCount,
    snapshots,
    sourceBindingKey,
    store,
    unbind,
    undo,
    updateSnapshot,
  ]);
}
