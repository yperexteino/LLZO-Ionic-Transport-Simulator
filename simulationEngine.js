import {
  T_MIN,
  T_MAX,
  DEFAULT_TEMPERATURE_STEP,
  F_DOPING_MIN,
  F_DOPING_MAX,
  DEFAULT_DOPING_STEP,
  clamp,
} from './constants';

import { calculateTransportProperties } from './conductivityModel';

/* =====================================================
 * NUMERICAL UTILITIES
 * ===================================================== */

/**
 * Safe log10 for plotting
 */
const safeLog10 = (value) => {
  if (!Number.isFinite(value) || value <= 0) return -15;
  return Math.log10(Math.max(1e-15, value));
};

/**
 * Deterministic range generator (prevents floating drift)
 */
function generateRange(min, max, step) {
  const values = [];
  const count = Math.floor((max - min) / step);

  for (let i = 0; i <= count; i++) {
    const val = min + i * step;
    values.push(Number(val.toFixed(6)));
  }

  // Ensure max inclusion
  if (values[values.length - 1] < max) {
    values.push(max);
  }

  return values;
}

/* =====================================================
 * TEMPERATURE SWEEP
 * ===================================================== */

export function generateTemperatureSweep(
  fixedDoping,
  params,
  step = DEFAULT_TEMPERATURE_STEP
) {
  const data = [];

  const d = clamp(fixedDoping, F_DOPING_MIN, F_DOPING_MAX);
  const temperatures = generateRange(T_MIN, T_MAX, step);

  for (const T of temperatures) {
    const props = calculateTransportProperties(T, d, params);

    data.push({
      /* Axes */
      temperature: T,
      inverseT: 1000 / T,
      inverseTK: 1 / T,

      /* State */
      doping: d,
      dopingPercent: Number((d * 100).toFixed(2)),

      /* Transport */
      conductivity: props.conductivity,
      diffusion: props.diffusion,

      /* Log values */
      logConductivity: safeLog10(props.conductivity),
      logDiffusion: safeLog10(props.diffusion),

      /* Physics */
      activationEnergy: props.activationEnergy,

      /* Full physics state */
      ...props,
    });
  }

  return {
    type: 'temperatureSweep',
    doping: d,
    dopingPercent: d * 100,
    step,
    count: data.length,
    data,
  };
}

/* =====================================================
 * DOPING SWEEP
 * ===================================================== */

export function generateDopingSweep(
  fixedTemperature,
  params,
  step = DEFAULT_DOPING_STEP
) {
  const data = [];

  const T = clamp(fixedTemperature, T_MIN, T_MAX);
  const dopings = generateRange(F_DOPING_MIN, F_DOPING_MAX, step);

  for (const d of dopings) {
    const props = calculateTransportProperties(T, d, params);

    data.push({
      /* Axes */
      doping: d,
      dopingPercent: Number((d * 100).toFixed(2)),

      /* State */
      temperature: T,

      /* Transport */
      conductivity: props.conductivity,
      diffusion: props.diffusion,

      /* Log values */
      logConductivity: safeLog10(props.conductivity),
      logDiffusion: safeLog10(props.diffusion),

      /* Physics */
      activationEnergy: props.activationEnergy,

      /* Useful diagnostics */
      carrierFactor: props.carrierFactor,
      mobilityFactor: props.mobilityFactor,

      /* Full state */
      ...props,
    });
  }

  return {
    type: 'dopingSweep',
    temperature: T,
    step,
    count: data.length,
    data,
  };
}

/* =====================================================
 * COMPARISON SWEEPS (MULTI-LINE CHARTS)
 * ===================================================== */

export function generateComparisonSweeps(params) {
  const referenceLevels = [0.01, 0.03, 0.05, 0.10];

  return referenceLevels.map((doping) => {
    const sweep = generateTemperatureSweep(doping, params);

    return {
      dopingLevel: doping,
      dopingPercent: doping * 100,
      label: `${(doping * 100).toFixed(1)}% F`,
      ...sweep,
    };
  });
}

/* =====================================================
 * FULL GRID (ADVANCED USE: HEATMAPS / ML)
 * ===================================================== */

export function generateFullGrid(params) {
  const grid = [];

  const temperatures = generateRange(
    T_MIN,
    T_MAX,
    DEFAULT_TEMPERATURE_STEP
  );

  const dopings = generateRange(
    F_DOPING_MIN,
    F_DOPING_MAX,
    DEFAULT_DOPING_STEP
  );

  for (const T of temperatures) {
    for (const d of dopings) {
      const props = calculateTransportProperties(T, d, params);

      grid.push({
        temperature: T,
        doping: d,
        conductivity: props.conductivity,
        diffusion: props.diffusion,
        logConductivity: safeLog10(props.conductivity),
      });
    }
  }

  return grid;
}

/* =====================================================
 * UI HELPERS (CRITICAL FOR CHART INTEGRATION)
 * ===================================================== */

/**
 * Safely extract raw data for charts
 */
export function getSweepData(sweep) {
  if (!sweep || !Array.isArray(sweep.data)) return [];
  return sweep.data;
}

/**
 * Extract data arrays from multiple sweeps
 */
export function getComparisonData(sweeps) {
  if (!Array.isArray(sweeps)) return [];
  return sweeps.map((s) => s.data || []);
}

/**
 * Flatten multi-sweeps into chart-ready structure
 * (optional but powerful for Recharts)
 */
export function flattenComparisonSweeps(sweeps) {
  if (!Array.isArray(sweeps) || sweeps.length === 0) return [];

  const base = sweeps[0].data;

  return base.map((_, i) => {
    const row = {
      inverseT: sweeps[0].data[i].inverseT,
      temperature: sweeps[0].data[i].temperature,
    };

    sweeps.forEach((sweep) => {
      row[sweep.label] =
        sweep.data[i]?.logConductivity ?? null;
    });

    return row;
  });
}