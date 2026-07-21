import {
  KB_EV,
  safeExp,
  clamp,
  EPSILON,
  isFiniteNumber,
} from './constants';

import { evaluateDefectChemistry } from './defectModel';

/**
 * Calculate transport properties for F-doped LLZO
 *
 * Physics:
 * D ∝ μ * exp(-Ea / kT)
 * σ ∝ (n * μ / T) * exp(-Ea / kT)   [Nernst-Einstein]
 *
 * Key Features:
 * - Non-monotonic doping response (~3% peak)
 * - Proper Arrhenius linearity
 * - Numerical stability across full T range
 */
export function calculateTransportProperties(
  temperature,
  doping,
  params
) {
  /* ================= SAFETY ================= */

  const T = clamp(temperature, 300, 1400);
  const d = clamp(doping, 0, 0.10);

  if (!isFiniteNumber(T) || !isFiniteNumber(d)) {
    return {
      conductivity: 0,
      diffusion: 0,
      activationEnergy: 0,
      thermalEnergy: 0,
    };
  }

  /* ================= DEFECT STATE ================= */

  const defectState = evaluateDefectChemistry(d, params);

  const {
    carrierFactor,
    mobilityFactor,
    energyBarrierModifier,
  } = defectState;

  /* ================= ACTIVATION ENERGY ================= */

  const effectiveActivationEnergy =
    params.baseActivationEnergy + energyBarrierModifier;

  /* ================= THERMAL ENERGY ================= */

  const thermalEnergy = Math.max(EPSILON, KB_EV * T);

  /* ================= ARRHENIUS ================= */

  const exponent = -effectiveActivationEnergy / thermalEnergy;

  const arrheniusFactor = safeExp(exponent);

  /* ================= TRANSPORT ================= */

  /**
   * Conductivity (Nernst-Einstein consistent)
   *
   * σ = (A / T) * n * μ * exp(-Ea / kT)
   */
  const conductivity =
    (params.conductivityPrefactor *
      carrierFactor *
      mobilityFactor *
      arrheniusFactor) /
    Math.max(T, EPSILON);

  /**
   * Diffusion
   *
   * D = D0 * μ * exp(-Ea / kT)
   */
  const diffusion =
    params.diffusionPrefactor *
    mobilityFactor *
    arrheniusFactor;

  /* ================= LOG VALUES (FOR ARRHENIUS PLOTS) ================= */

  const logConductivity =
    conductivity > 0 ? Math.log(conductivity) : -Infinity;

  const inverseTemperature = 1000 / T;

  /* ================= FINAL OUTPUT ================= */

  return {
    conductivity: Math.max(params.minConductivity, conductivity),
    diffusion: Math.max(params.minDiffusivity, diffusion),

    activationEnergy: effectiveActivationEnergy,
    thermalEnergy,

    /* Arrhenius diagnostics */
    logConductivity,
    inverseTemperature,

    /* Expose physics */
    carrierFactor,
    mobilityFactor,
    arrheniusFactor,

    /* Full defect state */
    ...defectState,
  };
}

/* =====================================================
 * 🔥 CRITICAL FIX (YOUR ERROR SOLUTION)
 * =====================================================
 * This prevents "computeConductivity not exported" error
 */

export const computeConductivity = calculateTransportProperties;
 