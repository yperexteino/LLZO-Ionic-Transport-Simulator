import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/* ------------------ SAFE ASYNC WRAPPER ------------------ */

function useSafeAsync(onError) {
  const activeRef = useRef(true);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  return useCallback(async (fn) => {
    try {
      const res = await fn();
      if (!activeRef.current) return;
      return res;
    } catch (e) {
      if (typeof onError === 'function') {
        onError(e);
      } else {
        console.warn('Transport action failed:', e);
      }
    }
  }, [onError]);
}

/* ------------------ COMPONENT ------------------ */

export default function TransportControlPanel({
  controller,
  title = 'Transport Control',
  className = '',
  onError,
}) {
  const safeAsync = useSafeAsync(onError);

  /* ----------- REACTIVE STATUS SUBSCRIPTION ----------- */

  const readStatus = useCallback(() => {
    if (!controller) return {};
    if (typeof controller.getStatus === 'function') return controller.getStatus() ?? {};
    if (controller.status && typeof controller.status === 'object') return controller.status;
    return {};
  }, [controller]);

  const [status, setStatus] = useState(() => readStatus());

  useEffect(() => {
    // Ensure we sync if the controller instance itself changes
    setStatus(readStatus());

    if (!controller?.subscribe) return;

    // Subscribe to the controller's internal state changes
    const unsub = controller.subscribe((next) => {
      const nextStatus =
        next?.status && typeof next.status === 'object'
          ? next.status
          : readStatus();
      setStatus(nextStatus);
    });

    return () => {
      if (typeof unsub === 'function') unsub();
    };
  }, [controller, readStatus]);

  /* ----------- DERIVED STATE (REACTIVE) ----------- */

  const {
    running = false,
    paused = false,
    busy = false,
    ready = true,
  } = status;

  const isStopped = !running && !paused;
  const canRun = ready && !busy;

  // Cheap computations — moved out of useMemo for cleaner "Final Form" logic
  const statusLabel = busy ? 'Busy' : running ? 'Running' : paused ? 'Paused' : 'Idle';
  const statusColor = busy ? '#b45309' : running ? '#166534' : '#475569';

  const cardStyle = {
    width: '100%',
    background: '#ffffff',
    border: '1px solid #d9e2ec',
    borderRadius: '14px',
    boxShadow: '0 8px 24px rgba(15, 23, 42, 0.08)',
    overflow: 'hidden',
  };

  const sectionLabelStyle = {
    fontSize: '10px',
    fontWeight: 700,
    letterSpacing: '0.12em',
    textTransform: 'uppercase',
    color: '#64748b',
    marginBottom: '8px',
  };

  const buttonStyle = (variant = 'primary', disabled = false) => {
    const variants = {
      primary: {
        background: disabled ? '#cbd5e1' : '#0f766e',
        color: '#ffffff',
        border: '1px solid transparent',
      },
      neutral: {
        background: disabled ? '#f8fafc' : '#ffffff',
        color: disabled ? '#94a3b8' : '#0f172a',
        border: '1px solid #cbd5e1',
      },
      danger: {
        background: disabled ? '#fecaca' : '#dc2626',
        color: '#ffffff',
        border: '1px solid transparent',
      },
    };

    return {
      ...variants[variant],
      minWidth: '96px',
      padding: '10px 14px',
      borderRadius: '10px',
      fontSize: '14px',
      fontWeight: 600,
      cursor: disabled ? 'not-allowed' : 'pointer',
      opacity: disabled ? 0.65 : 1,
      transition: 'all 140ms ease',
    };
  };

  /* ----------- ACTION HANDLERS ----------- */

  const handlePlay = useCallback(() => {
    if (!controller || !canRun) return;
    safeAsync(() => controller.start?.());
  }, [controller, canRun, safeAsync]);

  const handlePause = useCallback(() => {
    if (!controller || !running) return;
    safeAsync(() => controller.pause?.());
  }, [controller, running, safeAsync]);

  const handleStop = useCallback(() => {
    if (!controller || isStopped) return;
    safeAsync(() => controller.stop?.() ?? controller.pause?.());
  }, [controller, isStopped, safeAsync]);

  const handleReset = useCallback(() => {
    if (!controller) return;
    safeAsync(() => controller.reset?.());
  }, [controller, safeAsync]);

  const handleStepForward = useCallback(() => {
    if (!controller || busy) return;
    safeAsync(() => controller.stepForward?.() ?? controller.step?.());
  }, [controller, busy, safeAsync]);

  const handleStepBackward = useCallback(() => {
    if (!controller || busy) return;
    safeAsync(() => controller.stepBackward?.() ?? controller.undo?.());
  }, [controller, busy, safeAsync]);

  const handleBurst = useCallback(() => {
    if (!controller || busy) return;
    safeAsync(async () => {
      if (typeof controller.burst === 'function') return controller.burst();
      if (typeof controller.step === 'function') {
        for (let i = 0; i < 5; i += 1) {
          await controller.step();
        }
      }
    });
  }, [controller, busy, safeAsync]);

  /* ------------------ UI ------------------ */

  return (
    <section className={className} style={cardStyle}>
      <div style={{ padding: '18px 18px 12px', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', gap: '12px', alignItems: 'center' }}>
        <h3 style={{ margin: 0, fontSize: '20px', fontWeight: 700, color: '#0f172a' }}>{title}</h3>
        <span
          aria-live="polite"
          style={{
            padding: '6px 10px',
            borderRadius: '999px',
            background: `${statusColor}14`,
            color: statusColor,
            fontSize: '10px',
            fontWeight: 800,
            letterSpacing: '0.12em',
            textTransform: 'uppercase',
            whiteSpace: 'nowrap',
          }}
        >
          {statusLabel}
        </span>
      </div>

      <div style={{ padding: '18px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
        {/* PRIMARY EXECUTION GROUP */}
        <div>
          <div style={sectionLabelStyle}>Execution</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
            <button
              type="button"
              onClick={handlePlay}
              disabled={!canRun}
              aria-label="Start simulation"
              style={buttonStyle('primary', !canRun)}
            >
              Start
            </button>

            <button
              type="button"
              onClick={handlePause}
              disabled={!running}
              aria-label="Pause simulation"
              style={buttonStyle('neutral', !running)}
            >
              Pause
            </button>

            <button
              type="button"
              onClick={handleStop}
              disabled={isStopped}
              aria-label="Stop simulation"
              style={buttonStyle('danger', isStopped)}
            >
              Stop
            </button>

            <button
              type="button"
              onClick={handleReset}
              aria-label="Reset simulation"
              style={buttonStyle('neutral', false)}
            >
              Reset
            </button>
          </div>
        </div>

        {/* STEPPING GROUP */}
        <div>
          <div style={sectionLabelStyle}>Navigation</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
            <button
              type="button"
              onClick={handleStepBackward}
              disabled={busy}
              aria-label="Step backward"
              style={buttonStyle('neutral', busy)}
            >
              Step Back
            </button>

            <button
              type="button"
              onClick={handleStepForward}
              disabled={busy}
              aria-label="Step forward"
              style={buttonStyle('neutral', busy)}
            >
              Step Fwd
            </button>

            <button
              type="button"
              onClick={handleBurst}
              disabled={busy || !ready}
              aria-label="Burst execute"
              style={buttonStyle('neutral', busy || !ready)}
            >
              Burst
            </button>
          </div>
        </div>

        {/* TELEMETRY MINI-GRID */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px', paddingTop: '4px' }} aria-live="polite">
          {[
            { label: 'Run', active: running },
            { label: 'Pause', active: paused },
            { label: 'Busy', active: busy },
            { label: 'Ready', active: ready },
          ].map((item) => (
            <div
              key={item.label}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                padding: '10px 8px',
                background: item.active ? '#ecfeff' : '#f8fafc',
              }}
            >
              <div style={{ fontSize: '10px', textTransform: 'uppercase', color: '#64748b', marginBottom: '6px' }}>{item.label}</div>
              <div
                style={{
                  width: '8px',
                  height: '8px',
                  borderRadius: '999px',
                  background: item.active ? '#0f766e' : '#cbd5e1',
                  boxShadow: item.active ? '0 0 10px rgba(15, 118, 110, 0.45)' : 'none',
                }}
              />
            </div>
          ))}
        </div>

        {/* FOOTER ACTIVITY */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderTop: '1px solid #e2e8f0', paddingTop: '14px', fontSize: '12px', color: '#64748b' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span
              aria-hidden="true"
              style={{
                width: '9px',
                height: '9px',
                borderRadius: '999px',
                background: running || busy ? '#0f766e' : '#cbd5e1',
                boxShadow: running || busy ? '0 0 10px rgba(15, 118, 110, 0.45)' : 'none',
              }}
            />
            <span style={{ fontWeight: 600 }}>System {statusLabel.toLowerCase()}</span>
          </div>
          {busy && <span>Processing queue...</span>}
        </div>
      </div>
    </section>
  );
}
