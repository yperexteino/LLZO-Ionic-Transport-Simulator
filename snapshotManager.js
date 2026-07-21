/**
 * engine/snapshot/snapshotManager.js
 *
 * Snapshot/history manager for engine state.
 * Optimized for:
 * - object trees
 * - TypedArray-heavy simulation state
 * - branching history
 * - undo / redo / compare
 * - persistence hooks
 */

class SnapshotManagerError extends Error {
  constructor(message, code = 'SNAPSHOT_MANAGER_ERROR') {
    super(message);
    this.name = 'SnapshotManagerError';
    this.code = code;
  }
}

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

function isPlainObject(value) {
  if (!isObjectLike(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function nowIso() {
  return new Date().toISOString();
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
  return deepClone(value);
}

function deepClone(value, seen = new WeakMap()) {
  if (!isObjectLike(value)) return value;

  if (seen.has(value)) return seen.get(value);

  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);

  if (value instanceof Error) {
    const err = new Error(value.message);
    err.name = value.name;
    err.stack = value.stack;
    return err;
  }

  if (value instanceof ArrayBuffer) {
    return value.slice(0);
  }

  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) {
      const clonedBuffer = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
      return new DataView(clonedBuffer);
    }
    return new value.constructor(value);
  }

  if (value instanceof Map) {
    const cloned = new Map();
    seen.set(value, cloned);
    for (const [k, v] of value.entries()) {
      cloned.set(deepClone(k, seen), deepClone(v, seen));
    }
    return cloned;
  }

  if (value instanceof Set) {
    const cloned = new Set();
    seen.set(value, cloned);
    for (const item of value.values()) {
      cloned.add(deepClone(item, seen));
    }
    return cloned;
  }

  if (Array.isArray(value)) {
    const arr = new Array(value.length);
    seen.set(value, arr);
    for (let i = 0; i < value.length; i += 1) {
      arr[i] = deepClone(value[i], seen);
    }
    return arr;
  }

  const cloned = isPlainObject(value) ? {} : Object.create(Object.getPrototypeOf(value));
  seen.set(value, cloned);

  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;

    if ('value' in descriptor) {
      descriptor.value = deepClone(descriptor.value, seen);
    }

    Object.defineProperty(cloned, key, descriptor);
  }

  return cloned;
}

function stringifyPath(path) {
  if (!path.length) return '$';
  let out = '$';
  for (const segment of path) {
    if (typeof segment === 'number') {
      out += `[${segment}]`;
    } else {
      out += `.${String(segment)}`;
    }
  }
  return out;
}

function valuesEqual(a, b) {
  if (Object.is(a, b)) return true;

  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof RegExp && b instanceof RegExp) return a.toString() === b.toString();

  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    if (a.constructor !== b.constructor) return false;
    if (a.byteLength !== b.byteLength) return false;

    const va = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const vb = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (let i = 0; i < va.length; i += 1) {
      if (va[i] !== vb[i]) return false;
    }
    return true;
  }

  if (a instanceof ArrayBuffer && b instanceof ArrayBuffer) {
    if (a.byteLength !== b.byteLength) return false;
    const va = new Uint8Array(a);
    const vb = new Uint8Array(b);
    for (let i = 0; i < va.length; i += 1) {
      if (va[i] !== vb[i]) return false;
    }
    return true;
  }

  return false;
}

