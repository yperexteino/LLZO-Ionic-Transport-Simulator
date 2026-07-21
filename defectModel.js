import {
  clamp,
  EPSILON,
  logistic,
  isFiniteNumber,
} from './constants';

/**
 * Validate and sanitize calibration parameters
 * Prevents runtime corruption from UI sliders or bad inputs
 */
function sanitizeParams(params) {
  if (!params || typeof params !== 'object') return null;

  const safe = {};

  for (const key in params) {
    const val = params[key];
    if (isFiniteNumber(val)) {
      safe[key] = val;
    }
  }

  return safe;
}

/**
 * Evaluate LLZO defect chemistry under F-doping
 *
 * Physics captured:
 * - Vacancy generation (low doping ↑)
 * - Cubic phase stabilization (~2–3%)
 * - Defect association (~4%)
 * - Clustering (>4–5%) → mobility suppression
 *
 * @param {number} doping (fraction: 0 → 0.10)
 * @param {Object} params (from Zustand calibration)
 */
export function evaluateDefectChemistry(doping, params) {
  const p = sanitizeParams(params);

  if (!p) {
    throw new Error('Invalid calibration parameters passed to defect model');
  }

  const d = clamp(doping, 0, 0.10);

  /* =====================================================
   * 1. PHASE TRANSITION (Tetragonal → Cubic)
   * ===================================================== */

  const cubicFraction = logistic(
    d,
    p.cubicStabilizationCenter,
    p.cubicStabilizationSharpness
  );

  const phasePenalty =
    p.tetragonalPenalty * (1 - cubicFraction);

  /* =====================================================
   * 2. VACANCY GENERATION
   * ===================================================== */

  const vacancySigmoid = logistic(
    d,
    p.vacancySaturationDoping,
    p.vacancyGenerationSlope
  );

  const vacancyBoost =
    1 + p.vacancyBoostFactor * vacancySigmoid;

  /* =====================================================
   * 3. DEFECT ASSOCIATION (TRAPPING)
   * ===================================================== */

  const associationPenalty = logistic(
    d,
    p.associationThreshold,
    p.associationSharpness
  );

  /* =====================================================
   * 4. CLUSTERING (HIGH DOPING MOBILITY COLLAPSE)
   * ===================================================== */

  const clusteringRaw = logistic(
    d,
    p.clusteringThreshold,
    p.clusteringSharpness
  );

  const clusteringPenalty =
    p.clusteringPenaltyMax * clusteringRaw;

  /* =====================================================
   * 5. DERIVED PHYSICS
   * ===================================================== */

  /**
   * Carrier factor:
   * - increases with vacancies
   * - reduced by defect association
   * - smooth saturation
   */
  const carrierFactor = Math.max(
    EPSILON,
    vacancyBoost * (1 - 0.85 * associationPenalty)
  );

  /**
   * Mobility factor:
   * - reduced strongly by clustering
   * - requires cubic phase
   * - nonlinear suppression
   */
  const mobilityFactor = Math.max(
    p.minEffectiveMobility,
    cubicFraction * Math.pow(1 - clusteringPenalty, 1.5)
  );

  /**
   * Effective carrier population
   */
  const effectiveCarriers = carrierFactor;

  /**
   * Energy barrier modifier (eV)
   *
   * Contributions:
   * - phase disorder
   * - clustering (network blocking)
   * - defect association (binding energy)
   */
  const energyBarrierModifier =
    phasePenalty +
    clusteringPenalty +
    associationPenalty * p.defectAssociationEnergy;

  /* =====================================================
   * 6. OUTPUT
   * ===================================================== */

  return {
    /* Structural */
    cubicFraction,
    isCubicPhase: cubicFraction > 0.5,

    /* Defect physics */
    vacancyBoost,
    associationPenalty,
    clusteringPenalty,

    /* Transport factors */
    carrierFactor,
    mobilityFactor,
    effectiveCarriers,

    /* Arrhenius modifier */
    energyBarrierModifier,

    /* Debug / validation */
    debug: {
      doping: d,
      vacancySigmoid,
      clusteringRaw,
      phasePenalty,
    },
  };
}
