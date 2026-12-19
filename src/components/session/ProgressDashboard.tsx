import React, { useEffect, useMemo, useState } from 'react';
import type { EvaluationSource, ProgressStats, TrainingMode } from '../../types';
import { api } from '../../services/api';
import { AlertCircle, TrendingUp, BarChart3, ArrowUpRight, ArrowDownRight, Target } from 'lucide-react';

const EMPTY_STATS: ProgressStats = {
  summary: {
    total: 0,
    average: 0,
    best: 0,
    recent: 0,
    bySource: { AI: { count: 0, average: 0, best: 0 }, MOCK: { count: 0, average: 0, best: 0 } },
    unlabeled: 0
  },
  trend: [],
  averages: {},
  averagesBySource: { AI: {}, MOCK: {} },
  comparisons: []
};

const MODE_LABELS: Record<TrainingMode, string> = {
  LIVE_COACH: 'Live Coach',
  CONVERSATION: 'Conversation',
  INTERVIEW: 'Interview'
};

const SOURCE_LABELS: Record<EvaluationSource, string> = {
  AI: 'AI feedback',
  MOCK: 'Local mock'
};

const SOURCES: EvaluationSource[] = ['AI', 'MOCK'];

const METRICS: [string, string][] = [
  ['Clarity', 'clarity'],
  ['Confidence', 'confidence'],
  ['Engagement', 'engagement'],
  ['Structure', 'structure'],
  ['Conciseness', 'conciseness'],
  ['Storytelling', 'storytelling']
];

const formatDate = (value: string) => new Date(value).toLocaleDateString(undefined, {
  month: 'short',
  day: 'numeric'
});

const formatDelta = (value: number | null) =>
  value === null ? 'no baseline' : `${value >= 0 ? '+' : ''}${value}%`;

