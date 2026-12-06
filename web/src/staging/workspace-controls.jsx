import React, { useState } from 'react';
import { Card, Empty } from '../ui.jsx';
import { LabeledField, Message } from './controls.jsx';
import { apiPath, useData } from './workspace-data.js';

export function DataState({ state, label }) {
  if (state.loading) return <p className="muted" role="status">{state.result ? 'Refreshing' : 'Loading'} {label}…</p>;
  if (state.error) return <>
    <Message>{state.error}</Message>
    <button type="button" className="btn ghost" onClick={state.reload}>Retry {label}</button>
  </>;
  return null;
}

export function AutoRefreshState({ state }) {
  if (!state.autoRefreshMs || state.autoRefreshStopped) return null;
  if (state.autoRefreshFailed) return <p className="muted" role="status">
    {state.result ? 'Couldn’t refresh automatically. Showing results from the last successful check.' : 'Couldn’t refresh automatically.'}
    {' '}We’ll retry while you’re using this tab.
  </p>;
  return <p className="muted">Checks for updates every {state.autoRefreshMs / 1000} seconds while you’re using this tab.</p>;
}

export function WriteState({ write }) {
  return <><Message>{write.error}</Message><Message tone="ok">{write.notice}</Message></>;
}

export function Form({ onSubmit, label, disabled, children }) {
  return <form method="post" onSubmit={(e) => {
    e.preventDefault();
    onSubmit(new FormData(e.currentTarget), e.currentTarget);
  }}>
    <fieldset className="grid staging-fields" aria-label={label} disabled={disabled}>{children}</fieldset>
  </form>;
}

export function usePagedData(path, onSessionExpired, query, { autoRefreshMs = 0, firstPageOnly = false } = {}) {
  const [pages, setPages] = useState([]);
  const state = useData(apiPath(path, { ...query, after: pages.at(-1) }), onSessionExpired,
    firstPageOnly && pages.length ? 0 : autoRefreshMs);
  return {
    ...state, canGoBack: pages.length > 0, canGoNext: Boolean(state.result?.page?.nextCursor ?? state.result?.nextAfter),
    previous: () => setPages((current) => current.slice(0, -1)),
    next: () => {
      const cursor = state.result?.page?.nextCursor ?? state.result?.nextAfter;
      if (cursor) setPages((current) => [...current, cursor]);
    },
  };
}

export function PageControls({ state }) {
  if (!state.canGoBack && !state.canGoNext) return null;
  return <div className="row wrap mt">
    <button type="button" className="btn ghost" disabled={!state.canGoBack} onClick={state.previous}>Previous page</button>
    <button type="button" className="btn ghost" disabled={state.loading || !state.canGoNext} onClick={state.next}>Next page</button>
  </div>;
}

export function DirectorySelect({ path, label, name, display, onSessionExpired, unavailable, ...props }) {
  const group = usePagedData(path, onSessionExpired);
  const list = group.result?.data ?? [];
  const fallback = props.value && !list.some((item) => item.id === props.value);
  return <div>
    <LabeledField label={label}>
      <select name={name} {...props} disabled={props.disabled || !list.length}>
        <option value="">{unavailable ?? `Choose ${label.toLowerCase()}`}</option>
        {fallback && <option value={props.value}>Current selection</option>}
        {list.map((item) => <option key={item.id} value={item.id}>{display(item)}</option>)}
      </select>
    </LabeledField>
    <DataState state={group} label={label.toLowerCase()} />
    {!group.loading && !group.error && !list.length && <p className="muted mt-s">No options on this page.</p>}
    <PageControls state={group} />
  </div>;
}

export function DirectoryCard({ title, state, children, empty }) {
  const list = state.result?.data;
  return <Card title={title} actions={
    <button type="button" className="btn ghost" onClick={state.reload} disabled={state.loading}>Refresh</button>
  }>
    <AutoRefreshState state={state} />
    <DataState state={state} label={title.toLowerCase()} />
    {list && (list.length ? children(list) : <Empty>{empty}</Empty>)}
    <PageControls state={state} />
  </Card>;
}
