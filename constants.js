/**
 * ============================================
 * LLZO F-DOPED SIMULATION CONSTANTS (FINAL)
 * ============================================
 * Guarantees:
 * - numerical stability
 * - physics-safe computation
 * - calibration extensibility
 * - future validation compatibility
 */

/* ---------------- Core Physics ---------------- */
export const KB_EV = 8.617333262145e-5;

/* ---------------- Bounds ---------------- */
export const T_MIN = 300;
export const T_MAX = 1400;

export const F_DOPING_MIN = 0.0;
export const F_DOPING_MAX = 0.10;

/* ---------------- Defaults ---------------- */
export const DEFAULT_TEMPERATURE = 300;
export const DEFAULT_DOPING = 0.03;

/* ---------------- Sampling ---------------- */
export const DEFAULT_TEMPERATURE_STEP = 25;
export const DEFAULT_DOPING_STEP = 0.005;

/* ---------------- Numerical Safety ---------------- */
export const EPSILON = 1e-12;
export const MAX_EXP_ARG = 700;   // prevents overflow in exp()
export const MIN_EXP_ARG = -700;  // prevents underflow

/* ---------------- Model Calibration ---------------- */
export const MODEL_PARAMS = Object.freeze({
  version: 1,

  /* Arrhenius */
  baseActivationEnergy: 0.35,
  conductivityPrefactor: 1e-3,
  diffusionPrefactor: 1e-8,

  /* Vacancy generation */
  vacancyBoostFactor: 2.5,
  vacancyGenerationSlope: 120,
  vacancySaturationDoping: 0.035,

  /* Phase stabilization */
  cubicStabilizationCenter: 0.02,
  cubicStabilizationSharpness: 160,
  tetragonalPenalty: 0.65,

  /* Defect association */
  associationThreshold: 0.04,
  associationSharpness: 90,

  /* Clustering */
  clusteringThreshold: 0.045,
  clusteringSharpness: 70,
  clusteringPenaltyMax: 0.90,

  /* Energy penalty */
  defectAssociationEnergy: 0.05,

  /* Stability floors */
  minEffectiveMobility: 1e-12,
  minConductivity: 0,
  minDiffusivity: 0,

  /* Target */
  optimalDoping: 0.03,
});

/* ---------------- Core Numeric Utilities ---------------- */

export function isFiniteNumber(value) {
  return Number.isFinite(value) && !Number.isNaN(value);
}

export function safeNumber(value, fallback = 0) {
  const n = Number(value);
  return isFiniteNumber(n) ? n : fallback;
}

/**
 * Strict clamp (no hidden fallback bias)
 */
export function clamp(value, min, max) {
  const n = Number(value);
  if (!isFiniteNumber(n)) return min; // explicit fallback
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

/**
 * Safe exponential for Arrhenius equations
 */
export function safeExp(x) {
  if (!isFiniteNumber(x)) return 0;
  if (x > MAX_EXP_ARG) return Math.exp(MAX_EXP_ARG);
  if (x < MIN_EXP_ARG) return Math.exp(MIN_EXP_ARG);
  return Math.exp(x);
}

/* ---------------- Normalization ---------------- */

export function normalizeTemperature(value, fallback = DEFAULT_TEMPERATURE) {
  const t = clamp(value, T_MIN, T_MAX);
  return isFiniteNumber(t) ? t : fallback;
}

export function normalizeDoping(value, fallback = DEFAULT_DOPING) {
  const d = clamp(value, F_DOPING_MIN, F_DOPING_MAX);
  return isFiniteNumber(d) ? d : fallback;
}

/**
 * Normalize doping relative to optimal (~3%)
 * Useful for peak modeling
 */
export function normalizeToOptimal(doping, optimal = MODEL_PARAMS.optimalDoping) {
  if (!isFiniteNumber(doping)) return 0;
  return doping / (optimal + EPSILON);
}

/**
 * Normalize temperature to [0,1]
 */
export function normalizeTemperatureScale(T) {
  return (T - T_MIN) / (T_MAX - T_MIN + EPSILON);
}

/* ---------------- Logistic / Smooth Functions ---------------- */

/**
 * Smooth transition (used for phase, clustering, etc.)
 */
export function logistic(x, center, sharpness) {
  const arg = -sharpness * (x - center);
  return 1 / (1 + safeExp(arg));
}

/* ---------------- Engine Guard ---------------- */

export function enforcePhysicalBounds({ temperature, doping }) {
  return {
    temperature: normalizeTemperature(temperature),
    doping: normalizeDoping(doping),
  };
}
