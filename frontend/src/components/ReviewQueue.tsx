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
  header_uncertain: 'Column headers on this portal were inferred heuristically. Confirm the extracted status/dates before saving them.',
  merge_proposal: 'This entry matched 2+ signals with an existing application from another source (email vs portal). Merge them or keep both.',
  resurrection: 'A newer forward update arrived after a terminal status. Confirming will intentionally reopen this application and undo the prior terminal decision.',
  low_confidence_sample: 'Sampled low-confidence extraction for human audit so edge cases stay visible.',
  ingest_untrusted_terminal: 'A forwarded email proposed closing this application. Confirm manually before applying a terminal verdict.',
  portal_shape_changed: 'This portal page suddenly shows mostly different applications than last time, which usually means it was read wrongly. Nothing was changed. Apply the new rows only if the page really changed.',
};

function when(iso?: string) {
  try { return iso ? format(parseISO(iso), 'd MMM yyyy') : ''; } catch { return ''; }
}

/** Evidence the tracker would not decide on alone: grouped triage, bulk confirm, merge, and undo replay. */
export default function ReviewQueue({ onChange }: { onChange?: (count: number) => void }) {
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [apps, setApps] = useState<Application[]>([]);
  const [queueCap, setQueueCap] = useState(100);
  const [band, setBand] = useState<{ reviewMin: number; autoApplyMin: number }>({ reviewMin: 0.65, autoApplyMin: 0.9 });
  const [lastUndoId, setLastUndoId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<Record<string, { status?: string; applicationId?: string }>>({});

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([api.reviews.list(), api.applications.list({ limit: '100', sort: 'company_name', order: 'asc' })])
      .then(([r, a]) => {
        setItems(r.data);
        setApps(a.data);
        if (r.queueCap) setQueueCap(r.queueCap);
        if (r.confidenceBand) setBand(r.confidenceBand);
        if (!lastUndoId && r.recentResolved?.[0]?.id) setLastUndoId(r.recentResolved[0].id);
        onChange?.(r.count);
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [onChange, lastUndoId]);

  useEffect(load, [load]);

  const resolve = async (item: ReviewItem, action: Parameters<typeof api.reviews.resolve>[1]['action']) => {
    setBusy(item.id);
    setError(null);
    try {
      const c = choice[item.id] || {};
      await api.reviews.resolve(item.id, { action, status: c.status, applicationId: c.applicationId || item.suggested_application_id || undefined });
      setLastUndoId(item.id);
      load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  const bulkResolve = async (groupIds: string[], action: 'confirm' | 'ignore' | 'not_job') => {
    setBusy(`group:${groupIds[0]}`);
    setError(null);
    try {
      await api.reviews.bulkResolve(groupIds, action);
      setLastUndoId(groupIds[0]);
      load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  const handleUndo = async () => {
    if (!lastUndoId) return;
    setBusy(lastUndoId);
    setError(null);
    try {
      await api.reviews.undo(lastUndoId);
      setLastUndoId(null);
      load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  const set = (id: string, patch: { status?: string; applicationId?: string }) =>
    setChoice((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));

  // 10.1 Group items by company/sender
  const groups = new Map<string, ReviewItem[]>();
  for (const item of items) {
    const key = item.groupKey || item.company || 'Unknown';
    const arr = groups.get(key) || [];
    arr.push(item);
    groups.set(key, arr);
  }

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">Review</h1>
          <p className="page-subtitle">
            Updates held inside the {Math.round(band.reviewMin * 100)}–{Math.round(band.autoApplyMin * 100)}% review band ({items.length} / {queueCap} queued). Your decisions also teach the AI agent.
          </p>
        </div>
        {lastUndoId && (
          <button className="btn btn-secondary btn-sm" onClick={handleUndo} disabled={busy === lastUndoId}>
            Undo Last Decision
          </button>
        )}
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
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          {Array.from(groups.entries()).map(([groupName, groupItems]) => {
            const confirmableIds = groupItems.filter((i) => i.proposedStatus || i.kind === 'merge_proposal').map((i) => i.id);
            const allIds = groupItems.map((i) => i.id);
            return (
              <div key={groupName} className="card" style={{ padding: 'var(--space-4)', display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 'var(--space-2)', paddingBottom: 'var(--space-2)', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
                    {groupName} <span className="text-caption font-mono" style={{ color: 'var(--text-muted)' }}>({groupItems.length})</span>
                  </div>
                  {groupItems.length > 1 && (
                    <div style={{ display: 'flex', gap: 'var(--space-2)' }}>
                      {confirmableIds.length > 0 && (
                        <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => bulkResolve(confirmableIds, 'confirm')}>
                          Confirm All ({confirmableIds.length})
                        </button>
                      )}
                      <button className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => bulkResolve(allIds, 'ignore')}>
                        Ignore Group
                      </button>
                    </div>
                  )}
                </div>

                {groupItems.map((item) => {
                  const c = choice[item.id] || {};
                  const linkTo = c.applicationId || item.suggested_application_id || '';
                  const linkedApp = apps.find((a) => a.id === linkTo);
                  return (
                    <div key={item.id} style={{ padding: 'var(--space-3)', background: 'var(--surface-secondary)', borderRadius: 'var(--radius-md)' }}>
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
                          {item.kind === 'merge_proposal' ? (
                            <strong>Merge with {item.suggested_company} · {item.suggested_title}</strong>
                          ) : (
                            <>
                              Proposed: <strong>{item.proposedStatus ? statusLabel(item.proposedStatus) : 'no change (unclear)'}</strong>
                              {item.kind === 'resurrection' && linkedApp && (
                                <> · Undoes terminal: <strong style={{ color: 'var(--error)' }}>{statusLabel(linkedApp.status)}</strong></>
                              )}
                            </>
                          )}
                        </div>
                      </div>

                      <p className="text-body" style={{ margin: 'var(--space-2) 0', color: 'var(--text-secondary)' }}>{KIND_TEXT[item.kind] || KIND_TEXT.uncertain}</p>
                      {item.subject && <div className="text-body">“{item.subject}”</div>}
                      {item.rawStatus && item.rawStatus !== item.subject && <div className="text-caption">Wording: “{item.rawStatus}”</div>}
                      {item.evidence && item.evidence !== item.subject && <div className="text-caption" style={{ fontStyle: 'italic' }}>Evidence: “{item.evidence}”</div>}
                      {item.reason && <div className="text-caption" style={{ color: 'var(--text-muted)' }}>Why: {item.reason}</div>}

                      {item.kind === 'portal_shape_changed' ? (
                        <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap', marginTop: 'var(--space-3)' }}>
                          <button className="btn btn-primary btn-sm" disabled={busy === item.id} onClick={() => resolve(item, 'confirm')}>
                            Apply new rows
                          </button>
                          <button className="btn btn-ghost btn-sm" disabled={busy === item.id} onClick={() => resolve(item, 'ignore')}>Ignore</button>
                        </div>
                      ) : (<>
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
                        {item.kind === 'merge_proposal' && linkTo && (
                          <button className="btn btn-primary btn-sm" disabled={busy === item.id} onClick={() => resolve(item, 'merge')}>
                            Merge Applications
                          </button>
                        )}
                        {item.proposedStatus && item.kind !== 'merge_proposal' && (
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
                      </>)}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
