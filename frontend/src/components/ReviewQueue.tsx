import { useCallback, useEffect, useState } from 'react';
import { format, parseISO } from 'date-fns';
import { api, type Application, type ReviewItem } from '../api/client';
import { EDITABLE_STATUSES, statusLabel, SOURCE_LABELS } from '../status';

const KIND_TEXT: Record<ReviewItem['kind'], string> = {
  uncertain: 'The AI agent was not sure enough to change anything.',
  ambiguous_status: 'The wording needs a decision (e.g. is "offer" a real job offer or a promotion?).',
  unmatched: 'No matching application was found.',
  weak_match: 'Linked by company name only. You have several open applications at this company.',
  no_company: 'The company could not be identified.',
};

function when(iso?: string) {
  try { return iso ? format(parseISO(iso), 'd MMM yyyy') : ''; } catch { return ''; }
}

/** Evidence the tracker would not decide on alone: confirm, correct, link, create or ignore. */
export default function ReviewQueue({ onChange }: { onChange?: (count: number) => void }) {
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [apps, setApps] = useState<Application[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<Record<string, { status?: string; applicationId?: string }>>({});

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([api.reviews.list(), api.applications.list({ limit: '100', sort: 'company_name', order: 'asc' })])
      .then(([r, a]) => { setItems(r.data); setApps(a.data); onChange?.(r.count); })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [onChange]);

  useEffect(load, [load]);

  const resolve = async (item: ReviewItem, action: Parameters<typeof api.reviews.resolve>[1]['action']) => {
    setBusy(item.id);
    setError(null);
    try {
      const c = choice[item.id] || {};
      await api.reviews.resolve(item.id, { action, status: c.status, applicationId: c.applicationId || item.suggested_application_id || undefined });
      load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  const set = (id: string, patch: { status?: string; applicationId?: string }) =>
    setChoice((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">Review</h1>
          <p className="page-subtitle">Updates the tracker would not decide on alone. Your answers also teach the AI agent.</p>
        </div>
      </div>

      {error && <div className="card" role="alert" style={{ padding: 'var(--space-3)', marginBottom: 'var(--space-4)', color: 'var(--error)' }}>{error}</div>}

      {loading ? (
        <div className="card" style={{ padding: 'var(--space-8)', textAlign: 'center' }}>Loading…</div>
      ) : items.length === 0 ? (
        <div className="card empty-state" style={{ padding: 'var(--space-8)' }}>
          <div className="empty-title">Nothing to review</div>
          <div className="empty-desc">Uncertain emails and portal updates will appear here.</div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
          {items.map((item) => {
            const c = choice[item.id] || {};
            const linkTo = c.applicationId || item.suggested_application_id || '';
            return (
              <div key={item.id} className="card" style={{ padding: 'var(--space-4)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--space-3)', flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                      {item.company || 'Unknown company'}{item.jobTitle ? ` · ${item.jobTitle}` : ''}
                    </div>
                    <div className="text-caption" style={{ color: 'var(--text-muted)' }}>
                      {SOURCE_LABELS[item.source] || item.source} · {when(item.occurredAt || item.created_at)}
                      {typeof item.confidence === 'number' ? ` · ${Math.round(item.confidence * 100)}% sure` : ''}
                    </div>
                  </div>
                  <div className="text-caption" style={{ color: 'var(--text-secondary)' }}>
                    Proposed: <strong>{item.proposedStatus ? statusLabel(item.proposedStatus) : 'no change (unclear)'}</strong>
                  </div>
                </div>

                <p className="text-body" style={{ margin: 'var(--space-2) 0', color: 'var(--text-secondary)' }}>{KIND_TEXT[item.kind]}</p>
                {item.subject && <div className="text-body">“{item.subject}”</div>}
                {item.rawStatus && item.rawStatus !== item.subject && <div className="text-caption">Wording: “{item.rawStatus}”</div>}
                {item.evidence && item.evidence !== item.subject && <div className="text-caption" style={{ fontStyle: 'italic' }}>Evidence: “{item.evidence}”</div>}
                {item.reason && <div className="text-caption" style={{ color: 'var(--text-muted)' }}>Why: {item.reason}</div>}

                <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap', alignItems: 'center', marginTop: 'var(--space-3)' }}>
                  <label className="text-caption" htmlFor={`app-${item.id}`}>Application</label>
                  <select id={`app-${item.id}`} className="select" style={{ maxWidth: 260 }} value={linkTo}
                    onChange={(e) => set(item.id, { applicationId: e.target.value })}>
                    <option value="">— none —</option>
                    {apps.map((a) => <option key={a.id} value={a.id}>{a.company_name} · {a.job_title} ({statusLabel(a.status)})</option>)}
                  </select>
                  <label className="text-caption" htmlFor={`st-${item.id}`}>Status</label>
                  <select id={`st-${item.id}`} className="select" style={{ maxWidth: 170 }} value={c.status || ''}
                    onChange={(e) => set(item.id, { status: e.target.value })}>
                    <option value="">—</option>
                    {EDITABLE_STATUSES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                  </select>
                </div>

                <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap', marginTop: 'var(--space-3)' }}>
                  {item.proposedStatus && (
                    <button className="btn btn-primary btn-sm" disabled={busy === item.id} onClick={() => resolve(item, 'confirm')}>
                      Confirm {statusLabel(item.proposedStatus)}
                    </button>
                  )}
                  <button className="btn btn-secondary btn-sm" disabled={busy === item.id || !c.status || !linkTo} onClick={() => resolve(item, 'correct')}>
                    Set status
                  </button>
                  <button className="btn btn-secondary btn-sm" disabled={busy === item.id || !linkTo} onClick={() => resolve(item, 'link')}>
                    Link to application
                  </button>
                  <button className="btn btn-secondary btn-sm" disabled={busy === item.id || !item.company} onClick={() => resolve(item, 'create')}>
                    Create new application
                  </button>
                  <button className="btn btn-ghost btn-sm" disabled={busy === item.id} onClick={() => resolve(item, 'ignore')}>Ignore</button>
                  <button className="btn btn-ghost btn-sm" disabled={busy === item.id} onClick={() => resolve(item, 'not_job')}>Not job-related</button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
