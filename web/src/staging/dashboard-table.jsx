import React, { useState } from 'react';
import { matches, useSearch } from '../ui.jsx';
import { Ring } from './dashboard-charts.jsx';

const Chevron = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
);

/* Table with expandable detail rows: the header row stays scannable and the
   measurement-heavy fields open on demand, exactly like the reference layout. */
export function DetailTable({ cols, rows, detail, ring, empty = 'Nothing here yet.', rowKey }) {
  const query = useSearch();
  const [open, setOpen] = useState(() => new Set());
  const shown = query ? (rows || []).filter((row) => matches(row, query)) : (rows || []);

  if (!shown.length) {
    return <div className="dash-empty">{query ? `Nothing matches “${query}”.` : empty}</div>;
  }

  const toggle = (key) => setOpen((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  return (
    <div className="dash-table-wrap">
      <table className="dash-table">
        <thead>
          <tr>{cols.map((col) => <th key={col.h} className={col.num ? 'num' : ''}>{col.h}</th>)}</tr>
        </thead>
        <tbody>
          {shown.map((row, index) => {
            const key = String(rowKey ? rowKey(row, index) : row.id ?? row.code ?? row.event ?? index);
            const entries = detail?.(row) ?? [];
            const isOpen = open.has(key);
            return (
              <React.Fragment key={key}>
                <tr className="dash-row">
                  {cols.map((col, columnIndex) => (
                    <td key={col.h} className={col.num ? 'num' : ''}>
                      {columnIndex === 0 && entries.length ? (
                        <button type="button" className="dash-row-toggle" aria-expanded={isOpen}
                          onClick={() => toggle(key)}>
                          <Chevron />
                          <span>{col.f(row)}</span>
                        </button>
                      ) : col.f(row)}
                    </td>
                  ))}
                </tr>
                {isOpen && entries.length > 0 && (
                  <tr className="dash-detail">
                    <td colSpan={cols.length}>
                      <div className="dash-detail-flex">
                        <dl className="dash-detail-grid">
                          {entries.map(([label, value]) => (
                            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                          ))}
                        </dl>
                        {ring && ring(row) && (
                          <div className="dash-detail-ring">
                            <Ring value={ring(row).pct} color={ring(row).color} size={62} thickness={6}
                              label={ring(row).caption} />
                            <small>{ring(row).caption}</small>
                          </div>
                        )}
                      </div>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
