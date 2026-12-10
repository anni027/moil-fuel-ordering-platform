import React, { useState } from 'react';
import { Chip, dt } from '../ui.jsx';
import { request } from './api.js';

const codeChips = {
  redeemed: ['ok', 'Redeemed'],
  expired: ['warn', 'Expired'],
  cancelled: ['bad', 'Cancelled'],
};

// The ticket's own status already settles some rows, so the table stays
// useful without asking the API for every code.
const knownCodeState = (status) => {
  if (status === 'cancelled') return ['bad', 'Cancelled'];
  if (status === 'expired') return ['warn', 'Expired'];
  if (status === 'otp_verified' || status === 'collected') return ['ok', 'Redeemed'];
  return null;
};

function CodeChip({ status }) {
  const chip = codeChips[status];
  return chip ? <Chip tone={chip[0]}>{chip[1]}</Chip> : <span className="muted">—</span>;
}

// One lazy code lookup per row: nothing is requested until the button is used.
export default function TicketCode({ ticket, onSessionExpired }) {
  const [state, setState] = useState({ phase: 'idle' });

  const load = async () => {
    setState({ phase: 'loading' });
    try {
      const { data } = await request(`/tickets/${encodeURIComponent(ticket.id)}/code`);
      setState({ phase: 'done', data });
    } catch (error) {
      if (error.status === 401 || error.code === 'AUTH_REQUIRED') {
        onSessionExpired();
        setState({ phase: 'idle' });
      } else if (error.status === 403 || error.status === 404) {
        setState({ phase: 'error', message: error.status === 403 ? 'You can’t view this code.' : 'Code not found.' });
      } else {
        setState({ phase: 'error', retry: true, message: error.message || 'The code could not be loaded.' });
      }
    }
  };

  const known = knownCodeState(ticket.status);
  if (state.phase === 'idle') {
    if (known) return <Chip tone={known[0]}>{known[1]}</Chip>;
    if (!['booked', 'checked_in'].includes(ticket.status)) return <span className="muted">-</span>;
    if (!ticket.canReveal) return <span className="muted" title="Only the person who booked can view this code">-</span>;
    return <button type="button" className="btn ghost sm" onClick={load}>Show code</button>;
  }
  if (state.phase === 'loading') return <span className="muted" role="status">Loading code…</span>;
  if (state.phase === 'error') {
    return <div className="row wrap gap-s">
      <span className="muted">{state.message}</span>
      {state.retry && <button type="button" className="btn ghost sm" onClick={load}>Retry</button>}
    </div>;
  }

  const { data } = state;
  // A refresh may have moved the ticket on since the code was fetched.
  if (known && known[1] !== 'Expired') return <Chip tone={known[0]}>{known[1]}</Chip>;
  if (data.status !== 'active' || !data.otp) return <CodeChip status={data.status} />;
  return <div>
    <b className="mono staging-code">{data.otp}</b>
    {data.expiresAt && <div><small className="muted">valid until {dt(data.expiresAt)}</small></div>}
  </div>;
}
