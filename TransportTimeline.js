import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

/* ------------------ Utilities ------------------ */

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function formatFrame(frame) {
  if (!Number.isFinite(frame)) return '—';
  return `#${Math.max(0, Math.round(frame))}`;
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms)) return '—';

  const sign = ms < 0 ? '-' : '';
  const abs = Math.abs(ms);

  const hours = Math.floor(abs / 3600000);
  const minutes = Math.floor((abs % 3600000) / 60000);
  const seconds = Math.floor((abs % 60000) / 1000);
  const millis = Math.floor(abs % 1000);

  if (hours > 0) {
    return `${sign}${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
  }

  return `${sign}${minutes}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

function formatPercent(value) {
  if (!Number.isFinite(value)) return '0%';
  return `${Math.max(0, Math.min(100, value)).toFixed(1)}%`;
}

function normalizeSnapshot(snapshot, index) {
  const frame = isFiniteNumber(snapshot?.frame)
    ? snapshot.frame
    : isFiniteNumber(snapshot?.step)
      ? snapshot.step
      : isFiniteNumber(snapshot?.index)
        ? snapshot.index
        : index;

  const timeMs = isFiniteNumber(snapshot?.timeMs)
    ? snapshot.timeMs
    : isFiniteNumber(snapshot?.simTime)
      ? snapshot.simTime
      : isFiniteNumber(snapshot?.timestampMs)
        ? snapshot.timestampMs
        : null;

  return {
    ...snapshot,
    id: snapshot?.id ?? `snapshot-${index}`,
    frame,
    timeMs,
    label: snapshot?.label ?? snapshot?.name ?? `Snapshot ${index + 1}`,
    kind: snapshot?.kind ?? 'snapshot',
    pinned: Boolean(snapshot?.pinned),
  };
}

function normalizeMarker(marker, index) {
  return {
    ...marker,
    id: marker?.id ?? `marker-${index}`,
    frame: isFiniteNumber(marker?.frame)
      ? marker.frame
      : isFiniteNumber(marker?.step)
        ? marker.step
        : null,
    timeMs: isFiniteNumber(marker?.timeMs)
      ? marker.timeMs
      : isFiniteNumber(marker?.simTime)
        ? marker.simTime
        : null,
    label: marker?.label ?? marker?.name ?? `Marker ${index + 1}`,
    kind: marker?.kind ?? 'marker',
  };
}

function nearestSnapshotIndex(entries, currentFrame, currentTimeMs) {
  if (!entries.length) return -1;

  let bestIndex = 0;
  let bestScore = Number.POSITIVE_INFINITY;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const frameScore = isFiniteNumber(entry.frame)
      ? Math.abs(entry.frame - currentFrame)
      : Number.POSITIVE_INFINITY;
    const timeScore = isFiniteNumber(entry.timeMs)
      ? Math.abs(entry.timeMs - currentTimeMs) / 1000
      : Number.POSITIVE_INFINITY;

    const score = Math.min(frameScore, timeScore);
    if (score < bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }

  return bestIndex;
}

function getPositionFromFrameOrTime(entry, totalFrames, totalTimeMs) {
  if (isFiniteNumber(entry.frame)) {
    return clamp(entry.frame, 0, totalFrames - 1) / Math.max(1, totalFrames - 1);
  }

  if (isFiniteNumber(entry.timeMs) && isFiniteNumber(totalTimeMs) && totalTimeMs > 0) {
    return clamp(entry.timeMs, 0, totalTimeMs) / totalTimeMs;
  }

  return null;
}

function joinClasses(...parts) {
  return twMerge(clsx(parts));
}

const DEFAULT_SPEED_OPTIONS = [0.25, 0.5, 1, 1.5, 2, 4];
const DEFAULT_EMPTY_ARRAY = [];

/* ------------------ Component ------------------ */

export default function TransportTimeline({
  controller = null,

  currentFrame: currentFrameProp,
  totalFrames: totalFramesProp,
  currentTimeMs: currentTimeMsProp,
  totalTimeMs: totalTimeMsProp,
  speed: speedProp,

  isPlaying: isPlayingProp,
  isPaused: isPausedProp,
  activeSnapshotId = null,

  snapshots: snapshotsProp = DEFAULT_EMPTY_ARRAY,
  markers: markersProp = DEFAULT_EMPTY_ARRAY,

  onSeek = null,
  onSeekFrame = null,
  onSeekTime = null,
  onTogglePlay = null,
  onReset = null,
  onSetSpeed = null,
  onJumpToSnapshot = null,
  onSelectSnapshot = null,
  onMarkerClick = null,

  minSpeed = 0.1,
  maxSpeed = 8,
  speedOptions = DEFAULT_SPEED_OPTIONS,

  showSpeed = true,
  showSnapshots = true,
  showMarkers = true,
  showKeyboardHelp = true,
  compact = false,
  disabled = false,
  className = '',
  title = 'Transport timeline',
}) {
  const controllerState = controller?.state ?? null;
  const controllerStatus = controller?.status ?? null;

  const resolvedCurrentFrame = isFiniteNumber(currentFrameProp)
    ? currentFrameProp
    : isFiniteNumber(controllerStatus?.frame)
      ? controllerStatus.frame
      : isFiniteNumber(controllerState?.frame)
        ? controllerState.frame
        : isFiniteNumber(controllerState?.currentFrame)
          ? controllerState.currentFrame
          : 0;

  const resolvedTotalFramesRaw = isFiniteNumber(totalFramesProp)
    ? totalFramesProp
    : isFiniteNumber(controllerState?.totalFrames)
      ? controllerState.totalFrames
      : isFiniteNumber(controllerStatus?.totalFrames)
        ? controllerStatus.totalFrames
        : isFiniteNumber(controllerState?.frameCount)
          ? controllerState.frameCount
          : 1;

  const resolvedTotalFrames = Math.max(1, Math.floor(resolvedTotalFramesRaw));

  const resolvedCurrentTimeMs = isFiniteNumber(currentTimeMsProp)
    ? currentTimeMsProp
    : isFiniteNumber(controllerStatus?.simTime)
      ? controllerStatus.simTime
      : isFiniteNumber(controllerState?.simTime)
        ? controllerState.simTime
        : isFiniteNumber(controllerState?.timeMs)
          ? controllerState.timeMs
          : 0;

  const resolvedTotalTimeMs = isFiniteNumber(totalTimeMsProp)
    ? totalTimeMsProp
    : isFiniteNumber(controllerState?.durationMs)
      ? controllerState.durationMs
      : isFiniteNumber(controllerStatus?.durationMs)
        ? controllerStatus.durationMs
        : null;

  const resolvedSpeed = isFiniteNumber(speedProp)
    ? speedProp
    : isFiniteNumber(controllerStatus?.speed)
      ? controllerStatus.speed
      : 1;

  const resolvedIsPlaying = typeof isPlayingProp === 'boolean'
    ? isPlayingProp
    : Boolean(controllerStatus?.running && !controllerStatus?.paused);

  const resolvedIsPaused = typeof isPausedProp === 'boolean'
    ? isPausedProp
    : Boolean(controllerStatus?.paused);

  const resolvedSnapshots = useMemo(() => {
    const raw = Array.isArray(snapshotsProp) && snapshotsProp !== DEFAULT_EMPTY_ARRAY
      ? snapshotsProp
      : Array.isArray(controllerState?.snapshots)
        ? controllerState.snapshots
        : DEFAULT_EMPTY_ARRAY;
    return raw.map(normalizeSnapshot);
  }, [snapshotsProp, controllerState?.snapshots]);

  const resolvedMarkers = useMemo(() => {
    const raw = Array.isArray(markersProp) && markersProp !== DEFAULT_EMPTY_ARRAY
      ? markersProp
      : Array.isArray(controllerState?.markers)
        ? controllerState.markers
        : DEFAULT_EMPTY_ARRAY;
    return raw.map(normalizeMarker);
  }, [markersProp, controllerState?.markers]);

  const markerPositions = useMemo(() => {
    return resolvedMarkers.map((marker) =>
      getPositionFromFrameOrTime(marker, resolvedTotalFrames, resolvedTotalTimeMs)
    );
  }, [resolvedMarkers, resolvedTotalFrames, resolvedTotalTimeMs]);

  const snapshotPositions = useMemo(() => {
    return resolvedSnapshots.map((snapshot) =>
      getPositionFromFrameOrTime(snapshot, resolvedTotalFrames, resolvedTotalTimeMs)
    );
  }, [resolvedSnapshots, resolvedTotalFrames, resolvedTotalTimeMs]);

  const [dragFrame, setDragFrame] = useState(null);
  const isDragging = dragFrame !== null;
  const dragFrameRef = useRef(null);
  
  // Track commitment to prevent double-firing
  const dragCommitHandledRef = useRef(false);

  useEffect(() => {
    dragFrameRef.current = dragFrame;
  }, [dragFrame]);

  const safeFrameForProgress = clamp(resolvedCurrentFrame, 0, resolvedTotalFrames - 1);
  const displayFrame = isDragging ? dragFrame : safeFrameForProgress;
  
  const frameProgress = resolvedTotalFrames > 1
    ? displayFrame / (resolvedTotalFrames - 1)
    : 0;

  const timeProgress = isFiniteNumber(resolvedTotalTimeMs) && resolvedTotalTimeMs > 0
    ? clamp(resolvedCurrentTimeMs, 0, resolvedTotalTimeMs) / resolvedTotalTimeMs
    : null;

  const playheadProgress = isDragging ? frameProgress : (timeProgress ?? frameProgress);

  const selectedSnapshotIndex = useMemo(() => {
    if (!resolvedSnapshots.length) return -1;

    if (activeSnapshotId != null) {
      const explicitIndex = resolvedSnapshots.findIndex((snapshot) => snapshot.id === activeSnapshotId);
      if (explicitIndex >= 0) return explicitIndex;
    }

    const controllerSnapshotId = controllerStatus?.lastSnapshotId;
    if (controllerSnapshotId != null) {
      const controllerIndex = resolvedSnapshots.findIndex((snapshot) => snapshot.id === controllerSnapshotId);
      if (controllerIndex >= 0) return controllerIndex;
    }

    return nearestSnapshotIndex(resolvedSnapshots, resolvedCurrentFrame, resolvedCurrentTimeMs);
  }, [
    activeSnapshotId,
    controllerStatus?.lastSnapshotId,
    resolvedCurrentFrame,
    resolvedCurrentTimeMs,
    resolvedSnapshots,
  ]);

  const selectedSnapshot = selectedSnapshotIndex >= 0 ? resolvedSnapshots[selectedSnapshotIndex] : null;

  const canSeek = Boolean(
    onSeek ||
      onSeekFrame ||
      onSeekTime ||
      controller?.seek ||
      controller?.seekFrame ||
      controller?.setFrame ||
      controller?.goToFrame ||
      controller?.jumpToFrame,
  );

  const canTogglePlay = Boolean(
    onTogglePlay ||
      controller?.toggle ||
      controller?.pause ||
      controller?.resume ||
      controller?.start,
  );

  const canReset = Boolean(
    onReset ||
      controller?.reset ||
      canSeek,
  );

  const canSetSpeed = Boolean(
    onSetSpeed ||
      controller?.setSpeed,
  );

  const canJumpSnapshots = Boolean(
    onJumpToSnapshot ||
      controller?.jumpToSnapshot ||
      controller?.goToSnapshot ||
      controller?.restore,
  );

  const frameToTimeMs = useCallback((frame) => {
    if (!Number.isFinite(frame)) return null;

    if (isFiniteNumber(resolvedTotalTimeMs) && resolvedTotalTimeMs >= 0) {
      const denom = Math.max(1, resolvedTotalFrames - 1);
      return (clamp(frame, 0, resolvedTotalFrames - 1) / denom) * resolvedTotalTimeMs;
    }

    return null;
  }, [resolvedTotalFrames, resolvedTotalTimeMs]);

  const invokeSeek = useCallback((nextFrame, meta = {}) => {
    if (!canSeek) return undefined;

    const clampedFrame = clamp(Math.round(Number(nextFrame)), 0, resolvedTotalFrames - 1);
    const nextTimeMs = frameToTimeMs(clampedFrame);

    const payload = {
      frame: clampedFrame,
      timeMs: nextTimeMs,
      reason: meta.reason ?? 'timeline-seek',
      ...meta,
    };

    if (typeof onSeek === 'function') {
      return onSeek(payload);
    }

    if (typeof onSeekFrame === 'function') {
      return onSeekFrame(clampedFrame, payload);
    }

    if (typeof onSeekTime === 'function' && nextTimeMs != null) {
      return onSeekTime(nextTimeMs, payload);
    }

    const target = controller;
    if (!target) return undefined;

    if (typeof target.seek === 'function') return target.seek(payload);
    if (typeof target.seekFrame === 'function') return target.seekFrame(clampedFrame, payload);
    if (typeof target.setFrame === 'function') return target.setFrame(clampedFrame, payload);
    if (typeof target.goToFrame === 'function') return target.goToFrame(clampedFrame, payload);
    if (typeof target.jumpToFrame === 'function') return target.jumpToFrame(clampedFrame, payload);

    return undefined;
  }, [
    canSeek,
    controller,
    frameToTimeMs,
    onSeek,
    onSeekFrame,
    onSeekTime,
    resolvedTotalFrames,
  ]);

  const invokeSeekRef = useRef(invokeSeek);
  useEffect(() => {
    invokeSeekRef.current = invokeSeek;
  }, [invokeSeek]);

  useEffect(() => {
    if (!isDragging) {
      dragCommitHandledRef.current = false;
      return;
    }

    const commitDrag = () => {
      if (dragCommitHandledRef.current) return;
      dragCommitHandledRef.current = true;

      const finalFrame = dragFrameRef.current;
      setDragFrame(null);
      
      if (finalFrame != null) {
        invokeSeekRef.current(finalFrame, { reason: 'timeline-slider' });
      }
    };

    const cancelDrag = () => {
      if (dragCommitHandledRef.current) return;
      dragCommitHandledRef.current = true;
      setDragFrame(null);
    };

    const handleKeyDownEsc = (event) => {
      if (event.key === 'Escape') cancelDrag();
    };

    window.addEventListener('mouseup', commitDrag);
    window.addEventListener('touchend', commitDrag);
    window.addEventListener('touchcancel', cancelDrag);
    window.addEventListener('keydown', handleKeyDownEsc);

    return () => {
      window.removeEventListener('mouseup', commitDrag);
      window.removeEventListener('touchend', commitDrag);
      window.removeEventListener('touchcancel', cancelDrag);
      window.removeEventListener('keydown', handleKeyDownEsc);
    };
  }, [isDragging]);

  const handleScrubberInput = useCallback((event) => {
    if (!canSeek) return;
    setDragFrame(Number(event.target.value));
  }, [canSeek]);

  const handleScrubberBlur = useCallback((event) => {
    if (!canSeek || !isDragging) return;
    if (dragCommitHandledRef.current) return;
    
    dragCommitHandledRef.current = true;
    const finalFrame = Number(event.target.value);
    setDragFrame(null);
    invokeSeekRef.current(finalFrame, { reason: 'timeline-slider-blur' });
  }, [canSeek, isDragging]);

  const handleTogglePlay = useCallback(() => {
    if (!canTogglePlay) return;

    if (typeof onTogglePlay === 'function') {
      void onTogglePlay({ reason: 'timeline-toggle' });
      return;
    }

    if (!controller) return;

    const meta = { reason: 'timeline-toggle' };

    if (typeof controller.toggle === 'function') {
      void controller.toggle(meta);
      return;
    }

    if (resolvedIsPlaying) {
      if (typeof controller.pause === 'function') {
        void controller.pause(meta);
        return;
      }
    } else {
      if (typeof controller.resume === 'function') {
        void controller.resume(meta);
        return;
      }
      if (typeof controller.start === 'function') {
        void controller.start(meta);
      }
    }
  }, [canTogglePlay, controller, onTogglePlay, resolvedIsPlaying]);

  const handleReset = useCallback(() => {
    if (!canReset) return;

    const meta = { reason: 'timeline-reset' };

    if (typeof onReset === 'function') {
      void onReset(meta);
      return;
    }

    if (controller && typeof controller.reset === 'function') {
      void controller.reset(0, meta);
      return;
    }

    void invokeSeek(0, meta);
  }, [canReset, controller, invokeSeek, onReset]);

  const handleSpeedChange = useCallback((event) => {
    if (!canSetSpeed) return;
    const nextSpeed = clamp(Number(event.target.value), minSpeed, maxSpeed);

    if (typeof onSetSpeed === 'function') {
      void onSetSpeed(nextSpeed, { reason: 'timeline-speed' });
      return;
    }

    if (controller && typeof controller.setSpeed === 'function') {
      void controller.setSpeed(nextSpeed, { reason: 'timeline-speed' });
    }
  }, [canSetSpeed, controller, maxSpeed, minSpeed, onSetSpeed]);

  const handleJumpToSnapshot = useCallback((snapshot) => {
    if (!snapshot) return;

    const meta = { reason: 'timeline-snapshot', snapshotId: snapshot.id };

    if (typeof onSelectSnapshot === 'function') {
      onSelectSnapshot(snapshot, meta);
    }

    if (typeof onJumpToSnapshot === 'function') {
      void onJumpToSnapshot(snapshot, meta);
      return;
    }

    if (!controller) return;

    if (typeof controller.jumpToSnapshot === 'function') {
      void controller.jumpToSnapshot(snapshot.id, meta);
      return;
    }

    if (typeof controller.goToSnapshot === 'function') {
      void controller.goToSnapshot(snapshot.id, meta);
      return;
    }

    if (typeof controller.restore === 'function') {
      void controller.restore(snapshot.id, meta);
      return;
    }

    if (snapshot.frame != null) {
      void invokeSeek(snapshot.frame, meta);
    }
  }, [controller, invokeSeek, onJumpToSnapshot, onSelectSnapshot]);

  const handleMarkerClick = useCallback((marker) => {
    if (!marker) return;

    const meta = { reason: 'timeline-marker', markerId: marker.id };
    if (typeof onMarkerClick === 'function') {
      onMarkerClick(marker, meta);
    }

    if (marker.snapshotId != null) {
      const linkedSnapshot = resolvedSnapshots.find((snapshot) => snapshot.id === marker.snapshotId);
      if (linkedSnapshot) {
        handleJumpToSnapshot(linkedSnapshot);
        return;
      }
    }

    if (marker.frame != null && canSeek) {
      void invokeSeek(marker.frame, meta);
    }
  }, [canSeek, handleJumpToSnapshot, invokeSeek, onMarkerClick, resolvedSnapshots]);

  const keyboardStateRef = useRef({ frame: safeFrameForProgress, total: resolvedTotalFrames });
  useEffect(() => {
    keyboardStateRef.current = { frame: safeFrameForProgress, total: resolvedTotalFrames };
  }, [safeFrameForProgress, resolvedTotalFrames]);

  const handleKeyDown = useCallback((event) => {
    if (disabled) return;

    const key = event.key;

    if (key === ' ' || key === 'Spacebar') {
      if (canTogglePlay) {
        event.preventDefault();
        handleTogglePlay();
      }
      return;
    }

    if (!canSeek && key !== 'Home' && key !== 'End') return;

    const { frame: currentFrame, total: totalFrames } = keyboardStateRef.current;

    if (key === 'ArrowLeft') {
      event.preventDefault();
      void invokeSeek(currentFrame - 1, { reason: 'keyboard-left' });
      return;
    }

    if (key === 'ArrowRight') {
      event.preventDefault();
      void invokeSeek(currentFrame + 1, { reason: 'keyboard-right' });
      return;
    }

    if (key === 'Home') {
      event.preventDefault();
      void invokeSeek(0, { reason: 'keyboard-home' });
      return;
    }

    if (key === 'End') {
      event.preventDefault();
      void invokeSeek(totalFrames - 1, { reason: 'keyboard-end' });
      return;
    }

    if (key === 'PageUp') {
      event.preventDefault();
      void invokeSeek(currentFrame + 10, { reason: 'keyboard-pageup' });
      return;
    }

    if (key === 'PageDown') {
      event.preventDefault();
      void invokeSeek(currentFrame - 10, { reason: 'keyboard-pagedown' });
    }
  }, [
    canSeek,
    canTogglePlay,
    disabled,
    handleTogglePlay,
    invokeSeek,
  ]);

  const speedControlValue = useMemo(() => {
    if (!canSetSpeed) return null;

    if (speedOptions.some((option) => option === resolvedSpeed)) {
      return String(resolvedSpeed);
    }

    const nearest = speedOptions.reduce((best, option) => {
      if (best == null) return option;
      return Math.abs(option - resolvedSpeed) < Math.abs(best - resolvedSpeed) ? option : best;
    }, null);

    return String(nearest ?? resolvedSpeed);
  }, [canSetSpeed, resolvedSpeed, speedOptions]);

  const statusText = resolvedIsPlaying
    ? 'Playing'
    : resolvedIsPaused
      ? 'Paused'
      : controllerStatus?.disposed
        ? 'Disposed'
        : 'Idle';

  const timelineLabel = `${title}: ${formatFrame(resolvedCurrentFrame)}${Number.isFinite(resolvedCurrentTimeMs) ? ` • ${formatDurationMs(resolvedCurrentTimeMs)}` : ''}`;

  return (
    <section
      className={joinClasses(
        'w-full rounded-2xl border border-slate-200 bg-white/95 shadow-sm backdrop-blur',
        'dark:border-slate-800 dark:bg-slate-950/95',
        className,
      )}
      aria-label={title}
      onKeyDown={handleKeyDown}
      tabIndex={0}
    >
      <div className={joinClasses(
        'flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800',
        compact && 'px-3 py-2',
      )}>
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
            {title}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>{statusText}</span>
            <span>•</span>
            <span>{formatFrame(resolvedCurrentFrame)} / {formatFrame(Math.max(0, resolvedTotalFrames - 1))}</span>
            <span>•</span>
            <span>{formatDurationMs(resolvedCurrentTimeMs)}{Number.isFinite(resolvedTotalTimeMs) ? ` / ${formatDurationMs(resolvedTotalTimeMs)}` : ''}</span>
            {selectedSnapshot && (
              <>
                <span>•</span>
                <span className="truncate">
                  Snapshot: {selectedSnapshot.label}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {showSpeed && canSetSpeed && (
            <label className="flex items-center gap-2 rounded-xl border border-slate-200 px-2 py-1 text-xs text-slate-600 dark:border-slate-700 dark:text-slate-300">
              <span className="shrink-0">Speed</span>
              <select
                value={speedControlValue ?? String(resolvedSpeed)}
                onChange={handleSpeedChange}
                disabled={disabled}
                className="min-w-0 rounded-lg border border-transparent bg-transparent p-0 text-xs font-medium outline-none focus:ring-0"
                aria-label="Playback speed"
              >
                {speedOptions.map((option) => (
                  <option key={option} value={String(option)}>
                    {option}×
                  </option>
                ))}
              </select>
            </label>
          )}

          {canTogglePlay && (
            <button
              type="button"
              onClick={handleTogglePlay}
              disabled={disabled}
              className="rounded-xl bg-slate-900 px-3 py-2 text-xs font-medium text-white transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
            >
              {resolvedIsPlaying ? 'Pause' : 'Play'}
            </button>
          )}

          {canReset && (
            <button
              type="button"
              onClick={handleReset}
              disabled={disabled}
              className="rounded-xl border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-900"
            >
              Reset
            </button>
          )}
        </div>
      </div>

      <div className={joinClasses('px-4 py-4', compact && 'px-3 py-3')}>
        <div className="relative">
          <div className="mb-2 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>{formatFrame(0)}</span>
            <span>{timelineLabel}</span>
            <span>{formatFrame(Math.max(0, resolvedTotalFrames - 1))}</span>
          </div>

          <div className="relative h-10">
            <div className="absolute inset-x-0 top-1/2 h-2 -translate-y-1/2 rounded-full bg-slate-100 dark:bg-slate-800" />
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-slate-900/15 dark:bg-slate-100/15"
              style={{ width: formatPercent(playheadProgress * 100) }}
            />

            {showMarkers && resolvedMarkers.map((marker, index) => {
              const framePosition = markerPositions[index];
              if (framePosition == null) return null;

              const left = formatPercent(framePosition * 100);
              const active = marker.id === activeSnapshotId;

              return (
                <button
                  key={marker.id ?? index}
                  type="button"
                  onClick={() => handleMarkerClick(marker)}
                  disabled={disabled}
                  className={joinClasses(
                    'group absolute top-1/2 z-20 -translate-x-1/2 -translate-y-1/2 rounded-full border px-2 py-0.5 text-[10px] font-medium shadow-sm transition',
                    active
                      ? 'border-amber-400 bg-amber-100 text-amber-900 dark:border-amber-500 dark:bg-amber-500/20 dark:text-amber-100'
                      : 'border-slate-300 bg-white text-slate-600 hover:border-slate-400 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300 dark:hover:border-slate-500',
                    disabled && 'cursor-not-allowed opacity-60',
                  )}
                  style={{ left }}
                  aria-label={marker.label}
                  title={marker.label}
                >
                  {marker.label}
                </button>
              );
            })}

            {showSnapshots && resolvedSnapshots.map((snapshot, index) => {
              const framePosition = snapshotPositions[index];
              if (framePosition == null) return null;

              const left = formatPercent(framePosition * 100);
              const selected = !isDragging && (
                snapshot.id === activeSnapshotId || index === selectedSnapshotIndex
              );

              return (
                <button
                  key={snapshot.id ?? index}
                  type="button"
                  onClick={() => handleJumpToSnapshot(snapshot)}
                  disabled={disabled || !canJumpSnapshots}
                  className={joinClasses(
                    'absolute top-[calc(50%+14px)] z-20 -translate-x-1/2 -translate-y-1/2 rounded-full border px-2 py-0.5 text-[10px] font-medium shadow-sm transition',
                    selected
                      ? 'border-indigo-400 bg-indigo-100 text-indigo-900 dark:border-indigo-500 dark:bg-indigo-500/20 dark:text-indigo-100'
                      : 'border-slate-300 bg-white text-slate-600 hover:border-slate-400 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300 dark:hover:border-slate-500',
                    (disabled || !canJumpSnapshots) && 'cursor-not-allowed opacity-60',
                  )}
                  style={{ left }}
                  aria-label={snapshot.label}
                  title={snapshot.label}
                >
                  {snapshot.label}
                </button>
              );
            })}

            <input
              type="range"
              min={0}
              max={Math.max(0, resolvedTotalFrames - 1)}
              step={1}
              value={displayFrame}
              onChange={handleScrubberInput}
              onBlur={handleScrubberBlur}
              disabled={disabled || !canSeek}
              aria-label={`${title} scrubber`}
              aria-valuemin={0}
              aria-valuemax={Math.max(0, resolvedTotalFrames - 1)}
              aria-valuenow={displayFrame}
              aria-valuetext={`${formatFrame(displayFrame)}${Number.isFinite(resolvedCurrentTimeMs) ? `, ${formatDurationMs(resolvedCurrentTimeMs)}` : ''}`}
              className={joinClasses(
                'absolute inset-0 z-30 h-10 w-full cursor-pointer opacity-0',
                (disabled || !canSeek) && 'cursor-not-allowed',
              )}
            />

            <div
              className={joinClasses(
                'pointer-events-none absolute top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white bg-slate-900 shadow',
                'dark:border-slate-950 dark:bg-slate-100',
              )}
              style={{
                left: formatPercent(playheadProgress * 100),
                width: compact ? '0.65rem' : '0.875rem',
                height: compact ? '0.65rem' : '0.875rem',
              }}
              aria-hidden="true"
            />
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          {canSeek && (
            <>
              <button
                type="button"
                onClick={() => invokeSeek(0, { reason: 'timeline-home' })}
                disabled={disabled}
                className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-900"
              >
                Start
              </button>

              <button
                type="button"
                onClick={() => invokeSeek(safeFrameForProgress - 1, { reason: 'timeline-previous-frame' })}
                disabled={disabled || safeFrameForProgress <= 0}
                className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-900"
              >
                Back 1
              </button>

              <button
                type="button"
                onClick={() => invokeSeek(safeFrameForProgress + 1, { reason: 'timeline-next-frame' })}
                disabled={disabled || safeFrameForProgress >= resolvedTotalFrames - 1}
                className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-900"
              >
                Forward 1
              </button>

              <button
                type="button"
                onClick={() => invokeSeek(resolvedTotalFrames - 1, { reason: 'timeline-end' })}
                disabled={disabled}
                className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-900"
              >
                End
              </button>
            </>
          )}

          {showSnapshots && resolvedSnapshots.length > 0 && (
            <>
              {canJumpSnapshots && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const prevIndex = selectedSnapshotIndex > 0 ? selectedSnapshotIndex - 1 : -1;
                      if (prevIndex >= 0) handleJumpToSnapshot(resolvedSnapshots[prevIndex]);
                    }}
                    disabled={disabled || selectedSnapshotIndex <= 0}
                    className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-900"
                  >
                    Prev snapshot
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const nextIndex = selectedSnapshotIndex >= 0 && selectedSnapshotIndex < resolvedSnapshots.length - 1
                        ? selectedSnapshotIndex + 1
                        : -1;
                      if (nextIndex >= 0) handleJumpToSnapshot(resolvedSnapshots[nextIndex]);
                    }}
                    disabled={disabled || selectedSnapshotIndex < 0 || selectedSnapshotIndex >= resolvedSnapshots.length - 1}
                    className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-900"
                  >
                    Next snapshot
                  </button>
                </>
              )}

              <span className="ml-auto text-xs text-slate-500 dark:text-slate-400">
                {resolvedSnapshots.length} snapshot{resolvedSnapshots.length === 1 ? '' : 's'}
              </span>
            </>
          )}
        </div>

        {showKeyboardHelp && (
          <p className="mt-3 text-xs leading-5 text-slate-500 dark:text-slate-400">
            Keyboard: <span className="font-medium">←/→</span> scrub one frame, <span className="font-medium">Home/End</span> jump to start/end, <span className="font-medium">PageUp/PageDown</span> jump 10 frames, <span className="font-medium">Space</span> play/pause.
          </p>
        )}
      </div>
    </section>
  );
}