export const ProgressDashboard: React.FC = () => {
  const [stats, setStats] = useState<ProgressStats>(EMPTY_STATS);
  const [metricSource, setMetricSource] = useState<EvaluationSource>('AI');
  const [loadError, setLoadError] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    void api.getProgressStats({ signal: controller.signal })
      .then((next) => {
        if (active) setStats(next);
      })
      .catch((error) => {
        if ((error as Error)?.name === 'AbortError') return;
        console.warn('Could not load progress stats:', error);
        if (active) setLoadError((error as Error).message || 'Could not load progress. Try again.');
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [refreshKey]);

  const chartPoints = useMemo(() => stats.trend.map((point, index) => ({
    x: stats.trend.length === 1 ? 260 : (index / (stats.trend.length - 1)) * 520,
    y: 140 - (Math.min(10, Math.max(0, point.score)) / 10) * 130 - 5,
    point
  })), [stats.trend]);

  // Only join neighbouring points from the same feedback source. Drawing one
  // polyline through every point used to imply an AI-to-mock score change.
  const chartSegments = useMemo(() => chartPoints.reduce<Array<{
    source: string;
    points: { x: number; y: number }[];
  }>>((segments, chartPoint) => {
    const source = chartPoint.point.source ?? 'UNKNOWN';
    const current = segments[segments.length - 1];
    if (!current || current.source !== source) {
      segments.push({ source, points: [{ x: chartPoint.x, y: chartPoint.y }] });
    } else {
      current.points.push({ x: chartPoint.x, y: chartPoint.y });
    }
    return segments;
  }, []), [chartPoints]);

  const hasMetricSource = Object.values(stats.averagesBySource[metricSource]).some((value) => value > 0);

  return (
    <div className="practice-layout">
      <header className="practice-header">
        <div>
          <p className="eyebrow">Progress</p>
          <h1>Track your improvement</h1>
          <p>Scores, strengths, and what changed between attempts.</p>
        </div>
        <TrendingUp className="practice-header-icon" />
      </header>

      {loadError ? (
        <div className="interview-error" role="alert">
          <AlertCircle className="w-4 h-4" />
          <span>Could not load progress: {loadError}</span>
          <button
            onClick={() => {
              setLoadError('');
              setRefreshKey((value) => value + 1);
            }}
            className="link-button"
          >
            Retry
          </button>
        </div>
      ) : stats.summary.total === 0 ? (
        <div className="media-empty">Finish a practice session to start tracking progress.</div>
      ) : (
        <div className="progress-layout">
          <section className="progress-summary">
            <div><span>Sessions</span><strong>{stats.summary.total}</strong></div>
            <div><span>Average score</span><strong>{stats.summary.average.toFixed(1)}</strong></div>
            <div><span>Best score</span><strong>{stats.summary.best.toFixed(1)}</strong></div>
            <div><span>Last 7 days</span><strong>{stats.summary.recent}</strong></div>
          </section>
          <p className="progress-note">
            AI feedback: {stats.summary.bySource.AI.count} · Local mock: {stats.summary.bySource.MOCK.count}
            {stats.summary.unlabeled > 0 ? ` · Unlabeled: ${stats.summary.unlabeled}` : ''}
          </p>

          <section className="progress-card">
            <div className="result-section-title">
              <TrendingUp className="w-4 h-4" />
              <span>Score trend (last {chartPoints.length} sessions)</span>
            </div>
            <svg className="progress-chart" viewBox="0 0 520 140" preserveAspectRatio="none">
              {[2, 4, 6, 8].map((level) => (
                <line key={level} x1="0" x2="520" y1={140 - level * 13 - 5} y2={140 - level * 13 - 5} />
              ))}
              {chartSegments.map((segment) => segment.points.length > 1 && (
                <polyline
                  key={`${segment.source}-${segment.points[0].x}`}
                  className={segment.source === 'MOCK' ? 'mock-line' : undefined}
                  points={segment.points.map((point) => `${point.x},${point.y}`).join(' ')}
                />
              ))}
              {chartPoints.map(({ x, y, point }) => (
                <circle
                  key={point.id}
                  className={point.source === 'MOCK' ? 'mock-point' : undefined}
                  cx={x}
                  cy={y}
                  r="4"
                >
                  <title>{`${formatDate(point.timestamp)} — ${point.score.toFixed(1)} (${point.source ? SOURCE_LABELS[point.source] : 'Unlabeled'})`}</title>
                </circle>
              ))}
            </svg>
            <div className="chart-labels">
              <span>{chartPoints[0] ? formatDate(chartPoints[0].point.timestamp) : ''}</span>
              <span>{chartPoints.length ? formatDate(chartPoints[chartPoints.length - 1].point.timestamp) : ''}</span>
            </div>
          </section>

          <section className="progress-card">
            <div className="result-section-title">
              <BarChart3 className="w-4 h-4" />
              <span>Average metric scores</span>
              <div className="source-toggle" aria-label="Feedback source for metric averages">
                {SOURCES.map((source) => (
                  <button
                    key={source}
                    type="button"
                    className={metricSource === source ? 'active' : undefined}
                    onClick={() => setMetricSource(source)}
                  >
                    {SOURCE_LABELS[source]}
                  </button>
                ))}
              </div>
            </div>
            {!hasMetricSource && (
              <p className="history-empty">No {SOURCE_LABELS[metricSource].toLowerCase()} sessions yet.</p>
            )}
            <div className="metric-bars">
              {METRICS.map(([label, key]) => {
                const value = stats.averagesBySource[metricSource][key] ?? 0;
                return (
                  <div key={label}>
                    <span>{label}</span>
                    <div className="metric-track"><div style={{ width: `${value * 10}%` }} /></div>
                    <strong>{value.toFixed(1)}</strong>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="progress-card">
            <div className="result-section-title">
              <Target className="w-4 h-4" />
              <span>Attempt-to-attempt changes</span>
            </div>
            {stats.comparisons.length === 0 && (
              <p className="history-empty">Practice the same mode twice with the same feedback source to see changes.</p>
            )}
            <div className="comparison-grid">
              {stats.comparisons.map((item) => (
                <article key={item.id}>
                  <div>
                    <strong>{MODE_LABELS[item.mode]}</strong>
                    <span>{item.source ? SOURCE_LABELS[item.source] : 'Unlabeled'} · {formatDate(item.timestamp)}</span>
                  </div>
                  <div className="comparison-score">
                    <strong>{item.previousScore.toFixed(1)}</strong>
                    <span>→</span>
                    <strong>{item.score.toFixed(1)}</strong>
                    <em className={
                      item.changePct === null ? 'neutral' : item.changePct >= 0 ? 'positive' : 'negative'
                    }>
                      {item.changePct === null ? (
                        'New baseline'
                      ) : (
                        <>
                          {item.changePct >= 0
                            ? <ArrowUpRight className="w-3 h-3" />
                            : <ArrowDownRight className="w-3 h-3" />}
                          {item.changePct >= 0 ? '+' : ''}{item.changePct}%
                        </>
                      )}
                    </em>
                  </div>
                  {item.deltas && (
                    <small>
                      Clarity {formatDelta(item.deltas.clarityChangePct)} ·
                      Fillers {formatDelta(item.deltas.fillerReductionPct)}
                    </small>
                  )}
                </article>
              ))}
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
