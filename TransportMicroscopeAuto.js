import React, {
  forwardRef,
  useEffect,
  useMemo,
  useRef,
  useState,
  useImperativeHandle,
  useCallback,
} from 'react';

import TransportMicroscope from './TransportMicroscope';
import TransportMicroscopeGL from './TransportMicroscopeGL';

// ---------- CONFIG ----------

const DEFAULT_POLICY = {
  preferWebGL: true,
  minGridForGL: 64 * 64,
  force2D: false,
  forceGL: false,
  dynamicSwitch: false,
  fpsThresholdLow: 20,
  fpsThresholdHigh: 50,
};

// ---------- WEBGL VALIDATION ----------

function validateWebGL() {
  try {
    const canvas = document.createElement('canvas');
    const gl =
      canvas.getContext('webgl2') ||
      canvas.getContext('webgl');

    if (!gl) return { supported: false };

    const vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, 'void main(){gl_Position=vec4(0.0);}');
    gl.compileShader(vs);

    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      return { supported: false };
    }

    return {
      supported: true,
      version: gl instanceof WebGL2RenderingContext ? 2 : 1,
    };
  } catch {
    return { supported: false };
  }
}

// ---------- DEVICE HEURISTICS ----------

function estimateDeviceTier() {
  if (typeof navigator === 'undefined') return 'unknown';
  const cores = navigator.hardwareConcurrency || 4;
  if (cores >= 12) return 'high';
  if (cores >= 6) return 'medium';
  return 'low';
}

// ---------- CONFIG HASH ----------

function hashConfig(config) {
  try {
    return JSON.stringify({
      width: config?.width,
      height: config?.height,
      seed: config?.seed,
    });
  } catch {
    return 'default';
  }
}

// ---------- COMPONENT ----------

