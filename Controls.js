import React, { useMemo } from 'react';
import { useStore } from '../store/useStore';
import { calculateTransportProperties } from '../engine/conductivityModel';
import {
  T_MIN,
  T_MAX,
  F_DOPING_MIN,
  F_DOPING_MAX,
  clamp,
} from '../engine/constants';

/* ================= FORMAT HELPERS ================= */

const formatExp = (v) =>
  Number.isFinite(v) ? v.toExponential(3) : '—';

const formatFixed = (v, n = 3) =>
  Number.isFinite(v) ? v.toFixed(n) : '—';

/* ================= SAFE LOG ================= */

const safeLog10 = (v) => {
  if (!Number.isFinite(v) || v <= 0) return -15;
  return Math.log10(v);
};

/* ================= COMPONENT ================= */

export default function Controls() {
  /* ---------------- STORE ---------------- */

  const temperature = useStore((s) => s.temperature);
  const doping = useStore((s) => s.doping);
  const params = useStore((s) => s.calibration);

  const setTemperature = useStore((s) => s.setTemperature);
  const setDoping = useStore((s) => s.setDoping);

  /* ---------------- LIVE PHYSICS ---------------- */

  const live = useMemo(() => {
    try {
      const props = calculateTransportProperties(
        temperature,
        doping,
        params
      );

      const logConductivity = safeLog10(props.conductivity);

      return {
        ...props,
        logConductivity,
      };
    } catch (e) {
      console.error('Live calc error:', e);

      // 🔒 Hard fallback (prevents UI crashes)
      return {
        conductivity: 0,
        diffusion: 0,
        activationEnergy: 0,
        logConductivity: -15,
        carrierFactor: 0,
        mobilityFactor: 0,
        vacancyBoost: 0,
        associationPenalty: 0,
        clusteringPenalty: 0,
        isCubicPhase: false,
      };
    }
  }, [temperature, doping, params]);

  /* ---------------- HANDLERS ---------------- */

  const handleTemp = (e) => {
    const val = clamp(Number(e.target.value), T_MIN, T_MAX);
    setTemperature(val);
  };

  const handleDoping = (e) => {
    const percent = Number(e.target.value);
    const frac = clamp(percent / 100, F_DOPING_MIN, F_DOPING_MAX);
    setDoping(frac);
  };

  /* ================= UI ================= */

  return (
    <div style={{
      width: '100%',
      background: '#fff',
      padding: '20px',
      borderRadius: '10px',
      boxShadow: '0 2px 6px rgba(0,0,0,0.1)',
      display: 'flex',
      flexDirection: 'column',
      gap: '22px'
    }}>
      {/* TITLE */}
      <h3 style={{
        margin: 0,
        fontFamily: 'sans-serif',
        borderBottom: '2px solid #eee',
        paddingBottom: '10px'
      }}>
        Simulation Controls
      </h3>

      {/* ================= SLIDERS ================= */}

      <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>

        {/* Temperature */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <strong>Temperature</strong>
            <span>{formatFixed(temperature, 0)} K</span>
          </div>

          <input
            type="range"
            min={T_MIN}
            max={T_MAX}
            step={5}
            value={temperature}
            onChange={handleTemp}
            style={{ width: '100%' }}
          />
        </div>

        {/* Doping */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <strong>F-Doping</strong>
            <span>{formatFixed(doping * 100, 2)}%</span>
          </div>

          <input
            type="range"
            min={F_DOPING_MIN * 100}
            max={F_DOPING_MAX * 100}
            step={0.1}
            value={doping * 100}
            onChange={handleDoping}
            style={{ width: '100%' }}
          />
        </div>
      </div>

      {/* ================= LIVE DIAGNOSTICS ================= */}

      <div style={{
        background: '#f8f9fa',
        padding: '15px',
        borderRadius: '8px',
        border: '1px solid #e0e0e0',
        fontFamily: 'monospace',
        fontSize: '13px'
      }}>
        <div style={{
          fontWeight: 'bold',
          marginBottom: '10px',
          color: '#1f77b4',
          borderBottom: '1px solid #ddd',
          paddingBottom: '5px'
        }}>
          Live Diagnostics
        </div>

        {/* PRIMARY METRICS */}
        <div style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: '8px'
        }}>
          <div>
            σ<br />
            <strong>{formatExp(live.conductivity)} S/cm</strong>
          </div>

          <div>
            D<br />
            <strong>{formatExp(live.diffusion)} cm²/s</strong>
          </div>

          <div>
            log₁₀(σ)<br />
            <strong>{formatFixed(live.logConductivity)}</strong>
          </div>

          <div>
            Eₐ<br />
            <strong>{formatFixed(live.activationEnergy)} eV</strong>
          </div>
        </div>

        {/* PHASE + TRANSPORT */}
        <div style={{
          marginTop: '10px',
          borderTop: '1px dashed #ccc',
          paddingTop: '10px'
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            Phase:
            <strong>
              {live.isCubicPhase ? 'Cubic' : 'Tetragonal'}
            </strong>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            Mobility:
            <strong>{formatFixed(live.mobilityFactor)}</strong>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            Carriers:
            <strong>{formatFixed(live.carrierFactor)}</strong>
          </div>
        </div>

        {/* DEFECT PHYSICS */}
        <div style={{
          marginTop: '10px',
          borderTop: '1px dashed #ccc',
          paddingTop: '10px'
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            Vacancy Boost:
            <span>{formatFixed(live.vacancyBoost)}×</span>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            Association:
            <span>{formatFixed(live.associationPenalty)}</span>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            Clustering:
            <span>{formatFixed(live.clusteringPenalty)}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
