/* Legacy transport dashboard.
 * The production transport path is App -> TransportWorkspace -> TransportMicroscopeAuto.
 * Keep this file out of the live route and do not reintroduce direct engine wiring here.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useStore } from '../../store/useStore';

import TransportControlPanel from './TransportControlPanel';
import TransportMetricsPanel from './TransportMetricsPanel';
import TransportMicroscope from './TransportMicroscope';

import ConductivityChart from '../../charts/ConductivityChart';
import DopingChart from '../../charts/DopingChart';

import TransportSimulator from '../../engine/transport/transportSimulator';

/**
 * 🔥 SINGLE-FILE FULL INTEGRATION
 * - No hooks needed
 * - No controller needed
 * - Direct engine wiring
 * - Guaranteed to run
 */

export default function TransportDashboard() {
  const temperature = useStore((s) => s.temperature);
  const doping = useStore((s) => s.doping);

  const simRef = useRef(null);
  const runningRef = useRef(false);

  const [frame, setFrame] = useState(null);
  const [diagnostics, setDiagnostics] = useState(null);

  // 🚀 INIT SIMULATION (ONCE)
  useEffect(() => {
    const sim = new TransportSimulator();

    simRef.current = sim;
    runningRef.current = true;

    const loop = () => {
      if (!runningRef.current) return;

      try {
        sim.setParams({
          temperature,
          doping,
        });

        const f = sim.step();

        setFrame(f);

        if (sim.getDiagnostics) {
          setDiagnostics(sim.getDiagnostics());
        }

      } catch (e) {
        console.error('Simulation error:', e);
      }

      requestAnimationFrame(loop);
    };

    loop();

    return () => {
      runningRef.current = false;
      sim.dispose?.();
    };
  }, []);

  // 🔁 UPDATE PARAMS (LIVE)
  useEffect(() => {
    simRef.current?.setParams({
      temperature,
      doping,
    });
  }, [temperature, doping]);

  return (
    <div className="grid grid-cols-12 gap-4 p-4 bg-black text-white min-h-screen">

      {/* LEFT PANEL */}
      <div className="col-span-3 space-y-4">
        <TransportControlPanel />

        <TransportMetricsPanel
          diagnostics={diagnostics}
          temperature={temperature}
          doping={doping}
        />
      </div>

      {/* CENTER */}
      <div className="col-span-6 space-y-4">

        {/* 🔬 LIVE SIMULATION */}
        <div className="border border-gray-700 p-2">
          <TransportMicroscope frame={frame} />
        </div>

        <DopingChart />
        <ConductivityChart />
      </div>

      {/* RIGHT (future) */}
      <div className="col-span-3">
        {/* timeline / comparison later */}
      </div>

    </div>
  );
}
