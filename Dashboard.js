import React, { useState, useEffect } from 'react';
import Controls from './Controls';
import DopingChart from '../charts/DopingChart';
import ConductivityChart from '../charts/ConductivityChart';

/* ================= STYLES ================= */

const styles = {
  container: {
    minHeight: '100vh',
    background: '#f4f6f8',
    padding: '32px 40px',
    fontFamily: 'system-ui, -apple-system, sans-serif',
  },

  header: {
    marginBottom: '24px',
    paddingBottom: '16px',
    borderBottom: '2px solid #e1e4e8',
  },

  title: {
    margin: 0,
    fontSize: '24px',
    fontWeight: 600,
    color: '#1a1a1a',
  },

  subtitle: {
    margin: '8px 0 0 0',
    fontSize: '15px',
    color: '#5c6c75',
  },

  grid: {
    display: 'grid',
    gridTemplateColumns: '360px 1fr',
    gap: '24px',
    alignItems: 'start',
  },

  mobileGrid: {
    display: 'flex',
    flexDirection: 'column',
    gap: '24px',
  },

  leftPanel: (isMobile) => ({
    display: 'flex',
    flexDirection: 'column',
    gap: '20px',
    position: isMobile ? 'relative' : 'sticky',
    top: '24px',
  }),

  rightPanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: '24px',
  },

  sectionTitle: {
    fontSize: '13px',
    fontWeight: 600,
    color: '#444',
    marginBottom: '6px',
    textTransform: 'uppercase',
    letterSpacing: '0.6px',
  },
};

/* ================= RESPONSIVE HOOK ================= */

function useResponsive(breakpoint = 900) {
  const getWidth = () =>
    typeof window !== 'undefined' ? window.innerWidth : 1200;

  const [isMobile, setIsMobile] = useState(getWidth() < breakpoint);

  useEffect(() => {
    let timeout;

    const handleResize = () => {
      clearTimeout(timeout);

      timeout = setTimeout(() => {
        setIsMobile(getWidth() < breakpoint);
      }, 120); // debounce
    };

    window.addEventListener('resize', handleResize);

    return () => {
      clearTimeout(timeout);
      window.removeEventListener('resize', handleResize);
    };
  }, [breakpoint]);

  return isMobile;
}

/* ================= COMPONENT ================= */

export default function Dashboard() {
  const isMobile = useResponsive(900);

  return (
    <div style={styles.container}>
      {/* ================= HEADER ================= */}

      <header style={styles.header}>
        <h1 style={styles.title}>
          LLZO Solid Electrolyte Simulation
        </h1>

        <p style={styles.subtitle}>
          F-doping driven ionic transport, phase stability, and defect clustering
        </p>
      </header>

      {/* ================= MAIN LAYOUT ================= */}

      <div style={isMobile ? styles.mobileGrid : styles.grid}>

        {/* ================= LEFT PANEL ================= */}
        <div style={styles.leftPanel(isMobile)}>
          <div>
            <div style={styles.sectionTitle}>
              Controls & Diagnostics
            </div>
            <Controls />
          </div>
        </div>

        {/* ================= RIGHT PANEL ================= */}
        <div style={styles.rightPanel}>

          {/* --- DOPING (PRIMARY RESULT) --- */}
          <div>
            <div style={styles.sectionTitle}>
              Doping Dependence (Peak Behavior)
            </div>
            <DopingChart />
          </div>

          {/* --- ARRHENIUS --- */}
          <div>
            <div style={styles.sectionTitle}>
              Temperature Dependence (Arrhenius)
            </div>
            <ConductivityChart />
          </div>

        </div>
      </div>
    </div>
  );
}