function diffValues(a, b, path = [], changes = []) {
  if (valuesEqual(a, b)) return changes;

  if (!isObjectLike(a) || !isObjectLike(b)) {
    changes.push({
      type: 'changed',
      path: stringifyPath(path),
      before: a,
      after: b,
    });
    return changes;
  }

  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) {
      changes.push({
        type: 'changed',
        path: stringifyPath(path),
        before: `${a.constructor.name}(${a.byteLength})`,
        after: `${b.constructor.name}(${b.byteLength})`,
      });
      return changes;
    }

    const va = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const vb = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

    for (let i = 0; i < va.length; i += 1) {
      if (va[i] !== vb[i]) {
        changes.push({
          type: 'changed',
          path: stringifyPath([...path, i]),
          before: va[i],
          after: vb[i],
        });
      }
    }
    return changes;
  }

  if (a instanceof ArrayBuffer && b instanceof ArrayBuffer) {
    const va = new Uint8Array(a);
    const vb = new Uint8Array(b);
    const max = Math.max(va.length, vb.length);

    for (let i = 0; i < max; i += 1) {
      if (i >= va.length) {
        changes.push({ type: 'added', path: stringifyPath([...path, i]), value: vb[i] });
      } else if (i >= vb.length) {
        changes.push({ type: 'removed', path: stringifyPath([...path, i]), value: va[i] });
      } else if (va[i] !== vb[i]) {
        changes.push({
          type: 'changed',
          path: stringifyPath([...path, i]),
          before: va[i],
          after: vb[i],
        });
      }
    }
    return changes;
  }

  if (a instanceof Date && b instanceof Date) {
    if (a.getTime() !== b.getTime()) {
      changes.push({
        type: 'changed',
        path: stringifyPath(path),
        before: a.toISOString(),
        after: b.toISOString(),
      });
    }
    return changes;
  }

  if (a instanceof RegExp && b instanceof RegExp) {
    if (a.toString() !== b.toString()) {
      changes.push({
        type: 'changed',
        path: stringifyPath(path),
        before: a.toString(),
        after: b.toString(),
      });
    }
    return changes;
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) {
      changes.push({
        type: 'changed',
        path: stringifyPath(path),
        before: a,
        after: b,
      });
      return changes;
    }

    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max; i += 1) {
      if (i >= a.length) {
        changes.push({ type: 'added', path: stringifyPath([...path, i]), value: b[i] });
      } else if (i >= b.length) {
        changes.push({ type: 'removed', path: stringifyPath([...path, i]), value: a[i] });
      } else {
        diffValues(a[i], b[i], [...path, i], changes);
      }
    }
    return changes;
  }

  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map)) {
      changes.push({ type: 'changed', path: stringifyPath(path), before: a, after: b });
      return changes;
    }

    const aEntries = Array.from(a.entries());
    const bEntries = Array.from(b.entries());
    const max = Math.max(aEntries.length, bEntries.length);

    for (let i = 0; i < max; i += 1) {
      if (i >= aEntries.length) {
        changes.push({
          type: 'added',
          path: stringifyPath([...path, `map[${i}]`]),
          value: bEntries[i],
        });
      } else if (i >= bEntries.length) {
        changes.push({
          type: 'removed',
          path: stringifyPath([...path, `map[${i}]`]),
          value: aEntries[i],
        });
      } else {
        diffValues(aEntries[i][0], bEntries[i][0], [...path, `map[${i}].key`], changes);
        diffValues(aEntries[i][1], bEntries[i][1], [...path, `map[${i}].value`], changes);
      }
    }
    return changes;
  }

  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set) || !(b instanceof Set)) {
      changes.push({ type: 'changed', path: stringifyPath(path), before: a, after: b });
      return changes;
    }

    const aValues = Array.from(a.values());
    const bValues = Array.from(b.values());
    const max = Math.max(aValues.length, bValues.length);

    for (let i = 0; i < max; i += 1) {
      if (i >= aValues.length) {
        changes.push({
          type: 'added',
          path: stringifyPath([...path, `set[${i}]`]),
          value: bValues[i],
        });
      } else if (i >= bValues.length) {
        changes.push({
          type: 'removed',
          path: stringifyPath([...path, `set[${i}]`]),
          value: aValues[i],
        });
      } else {
        diffValues(aValues[i], bValues[i], [...path, `set[${i}]`], changes);
      }
    }
    return changes;
  }

  const aKeys = new Set(Reflect.ownKeys(a));
  const bKeys = new Set(Reflect.ownKeys(b));

  for (const key of aKeys) {
    if (!bKeys.has(key)) {
      changes.push({
        type: 'removed',
        path: stringifyPath([...path, key]),
        value: a[key],
      });
    } else {
      diffValues(a[key], b[key], [...path, key], changes);
    }
  }

  for (const key of bKeys) {
    if (!aKeys.has(key)) {
      changes.push({
        type: 'added',
        path: stringifyPath([...path, key]),
        value: b[key],
      });
    }
  }

  return changes;
}