const TransportMicroscopeAuto = forwardRef(function TransportMicroscopeAuto(
  {
    mode = 'auto',
    policy = {},
    initialConfig = {},
    onModeSelected,
    onReady, // forwarded hook
    ...props
  },
  ref
) {
  const mergedPolicy = useMemo(
    () => ({ ...DEFAULT_POLICY, ...policy }),
    [policy]
  );

  const innerRef = useRef(null);

  const [selectedMode, setSelectedMode] = useState('2d');
  const [reason, setReason] = useState('initial');

  // 🔥 Baton pass state (FIXED)
  const [pendingBatonPass, setPendingBatonPass] = useState(null);

  const isSwitchingRef = useRef(false);
  const fpsRef = useRef(60);

  const configKey = useMemo(
    () => hashConfig(initialConfig),
    [initialConfig]
  );

  // ---------- MODE DECISION ----------
  useEffect(() => {
    const webgl = validateWebGL();
    const deviceTier = estimateDeviceTier();

    const gridSize =
      (initialConfig.width || 64) *
      (initialConfig.height || 64);

    let nextMode = '2d';
    let reasonText = 'fallback';

    if (mode === '2d' || mergedPolicy.force2D) {
      nextMode = '2d';
      reasonText = 'forced-2d';
    } else if (mode === 'gl' || mergedPolicy.forceGL) {
      nextMode = webgl.supported ? 'gl' : '2d';
      reasonText = webgl.supported ? 'forced-gl' : 'gl-failed';
    } else {
      if (!webgl.supported) {
        nextMode = '2d';
        reasonText = 'no-webgl';
      } else if (!mergedPolicy.preferWebGL) {
        nextMode = '2d';
        reasonText = 'policy-2d';
      } else {
        if (gridSize >= mergedPolicy.minGridForGL) {
          nextMode = 'gl';
          reasonText = 'large-grid';
        } else if (deviceTier === 'high') {
          nextMode = 'gl';
          reasonText = 'high-device';
        } else if (deviceTier === 'medium' && gridSize > 32 * 32) {
          nextMode = 'gl';
          reasonText = 'medium-device';
        } else {
          nextMode = '2d';
          reasonText = 'small-grid';
        }
      }
    }

    setSelectedMode(nextMode);
    setReason(reasonText);

    onModeSelected?.({
      mode: nextMode,
      reason: reasonText,
      webgl,
      deviceTier,
      gridSize,
    });
  }, [mode, mergedPolicy, configKey, onModeSelected]);

  // ---------- SAFE SWITCH (NO RACE CONDITION) ----------

  const switchModeSafely = useCallback(async (nextMode) => {
    if (isSwitchingRef.current || selectedMode === nextMode) return;

    isSwitchingRef.current = true;

    try {
      const snapshot = await innerRef.current?.getSnapshot();
      setPendingBatonPass(snapshot); // ← deterministic
      setSelectedMode(nextMode);
    } catch (err) {
      console.warn('Switch failed:', err);
      isSwitchingRef.current = false;
    }
  }, [selectedMode]);

  // ---------- HANDLE READY (BATON PASS APPLY) ----------

  const handleReady = useCallback((info) => {
    if (pendingBatonPass) {
      innerRef.current?.loadSnapshot(pendingBatonPass);
      setPendingBatonPass(null);
      isSwitchingRef.current = false;
    }

    onReady?.(info);
  }, [pendingBatonPass, onReady]);

  // ---------- FPS TRACKER (FIXED CLEANUP) ----------

  useEffect(() => {
    let last = performance.now();
    let frames = 0;
    let frameId;

    const loop = () => {
      frames++;
      const now = performance.now();

      if (now - last >= 1000) {
        fpsRef.current = frames;
        frames = 0;
        last = now;
      }

      frameId = requestAnimationFrame(loop);
    };

    frameId = requestAnimationFrame(loop);

    return () => {
      if (frameId) cancelAnimationFrame(frameId);
    };
  }, []);

  // ---------- DYNAMIC SWITCH ----------

  useEffect(() => {
    if (!mergedPolicy.dynamicSwitch) return;

    const interval = setInterval(() => {
      const fps = fpsRef.current;

      if (selectedMode === 'gl' && fps < mergedPolicy.fpsThresholdLow) {
        switchModeSafely('2d');
      }

      if (selectedMode === '2d' && fps > mergedPolicy.fpsThresholdHigh) {
        switchModeSafely('gl');
      }
    }, 3000);

    return () => clearInterval(interval);
  }, [mergedPolicy, selectedMode, switchModeSafely]);

  // ---------- ERROR FALLBACK ----------

  const handleError = useCallback((err) => {
    console.warn('Renderer failed → fallback to 2D', err);
    switchModeSafely('2d');
  }, [switchModeSafely]);

  // ---------- REF API ----------

  useImperativeHandle(ref, () => ({
    play: () => innerRef.current?.play(),
    pause: () => innerRef.current?.pause(),
    step: (n) => innerRef.current?.step(n),
    reset: (cfg) => innerRef.current?.reset(cfg),
    setSpeed: (s) => innerRef.current?.setSpeed(s),
    updateParameters: (p) => innerRef.current?.updateParameters(p),
    setDebugMode: (v) => innerRef.current?.setDebugMode(v),
    saveSnapshot: () => innerRef.current?.saveSnapshot(),
    loadSnapshot: (snap) => innerRef.current?.loadSnapshot(snap),
    exportPng: () => innerRef.current?.exportPng(),
    exportCsv: () => innerRef.current?.exportCsv(),
    exportSnapshot: () => innerRef.current?.exportSnapshot(),
    getSnapshot: () => innerRef.current?.getSnapshot(),
    getState: () => innerRef.current?.getState(),
    selectSite: (i) => innerRef.current?.selectSite(i),
    getMode: () => selectedMode,
    getModeReason: () => reason,
  }));

  // ---------- RENDER ----------

  const Renderer =
    selectedMode === 'gl'
      ? TransportMicroscopeGL
      : TransportMicroscope;

  return (
    <Renderer
      ref={innerRef}
      initialConfig={initialConfig}
      onReady={handleReady}   // 🔥 FIXED baton sync
      onError={handleError}
      {...props}
    />
  );
});

TransportMicroscopeAuto.displayName = 'TransportMicroscopeAuto';

export default TransportMicroscopeAuto;
