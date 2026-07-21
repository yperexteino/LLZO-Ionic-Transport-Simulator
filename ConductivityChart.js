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
  Label
} from 'recharts';

import { useStore } from '../store/useStore';
import { generateComparisonSweeps } from '../engine/simulationEngine';

/* Scientific color palette */
const COLORS = ['#1f77b4', '#2ca02c', '#ff7f0e', '#d62728'];

/* ================= CUSTOM TOOLTIP ================= */

const CustomTooltip = ({ active, payload }) => {
  if (!active || !payload || payload.length === 0) return null;

  const point = payload[0].payload;

  return (
    <div style={{
      background: '#fff',
      padding: '10px',
      border: '1px solid #ccc',
      borderRadius: '8px'
    }}>
      <div><strong>T:</strong> {point.temperature.toFixed(1)} K</div>
      <div><strong>1000/T:</strong> {point.inverseT.toFixed(3)}</div>

      {payload.map((entry, i) => (
        <div key={i} style={{ color: entry.color }}>
          <strong>{entry.name}</strong>: {entry.value.toFixed(4)} (log₁₀ σ)
        </div>
      ))}
    </div>
  );
};

/* ================= COMPONENT ================= */

export default function ConductivityChart() {
  const params = useStore((state) => state.calibration);

  const chartData = useMemo(() => {
    try {
      const sweeps = generateComparisonSweeps(params);
      if (!sweeps || sweeps.length === 0) return [];

      const baseSweep = sweeps[0].data;

      return baseSweep.map((point, index) => {
        const row = {
          inverseT: point.inverseT,
          temperature: point.temperature,
        };

        sweeps.forEach((sweep) => {
          const sweepPoint = sweep.data[index];
          if (!sweepPoint) return;

          row[sweep.label] = sweepPoint.logConductivity;
        });

        return row;
      });

    } catch (err) {
      console.error('Chart generation error:', err);
      return [];
    }
  }, [params]);

  const lineKeys = chartData.length > 0
    ? Object.keys(chartData[0]).filter(
        (k) => k !== 'inverseT' && k !== 'temperature'
      )
    : [];

  return (
    <div style={{
      width: '100%',
      height: 420,
      backgroundColor: '#ffffff',
      padding: '12px',
      borderRadius: '10px',
      boxShadow: '0 2px 6px rgba(0,0,0,0.1)'
    }}>
      <h3 style={{
        textAlign: 'center',
        fontFamily: 'sans-serif',
        color: '#222'
      }}>
        Arrhenius Plot (LLZO): log₁₀(σ) vs 1000/T
      </h3>

      <ResponsiveContainer width="100%" height="90%">
        <LineChart
          data={chartData}
          margin={{ top: 20, right: 30, left: 25, bottom: 25 }}
        >
          <CartesianGrid strokeDasharray="3 3" stroke="#ddd" />

          {/* ✔ Correct Arrhenius direction */}
          <XAxis
            dataKey="inverseT"
            type="number"
            reversed={false}
            tick={{ fill: '#555' }}
          >
            <Label
              value="1000 / T (K⁻¹)"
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

          {lineKeys.map((key, i) => (
            <Line
              key={key}
              type="linear"   // ✔ FIXED (no spline distortion)
              dataKey={key}
              stroke={COLORS[i % COLORS.length]}
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 5 }}
              isAnimationActive={false} // ✔ performance-safe
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