export class SnapshotManager {
  constructor(options = {}) {
    this.options = {
      maxSnapshots: Number.isFinite(options.maxSnapshots) ? Math.max(1, options.maxSnapshots) : 200,
      branchHistory: options.branchHistory !== false,
      cloneState: options.cloneState !== false,
      immutableSnapshots: options.immutableSnapshots !== false,
      enableChecksums: options.enableChecksums === true,
      keepPinnedDuringPrune: options.keepPinnedDuringPrune !== false,
      skipDiffForBinary: options.skipDiffForBinary !== false,
      hashStrategy: options.hashStrategy === 'canonical' ? 'canonical' : 'order-sensitive',
      storageAdapter: options.storageAdapter ?? null,
      onAdd: typeof options.onAdd === 'function' ? options.onAdd : null,
      onRemove: typeof options.onRemove === 'function' ? options.onRemove : null,
      onPrune: typeof options.onPrune === 'function' ? options.onPrune : null,
      onRestore: typeof options.onRestore === 'function' ? options.onRestore : null,
      onError: typeof options.onError === 'function' ? options.onError : null,
    };

    this.snapshots = [];
    this.snapshotById = new Map();
    this.cursor = -1;
    this.branchId = createId();
  }

  capture(state, meta = {}) {
    try {
      const snapshot = this._createSnapshot(state, meta);
      this._insertSnapshot(snapshot);
      this._maybePersistSnapshot(snapshot);
      this._emit('add', snapshot);
      return this._publicSnapshot(snapshot);
    } catch (error) {
      this._emitError(error);
      throw error;
    }
  }

  addSnapshot(state, meta = {}) {
    return this.capture(state, meta);
  }

  commit(state, meta = {}) {
    return this.capture(state, meta);
  }

  getLatestSnapshot() {
    const snapshot = this.snapshots[this.snapshots.length - 1] ?? null;
    return snapshot ? this._publicSnapshot(snapshot) : null;
  }

  getSnapshot(identifier) {
    const snapshot = this._resolveSnapshot(identifier);
    return snapshot ? this._publicSnapshot(snapshot) : null;
  }

  getSnapshotRaw(identifier) {
    return this._resolveSnapshot(identifier) || null;
  }

  listSnapshots() {
    return this.snapshots.map((snapshot) => this._publicSnapshot(snapshot));
  }

  getAllSnapshots() {
    return this.listSnapshots();
  }

  getCurrentSnapshot() {
    if (this.cursor < 0 || this.cursor >= this.snapshots.length) return null;
    return this._publicSnapshot(this.snapshots[this.cursor]);
  }

  restore(identifier) {
    const snapshot = this._resolveSnapshot(identifier);
    if (!snapshot) {
      throw new SnapshotManagerError(`Snapshot not found: ${String(identifier)}`, 'SNAPSHOT_NOT_FOUND');
    }

    this.cursor = this.snapshots.findIndex((s) => s.id === snapshot.id);
    const restoredState = this.options.cloneState ? safeStructuredClone(snapshot.state) : snapshot.state;
    this._emit('restore', snapshot, restoredState);
    return restoredState;
  }

  goTo(identifier) {
    return this.restore(identifier);
  }

  undo() {
    if (this.cursor <= 0) return null;
    this.cursor -= 1;
    const snapshot = this.snapshots[this.cursor];
    const restoredState = this.options.cloneState ? safeStructuredClone(snapshot.state) : snapshot.state;
    this._emit('restore', snapshot, restoredState);
    return restoredState;
  }

  redo() {
    if (this.cursor >= this.snapshots.length - 1) return null;
    this.cursor += 1;
    const snapshot = this.snapshots[this.cursor];
    const restoredState = this.options.cloneState ? safeStructuredClone(snapshot.state) : snapshot.state;
    this._emit('restore', snapshot, restoredState);
    return restoredState;
  }

