import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Card, CardContent, CardDescription, CardHeader, CardTitle
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  TrendingUp, TrendingDown, Copy, Download, Star
} from 'lucide-react';

/* ------------------ UTILITIES ------------------ */

const isObjectLike = (v) => v !== null && typeof v === 'object';

const safeNumber = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const formatNumber = (v) => {
  const n = safeNumber(v);
  if (n === null) return '—';
  return n.toFixed(3).replace(/\.0+$/, '');
};

const formatSigned = (v) => {
  const n = safeNumber(v);
  if (n === null) return '—';
  return `${n > 0 ? '+' : ''}${formatNumber(n)}`;
};

const formatPercent = (v) => {
  const n = safeNumber(v);
  if (n === null) return '—';
  return `${formatSigned(n)}%`;
};

/* ------------------ SAFE DOWNLOAD ------------------ */

function downloadJson(filename, payload) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();

  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ------------------ DEBOUNCE ------------------ */

function useDebouncedValue(value, delay = 120) {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(id);
  }, [value, delay]);

  return debounced;
}

/* ------------------ NORMALIZATION ------------------ */

function normalizeMetric(raw, index = 0) {
  const src = isObjectLike(raw) ? raw : { value: raw };

  return {
    key: String(src.key ?? src.id ?? index),
    label: String(src.label ?? src.name ?? `Metric ${index}`),
    value: safeNumber(src.value ?? src.current),
    previous: safeNumber(src.previous),
    category: String(src.category ?? 'General'),
    severity: src.severity ?? 'normal',
    pinned: !!src.pinned,
    history: Array.isArray(src.history)
      ? src.history.map(safeNumber).filter((v) => v !== null)
      : [],
    visible: src.visible !== false,
    priority: src.priority ?? 0
  };
}

/* ------------------ DERIVED ------------------ */

function getTrend(m) {
  if (m.previous == null || m.value == null) return 'flat';
  if (m.value > m.previous) return 'up';
  if (m.value < m.previous) return 'down';
  return 'flat';
}

function getDelta(m) {
  if (m.value == null || m.previous == null) return null;
  return m.value - m.previous;
}

function getDeltaPct(m) {
  const d = getDelta(m);
  if (d == null || m.previous === 0 || m.previous == null) return null;
  return (d / Math.abs(m.previous)) * 100;
}

/* ------------------ COMPONENT ------------------ */

export default function TransportMetricsPanel({
  metrics = [],
  title = 'Transport Metrics',
  description = ''
}) {
  const [query, setQuery] = useState('');
  const [onlyPinned, setOnlyPinned] = useState(false);
  const [selected, setSelected] = useState(null);

  const debouncedQuery = useDebouncedValue(query);

  /* ----------- NORMALIZED (CACHED) ----------- */

  const cacheRef = useRef(new WeakMap());

  const normalized = useMemo(() => {
    return metrics.map((m, i) => {
      if (isObjectLike(m) && cacheRef.current.has(m)) {
        return cacheRef.current.get(m);
      }
      const n = normalizeMetric(m, i);
      if (isObjectLike(m)) cacheRef.current.set(m, n);
      return n;
    }).filter(m => m.visible);
  }, [metrics]);

  /* ----------- FILTER ----------- */

  const filtered = useMemo(() => {
    const q = debouncedQuery.toLowerCase();

    return normalized
      .filter(m => onlyPinned ? m.pinned : true)
      .filter(m => {
        if (!q) return true;
        return `${m.label} ${m.category}`.toLowerCase().includes(q);
      })
      .sort((a, b) => b.priority - a.priority);
  }, [normalized, debouncedQuery, onlyPinned]);

  const selectedMetric = useMemo(() => {
    if (!filtered.length) return null;
    return filtered.find(m => m.key === selected) ?? filtered[0];
  }, [filtered, selected]);

  /* ----------- ACTIONS ----------- */

  const handleExport = useCallback(() => {
    downloadJson(`metrics-${Date.now()}.json`, filtered);
  }, [filtered]);

  const handleCopy = useCallback(async () => {
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(JSON.stringify(filtered, null, 2));
      } else {
        throw new Error('Clipboard not supported');
      }
    } catch (e) {
      console.warn('Clipboard copy failed', e);
    }
  }, [filtered]);

  /* ------------------ UI ------------------ */

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>

        {/* SEARCH */}
        <div className="flex gap-2 mt-2">
          <Input
            placeholder="Search metrics..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button onClick={handleCopy}><Copy size={16} /></Button>
          <Button onClick={handleExport}><Download size={16} /></Button>
        </div>

        {/* FILTER */}
        <div className="flex gap-2 mt-2">
          <Button
            variant={!onlyPinned ? 'default' : 'outline'}
            aria-pressed={!onlyPinned}
            onClick={() => setOnlyPinned(false)}
          >
            All
          </Button>
          <Button
            variant={onlyPinned ? 'default' : 'outline'}
            aria-pressed={onlyPinned}
            onClick={() => setOnlyPinned(true)}
          >
            Pinned
          </Button>
        </div>
      </CardHeader>

      <CardContent>
        <ScrollArea className="h-[400px] pr-2">
          {filtered.map((m) => {
            const trend = getTrend(m);

            return (
              <button
                key={m.key}
                type="button"
                onClick={() => setSelected(m.key)}
                className="w-full text-left p-3 border rounded-xl mb-2 transition hover:bg-muted focus:outline-none focus:ring-2 focus:ring-primary"
                aria-pressed={selectedMetric?.key === m.key}
              >
                <div className="flex justify-between">
                  <div>{m.label}</div>
                  {m.pinned && <Star size={14} />}
                </div>

                <div className="text-lg font-semibold">
                  {formatNumber(m.value)}
                </div>

                <div className="text-xs flex items-center gap-1">
                  {trend === 'up' && <TrendingUp size={12} />}
                  {trend === 'down' && <TrendingDown size={12} />}
                  Δ {formatSigned(getDelta(m))} ({formatPercent(getDeltaPct(m))})
                </div>
              </button>
            );
          })}
        </ScrollArea>

        {/* DETAIL PANEL */}
        {selectedMetric && (
          <div className="mt-4 p-4 border rounded-xl" aria-live="polite">
            <div className="font-semibold">{selectedMetric.label}</div>
            <div>Value: {formatNumber(selectedMetric.value)}</div>
            <div>Previous: {formatNumber(selectedMetric.previous)}</div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
