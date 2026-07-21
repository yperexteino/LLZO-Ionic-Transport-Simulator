import React, { useMemo } from 'react';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  Label,
  ReferenceLine
} from 'recharts';

import { useStore } from '../store/useStore';
import { generateDopingSweep } from '../engine/simulationEngine';

/* ================= CUSTOM TOOLTIP ================= */

const CustomTooltip = ({ active, payload }) => {
  if (!active || !payload || payload.length === 0) return null;

  const d = payload[0].payload;

  return (
    <div style={{
      background: '#fff',
      padding: '10px',
      border: '1px solid #ccc',
      borderRadius: '8px',
      boxShadow: '0 2px 6px rgba(0,0,0,0.1)'
    }}>
      <div><strong>Doping:</strong> {d.dopingPercent.toFixed(2)}%</div>
      <div><strong>T:</strong> {d.temperature.toFixed(0)} K</div>

      <div style={{ color: '#1f77b4' }}>
        <strong>log₁₀(σ):</strong> {d.logConductivity.toFixed(4)}
      </div>

      <div style={{ fontSize: '0.9em' }}>
        <strong>σ:</strong> {d.conductivity.toExponential(3)} S/cm
      </div>

      <div style={{ fontSize: '0.9em', marginTop: '4px' }}>
        <strong>Ea:</strong> {d.activationEnergy.toFixed(3)} eV
      </div>

      <div style={{ fontSize: '0.85em', marginTop: '4px', color: '#666' }}>
        carriers: {d.carrierFactor.toFixed(3)} | mobility: {d.mobilityFactor.toFixed(3)}
      </div>
    </div>
  );
};

/* ================= COMPONENT ================= */

export default function DopingChart() {
  const temperature = useStore((s) => s.temperature);
  const params = useStore((s) => s.calibration);

  /* ---------------- DATA GENERATION ---------------- */

  const chartData = useMemo(() => {
    try {
      const sweep = generateDopingSweep(temperature, params);
      return sweep.data;
    } catch (err) {
      console.error('Doping sweep error:', err);
      return [];
    }
  }, [temperature, params]);

  /* ---------------- PEAK DETECTION ---------------- */

  const peak = useMemo(() => {
    if (!chartData || chartData.length === 0) return null;

    let best = null;

    for (const p of chartData) {
      if (!Number.isFinite(p.logConductivity)) continue;

      if (!best || p.logConductivity > best.logConductivity) {
        best = p;
      }
    }

    return best;
  }, [chartData]);

  /* ---------------- OPTIONAL: HALF-MAX WIDTH (ADVANCED) ---------------- */
  // Useful for later research (peak sharpness / disorder analysis)

  const halfMax = useMemo(() => {
    if (!peak) return null;
    return peak.logConductivity - Math.log10(2);
  }, [peak]);

  return (
    <div style={{
      width: '100%',
      height: 420,
      backgroundColor: '#fff',
      padding: '12px',
      borderRadius: '10px',
      boxShadow: '0 2px 6px rgba(0,0,0,0.1)'
    }}>
      <h3 style={{
        textAlign: 'center',
        fontFamily: 'sans-serif',
        color: '#222'
      }}>
        Isothermal Transport: log₁₀(σ) vs F-Doping @ {temperature.toFixed(0)} K
      </h3>

      <ResponsiveContainer width="100%" height="90%">
        <LineChart
          data={chartData}
          margin={{ top: 20, right: 30, left: 25, bottom: 25 }}
        >
          <CartesianGrid strokeDasharray="3 3" stroke="#ddd" />

          <XAxis
            dataKey="dopingPercent"
            type="number"
            domain={[0, 10]}
            tick={{ fill: '#555' }}
          >
            <Label
              value="Fluorine Doping (%)"
              position="insideBottom"
              offset={-10}
              fill="#333"
            />
          </XAxis>

          <YAxis tick={{ fill: '#555' }}>
            <Label
              value="log₁₀ Conductivity (S/cm)"
              angle={-90}
              position="insideLeft"
              style={{ textAnchor: 'middle' }}
              fill="#333"
            />
          </YAxis>

          <Tooltip content={<CustomTooltip />} />
          <Legend verticalAlign="top" height={30} />

          {/* 🔥 PEAK LINE (CORE RESULT OF PAPER) */}
          {peak && (
            <ReferenceLine
              x={peak.dopingPercent}
              stroke="#ff7f0e"
              strokeDasharray="4 4"
              label={{
                value: `Peak ≈ ${peak.dopingPercent.toFixed(2)}%`,
                position: 'insideTopLeft',
                fill: '#ff7f0e',
                fontSize: 12,
                fontWeight: 'bold'
              }}
            />
          )}

          {/* Optional horizontal reference */}
          {halfMax && (
            <ReferenceLine
              y={halfMax}
              stroke="#999"
              strokeDasharray="2 2"
            />
          )}

          <Line
            name={`σ at ${temperature.toFixed(0)} K`}
            type="linear"  // ✔ physics-correct (NO smoothing)
            dataKey="logConductivity"
            stroke="#1f77b4"
            strokeWidth={3}
            dot={false}
            activeDot={{ r: 6 }}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