  compare(a, b) {
    const snapshotA = this._resolveSnapshot(a);
    const snapshotB = this._resolveSnapshot(b);

    if (!snapshotA) {
      throw new SnapshotManagerError(`First snapshot not found: ${String(a)}`, 'SNAPSHOT_NOT_FOUND');
    }
    if (!snapshotB) {
      throw new SnapshotManagerError(`Second snapshot not found: ${String(b)}`, 'SNAPSHOT_NOT_FOUND');
    }

    if (this.options.skipDiffForBinary && (this._isBinaryState(snapshotA.state) || this._isBinaryState(snapshotB.state))) {
      return {
        from: this._publicSnapshot(snapshotA),
        to: this._publicSnapshot(snapshotB),
        changed: snapshotA.checksum !== snapshotB.checksum,
        changes: [],
        summary: {
          added: 0,
          removed: 0,
          changed: snapshotA.checksum !== snapshotB.checksum ? 1 : 0,
          binary: true,
        },
      };
    }

    const changes = diffValues(snapshotA.state, snapshotB.state);
    return {
      from: this._publicSnapshot(snapshotA),
      to: this._publicSnapshot(snapshotB),
      changed: changes.length > 0,
      changes,
      summary: {
        added: changes.filter((c) => c.type === 'added').length,
        removed: changes.filter((c) => c.type === 'removed').length,
        changed: changes.filter((c) => c.type === 'changed').length,
      },
    };
  }

  diff(a, b) {
    return this.compare(a, b);
  }

  remove(identifier) {
    const snapshot = this._resolveSnapshot(identifier);
    if (!snapshot) return false;

    const index = this.snapshots.findIndex((s) => s.id === snapshot.id);
    if (index === -1) return false;

    const removed = this.snapshots.splice(index, 1)[0];
    this.snapshotById.delete(removed.id);

    if (this.cursor >= this.snapshots.length) {
      this.cursor = this.snapshots.length - 1;
    } else if (this.cursor > index) {
      this.cursor -= 1;
    }

    this._emit('remove', removed);
    return true;
  }

  clear() {
    const removed = this.snapshots.slice();
    this.snapshots.length = 0;
    this.snapshotById.clear();
    this.cursor = -1;

    for (const snapshot of removed) {
      this._emit('remove', snapshot);
    }
  }

  pin(identifier, pinned = true) {
    const snapshot = this._resolveSnapshot(identifier);
    if (!snapshot) return false;
    snapshot.pinned = Boolean(pinned);
    return true;
  }

  getStatus() {
    return {
      count: this.snapshots.length,
      cursor: this.cursor,
      maxSnapshots: this.options.maxSnapshots,
      branchId: this.branchId,
      latestId: this.snapshots[this.snapshots.length - 1]?.id ?? null,
      currentId: this.snapshots[this.cursor]?.id ?? null,
    };
  }

  export() {
    return {
      version: 3,
      branchId: this.branchId,
      cursor: this.cursor,
      snapshots: this.snapshots.map((snapshot) => this._serializeSnapshot(snapshot)),
      exportedAt: nowIso(),
    };
  }

  serialize() {
    return JSON.stringify(this.export());
  }

  import(payload, { replace = true } = {}) {
    const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
    if (!data || !Array.isArray(data.snapshots)) {
      throw new SnapshotManagerError('Invalid snapshot payload', 'INVALID_PAYLOAD');
    }

    if (replace) this.clear();

    for (const raw of data.snapshots) {
      const snapshot = this._deserializeSnapshot(raw);
      this._insertSnapshot(snapshot, { skipBranchReset: true, skipPrune: true, skipEmit: true });
    }

    this.branchId = typeof data.branchId === 'string' ? data.branchId : this.branchId;
    this.cursor = Number.isInteger(data.cursor)
      ? Math.min(Math.max(data.cursor, -1), this.snapshots.length - 1)
      : this.snapshots.length - 1;

    this._pruneIfNeeded();
  }

  async persist() {
    if (!this.options.storageAdapter || typeof this.options.storageAdapter.save !== 'function') {
      return false;
    }

    await this.options.storageAdapter.save(this.export());
    return true;
  }

  async load() {
    if (!this.options.storageAdapter || typeof this.options.storageAdapter.load !== 'function') {
      return false;
    }

    const payload = await this.options.storageAdapter.load();
    if (!payload) return false;

    this.import(payload, { replace: true });
    return true;
  }

  async destroyPersistence() {
    if (!this.options.storageAdapter || typeof this.options.storageAdapter.delete !== 'function') {
      return false;
    }

    await this.options.storageAdapter.delete();
    return true;
  }

