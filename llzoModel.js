import {
  DEFAULT_DOPING,
  DEFAULT_TEMPERATURE,
  EPSILON,
  F_DOPING_MAX,
  F_DOPING_MIN,
  KB_EV,
  MODEL_PARAMS,
  T_MAX,
  T_MIN,
  clamp,
  isFiniteNumber,
  safeExp,
} from './constants';
import { evaluateDefectChemistry } from './defectModel';

function mergeCalibration(calibration = null) {
  if (!calibration || typeof calibration !== 'object') {
    return { ...MODEL_PARAMS };
  }

  return {
    ...MODEL_PARAMS,
    ...calibration,
  };
}

function sanitizeInputs(temperature, doping) {
  return {
    temperature: clamp(temperature, T_MIN, T_MAX),
    doping: clamp(doping, F_DOPING_MIN, F_DOPING_MAX),
  };
}

function deriveVacancyFraction(doping, defectState) {
  const vacancyBoost = defectState?.vacancyBoost ?? 1;
  const associationPenalty = defectState?.associationPenalty ?? 0;
  const cubicFraction = defectState?.cubicFraction ?? 0;

  const rawFraction =
    doping *
    (1 + 0.48 * Math.max(0, vacancyBoost - 1)) *
    (1 - 0.32 * associationPenalty) *
    (0.72 + 0.28 * cubicFraction);

  return clamp(rawFraction, 0.0025, 0.35);
}

function deriveTransportLatticeCoefficients(inputs, calibration, defectState, transportState) {
  const activationEnergy = transportState.activationEnergy;
  const mobilityFactor = defectState.mobilityFactor;
  const clusteringPenalty = defectState.clusteringPenalty;
  const associationPenalty = defectState.associationPenalty;
  const cubicFraction = defectState.cubicFraction;

  const vacancyFraction = deriveVacancyFraction(inputs.doping, defectState);
  const effectiveVacancyFraction = vacancyFraction * Math.max(0.15, mobilityFactor);
  const accessibleVacancyFraction = effectiveVacancyFraction * Math.max(0.25, 1 - clusteringPenalty);

  const baseBarrier = clamp(activationEnergy, 0.05, 3.0);
  const associationBarrierPenalty = associationPenalty * calibration.defectAssociationEnergy;
  const clusteringBarrierPenalty = clusteringPenalty * 0.18;
  const barrierSpread = clamp(0.018 + inputs.doping * 0.22, 0.01, 0.12);
  const hopAttemptFrequency = 1e13 * clamp(0.5 + mobilityFactor, 0.25, 2.5);
  const siteMobilityFloor = clamp(calibration.minEffectiveMobility, 1e-12, 0.2);

  return {
    vacancyFraction,
    effectiveVacancyFraction,
    accessibleVacancyFraction,
    baseBarrier,
    associationBarrierPenalty,
    clusteringBarrierPenalty,
    barrierSpread,
    mobilityScale: mobilityFactor,
    cubicFraction,
    hopAttemptFrequency,
    siteMobilityFloor,
    trapStrength: associationPenalty,
    clusterStrength: clusteringPenalty,
    phaseWeight: cubicFraction,
  };
}

export function deriveLlzoModel({
  temperature = DEFAULT_TEMPERATURE,
  doping = DEFAULT_DOPING,
  calibration = null,
} = {}) {
  const inputs = sanitizeInputs(temperature, doping);
  const params = mergeCalibration(calibration);

  if (!isFiniteNumber(inputs.temperature) || !isFiniteNumber(inputs.doping)) {
    return {
      inputs,
      calibration: params,
      defect: null,
      transport: {
        conductivity: 0,
        diffusion: 0,
        activationEnergy: 0,
        thermalEnergy: 0,
        arrheniusFactor: 0,
        logConductivity: -Infinity,
        inverseTemperature: inputs.temperature > 0 ? 1000 / inputs.temperature : 0,
      },
      lattice: {
        vacancyFraction: 0,
        effectiveVacancyFraction: 0,
        accessibleVacancyFraction: 0,
        baseBarrier: 0,
        associationBarrierPenalty: 0,
        clusteringBarrierPenalty: 0,
        barrierSpread: 0,
        mobilityScale: 0,
        cubicFraction: 0,
        hopAttemptFrequency: 0,
        siteMobilityFloor: params.minEffectiveMobility,
        trapStrength: 0,
        clusterStrength: 0,
        phaseWeight: 0,
      },
    };
  }

  const defectState = evaluateDefectChemistry(inputs.doping, params);
  const thermalEnergy = Math.max(EPSILON, KB_EV * inputs.temperature);
  const activationEnergy = params.baseActivationEnergy + defectState.energyBarrierModifier;
  const arrheniusFactor = safeExp(-activationEnergy / thermalEnergy);

  const conductivity =
    (params.conductivityPrefactor *
      defectState.carrierFactor *
      defectState.mobilityFactor *
      arrheniusFactor) /
    Math.max(inputs.temperature, EPSILON);

  const diffusion =
    params.diffusionPrefactor *
    defectState.mobilityFactor *
    arrheniusFactor;

  const transport = {
    conductivity: Math.max(params.minConductivity, conductivity),
    diffusion: Math.max(params.minDiffusivity, diffusion),
    activationEnergy,
    thermalEnergy,
    arrheniusFactor,
    logConductivity: conductivity > 0 ? Math.log10(Math.max(conductivity, 1e-30)) : -Infinity,
    inverseTemperature: 1000 / Math.max(inputs.temperature, EPSILON),
    carrierFactor: defectState.carrierFactor,
    mobilityFactor: defectState.mobilityFactor,
    effectiveCarriers: defectState.effectiveCarriers,
  };

  return {
    inputs,
    calibration: params,
    defect: defectState,
    transport,
    lattice: deriveTransportLatticeCoefficients(inputs, params, defectState, transport),
  };
}

export function getTransportDiagnostics(model) {
  if (!model) return null;

  return {
    conductivity: model.transport.conductivity,
    diffusion: model.transport.diffusion,
    activationEnergy: model.transport.activationEnergy,
    carrierFactor: model.transport.carrierFactor,
    mobilityFactor: model.transport.mobilityFactor,
    vacancyFraction: model.lattice.vacancyFraction,
    effectiveVacancyFraction: model.lattice.effectiveVacancyFraction,
    cubicFraction: model.defect.cubicFraction,
    associationPenalty: model.defect.associationPenalty,
    clusteringPenalty: model.defect.clusteringPenalty,
  };
}