  _createSnapshot(state, meta = {}) {
    if (state === undefined) {
      throw new SnapshotManagerError('Cannot snapshot undefined state', 'INVALID_STATE');
    }

    const clonedState = this.options.cloneState ? safeStructuredClone(state) : state;
    const timestamp = meta.timestamp || nowIso();

    const snapshot = {
      id: typeof meta.id === 'string' ? meta.id : createId(),
      index: this.snapshots.length,
      branchId: typeof meta.branchId === 'string' ? meta.branchId : this.branchId,
      parentId: this.snapshots[this.snapshots.length - 1]?.id ?? null,
      createdAt: timestamp,
      label: typeof meta.label === 'string' ? meta.label : '',
      type: typeof meta.type === 'string' ? meta.type : 'full',
      pinned: Boolean(meta.pinned),
      metadata: isPlainObject(meta.metadata) ? deepClone(meta.metadata) : {},
      state: clonedState,
      checksum: null,
    };

    if (this.options.enableChecksums) {
      snapshot.checksum = this._checksum(snapshot.state);
    }

    if (this.options.immutableSnapshots) {
      this._deepFreeze(snapshot.state);
      this._deepFreeze(snapshot.metadata);
      this._deepFreeze(snapshot);
    }

    return snapshot;
  }

  _insertSnapshot(snapshot, options = {}) {
    const {
      skipBranchReset = false,
      skipPrune = false,
      skipEmit = false,
    } = options;

    if (!skipBranchReset && this.options.branchHistory && this.cursor < this.snapshots.length - 1) {
      this.snapshots = this.snapshots.slice(0, this.cursor + 1);
      this.snapshotById.clear();
      for (const item of this.snapshots) {
        this.snapshotById.set(item.id, item);
      }
    }

    snapshot.index = this.snapshots.length;
    this.snapshots.push(snapshot);
    this.snapshotById.set(snapshot.id, snapshot);
    this.cursor = this.snapshots.length - 1;

    if (!skipPrune) {
      this._pruneIfNeeded();
    }

    if (!skipEmit) {
      this._emit('add', snapshot);
    }
  }

  _pruneIfNeeded() {
    const max = this.options.maxSnapshots;
    if (this.snapshots.length <= max) return;

    const removed = [];

    if (this.options.keepPinnedDuringPrune) {
      while (this.snapshots.length > max) {
        const candidateIndex = this.snapshots.findIndex((snapshot) => !snapshot.pinned);
        if (candidateIndex === -1) break;

        const [removedSnapshot] = this.snapshots.splice(candidateIndex, 1);
        this.snapshotById.delete(removedSnapshot.id);
        removed.push(removedSnapshot);

        if (this.cursor >= candidateIndex) {
          this.cursor -= 1;
        }
      }
    }

    while (this.snapshots.length > max) {
      const removedSnapshot = this.snapshots.shift();
      if (!removedSnapshot) break;
      this.snapshotById.delete(removedSnapshot.id);
      removed.push(removedSnapshot);
      this.cursor -= 1;
    }

    if (this.cursor < -1) this.cursor = -1;
    if (this.cursor >= this.snapshots.length) this.cursor = this.snapshots.length - 1;

    for (const snapshot of removed) {
      this._emit('prune', snapshot);
      this._emit('remove', snapshot);
    }
  }

  _resolveSnapshot(identifier) {
    if (identifier == null) return null;

    if (typeof identifier === 'object') {
      if ('id' in identifier && typeof identifier.id === 'string') {
        return this.snapshotById.get(identifier.id) || null;
      }
      if ('snapshotId' in identifier && typeof identifier.snapshotId === 'string') {
        return this.snapshotById.get(identifier.snapshotId) || null;
      }
    }

    if (typeof identifier === 'string') {
      return this.snapshotById.get(identifier) || null;
    }

    if (typeof identifier === 'number') {
      if (identifier < 0 || identifier >= this.snapshots.length) return null;
      return this.snapshots[identifier] || null;
    }

    return null;
  }

  _publicSnapshot(snapshot) {
    return {
      id: snapshot.id,
      index: snapshot.index,
      branchId: snapshot.branchId,
      parentId: snapshot.parentId,
      createdAt: snapshot.createdAt,
      label: snapshot.label,
      type: snapshot.type,
      pinned: snapshot.pinned,
      metadata: this.options.cloneState ? safeStructuredClone(snapshot.metadata) : snapshot.metadata,
      checksum: snapshot.checksum,
      state: this.options.cloneState ? safeStructuredClone(snapshot.state) : snapshot.state,
    };
  }

  _serializeSnapshot(snapshot) {
    return {
      id: snapshot.id,
      index: snapshot.index,
      branchId: snapshot.branchId,
      parentId: snapshot.parentId,
      createdAt: snapshot.createdAt,
      label: snapshot.label,
      type: snapshot.type,
      pinned: snapshot.pinned,
      metadata: snapshot.metadata,
      checksum: snapshot.checksum,
      state: snapshot.state,
    };
  }

  _deserializeSnapshot(raw) {
    if (!raw || typeof raw !== 'object') {
      throw new SnapshotManagerError('Invalid snapshot entry in payload', 'INVALID_SNAPSHOT');
    }

    const snapshot = {
      id: typeof raw.id === 'string' ? raw.id : createId(),
      index: Number.isInteger(raw.index) ? raw.index : this.snapshots.length,
      branchId: typeof raw.branchId === 'string' ? raw.branchId : this.branchId,
      parentId: typeof raw.parentId === 'string' ? raw.parentId : null,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
      label: typeof raw.label === 'string' ? raw.label : '',
      type: typeof raw.type === 'string' ? raw.type : 'full',
      pinned: Boolean(raw.pinned),
      metadata: isPlainObject(raw.metadata) ? deepClone(raw.metadata) : {},
      checksum: raw.checksum ?? null,
      state: this.options.cloneState ? safeStructuredClone(raw.state) : raw.state,
    };

    if (this.options.immutableSnapshots) {
      this._deepFreeze(snapshot.state);
      this._deepFreeze(snapshot.metadata);
      this._deepFreeze(snapshot);
    }

    return snapshot;
  }

  _maybePersistSnapshot(snapshot) {
    const adapter = this.options.storageAdapter;
    if (!adapter || typeof adapter.saveSnapshot !== 'function') return;

    try {
      adapter.saveSnapshot(this._serializeSnapshot(snapshot));
    } catch (error) {
      this._emitError(error);
    }
  }

  _isBinaryState(state) {
    return ArrayBuffer.isView(state) || state instanceof ArrayBuffer;
  }

  _checksum(state) {
    return `fnv1a:${this._hashValue(state).toString(16)}`;
  }

  _hashPrimitive(value) {
    const mixString = (str) => {
      let h = 2166136261 >>> 0;
      for (let i = 0; i < str.length; i += 1) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return h >>> 0;
    };

    if (value === null) return mixString('null');
    if (value === undefined) return mixString('undefined');

    const type = typeof value;
    if (type === 'boolean') return mixString(value ? 'true' : 'false');
    if (type === 'number') {
      if (Number.isNaN(value)) return mixString('NaN');
      if (!Number.isFinite(value)) return mixString(String(value));
      return mixString(`number:${value}`);
    }
    if (type === 'bigint') return mixString(`bigint:${value.toString()}`);
    if (type === 'string') return mixString(`string:${value}`);
    if (type === 'symbol') return mixString(`symbol:${String(value.description ?? value.toString())}`);
    if (type === 'function') return mixString(`function:${value.name || 'anonymous'}`);

    return mixString(String(value));
  }

  _mixHash(hash, part) {
    hash ^= part >>> 0;
    hash = Math.imul(hash, 16777619);
    return hash >>> 0;
  }

  _hashValue(value, ctx = null) {
    const context = ctx ?? {
      seen: new WeakMap(),
      memo: new WeakMap(),
    };

    if (!isObjectLike(value)) {
      return this._hashPrimitive(value);
    }

    if (context.memo.has(value)) {
      return context.memo.get(value);
    }

    if (context.seen.has(value)) {
      return context.seen.get(value);
    }

    const placeholder = 0;
    context.seen.set(value, placeholder);

    let hash = 2166136261 >>> 0;

    const mixString = (str) => {
      for (let i = 0; i < str.length; i += 1) {
        hash = this._mixHash(hash, str.charCodeAt(i));
      }
    };

    const mixHash = (part) => {
      hash = this._mixHash(hash, part);
    };

    const walk = (node) => {
      if (!isObjectLike(node)) {
        mixHash(this._hashPrimitive(node));
        return;
      }

      const cached = context.memo.get(node);
      if (cached !== undefined) {
        mixHash(cached);
        return;
      }

      if (context.seen.has(node) && context.seen.get(node) !== placeholder) {
        mixHash(context.seen.get(node));
        return;
      }

      if (node instanceof Date) {
        mixString('[Date]');
        mixString(node.toISOString());
        return;
      }

      if (node instanceof RegExp) {
        mixString('[RegExp]');
        mixString(node.source);
        mixString(node.flags);
        return;
      }

      if (node instanceof ArrayBuffer) {
        mixString('[ArrayBuffer]');
        const bytes = new Uint8Array(node);
        for (let i = 0; i < bytes.length; i += 1) {
          mixHash(bytes[i]);
        }
        return;
      }

      if (ArrayBuffer.isView(node)) {
        if (node instanceof DataView) {
          mixString('[DataView]');
          const bytes = new Uint8Array(node.buffer, node.byteOffset, node.byteLength);
          for (let i = 0; i < bytes.length; i += 1) {
            mixHash(bytes[i]);
          }
          return;
        }

        mixString(`[${node.constructor.name}]`);
        mixHash(node.length >>> 0);
        const bytes = new Uint8Array(node.buffer, node.byteOffset, node.byteLength);
        for (let i = 0; i < bytes.length; i += 1) {
          mixHash(bytes[i]);
        }
        return;
      }

      if (node instanceof Map) {
        mixString('[Map]');
        mixHash(node.size >>> 0);

        if (this.options.hashStrategy === 'canonical') {
          const entries = [];
          for (const [k, v] of node.entries()) {
            const keyHash = this._hashValue(k, {
              seen: new WeakMap(),
              memo: new WeakMap(),
            });
            const valueHash = this._hashValue(v, {
              seen: new WeakMap(),
              memo: new WeakMap(),
            });
            entries.push([keyHash, valueHash]);
          }

          entries.sort((a, b) => {
            if (a[0] !== b[0]) return a[0] - b[0];
            return a[1] - b[1];
          });

          for (const [kh, vh] of entries) {
            mixHash(kh);
            mixHash(vh);
          }
        } else {
          for (const [k, v] of node.entries()) {
            walk(k);
            walk(v);
          }
        }

        return;
      }

      if (node instanceof Set) {
        mixString('[Set]');
        mixHash(node.size >>> 0);

        if (this.options.hashStrategy === 'canonical') {
          const values = [];
          for (const v of node.values()) {
            values.push(this._hashValue(v, {
              seen: new WeakMap(),
              memo: new WeakMap(),
            }));
          }

          values.sort((a, b) => a - b);
          for (const vh of values) {
            mixHash(vh);
          }
        } else {
          for (const v of node.values()) {
            walk(v);
          }
        }

        return;
      }

      if (Array.isArray(node)) {
        mixString('[Array]');
        mixHash(node.length >>> 0);
        for (let i = 0; i < node.length; i += 1) {
          walk(node[i]);
        }
        return;
      }

      mixString('[Object]');
      const keys = Reflect.ownKeys(node).sort((a, b) => String(a).localeCompare(String(b)));
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(node, key);
        if (!descriptor || !('value' in descriptor)) continue;
        mixString(String(key));
        walk(descriptor.value);
      }
    };

    walk(value);

    const finalHash = hash >>> 0;
    context.memo.set(value, finalHash);
    return finalHash;
  }

  _deepFreeze(value, seen = new WeakSet()) {
    if (!isObjectLike(value) || seen.has(value)) return value;
    seen.add(value);

    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;

    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !('value' in descriptor)) continue;
      this._deepFreeze(descriptor.value, seen);
    }

    return Object.freeze(value);
  }

  _emit(eventName, snapshot, extra) {
    const handler =
      eventName === 'add'
        ? this.options.onAdd
        : eventName === 'remove'
          ? this.options.onRemove
          : eventName === 'prune'
            ? this.options.onPrune
            : eventName === 'restore'
              ? this.options.onRestore
              : null;

    if (!handler) return;

    try {
      handler(snapshot ? this._publicSnapshot(snapshot) : null, extra);
    } catch (error) {
      this._emitError(error);
    }
  }

  _emitError(error) {
    if (this.options.onError) {
      try {
        this.options.onError(error);
        return;
      } catch {
        // intentionally silent
      }
    }
  }
}

export default SnapshotManager;
export { SnapshotManagerError };
