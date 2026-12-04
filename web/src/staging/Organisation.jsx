import React, { useEffect, useState } from 'react';
import { Card, Chip, Empty, Table, dt } from '../ui.jsx';
import { post, request } from './api.js';
import { bookingCreatePayload, bookingPreviewPayload, fuel, litres, money, newKey, syntheticRefPattern } from './booking-values.js';
import { LabeledField, Message, QrCanvas, useSubmission } from './controls.jsx';

const blankDraft = {
  rate: '', litres: '', vehicleRef: '', driverName: '', driverIdRef: '', driverLicenceRef: '', start: '', end: '',
};
const rateOption = (rate) => `${rate.stationId}:${rate.product}`;
const syntheticRefInput = { autoComplete: 'off', autoCapitalize: 'characters', spellCheck: false, pattern: syntheticRefPattern, required: true };

function useData(path, onSessionExpired) {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    request(path, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setState({ path, version, result });
    }).catch((error) => {
      if (controller.signal.aborted) return;
      if (error.code === 'AUTH_REQUIRED') onSessionExpired();
      else setState({ path, version, error: error.message });
    });
    return () => controller.abort();
  }, [path, version, onSessionExpired]);
  return {
    ...(state?.path === path && state.version === version ? state : {}),
    reload: () => setVersion((current) => current + 1),
  };
}

export default function Organisation({ canBook, onSessionExpired }) {
  const [ticketsVersion, setTicketsVersion] = useState(0);
  return (
    <div className="grid">
      {canBook
        ? <Booking onSessionExpired={onSessionExpired} onCreated={() => setTicketsVersion((current) => current + 1)} />
        : <Message tone="info">Your role can view organisation tickets but cannot create bookings.</Message>}
      <Tickets key={ticketsVersion} onSessionExpired={onSessionExpired} />
    </div>
  );
}

function Booking({ onSessionExpired, onCreated }) {
  const rates = useData('/rates', onSessionExpired);
  const [draft, setDraft] = useState(blankDraft);
  const [preview, setPreview] = useState(null);
  const [pending, setPending] = useState(null);
  const [created, setCreated] = useState(null);
  const [error, setError] = useState('');
  const [busy, run] = useSubmission();

  const update = (e) => {
    const { name, value } = e.target;
    setDraft((d) => ({ ...d, [name]: value }));
    setPreview(null);
    setError('');
  };

  const getQuote = (event) => {
    event.preventDefault();
    if (pending) return;
    void run(async () => {
      setError('');
      setPreview(null);
      try {
        const rate = rates.result?.data.find((r) => rateOption(r) === draft.rate);
        if (!rate) throw new Error('Choose a station and fuel with a published rate.');
        const payload = bookingPreviewPayload(draft, rate);
        const { data } = await post('/tickets/preview', payload);
        setPreview({ details: data, payload });
      } catch (e) {
        if (e.code === 'AUTH_REQUIRED') onSessionExpired();
        else setError(e.message);
      }
    });
  };

  const create = () => {
    if (!preview?.details.eligible) return;
    void run(async () => {
      let attempt = pending;
      if (!attempt) {
        try {
          attempt = { key: newKey(), payload: bookingCreatePayload(preview.payload, preview.details.rate.id, draft) };
        } catch (e) {
          setError(e.message);
          return;
        }
      }
      setPending(attempt);
      setError('');
      try {
        const { data } = await post('/tickets', attempt.payload, attempt.key);
        setCreated(data);
        setDraft(blankDraft);
        setPreview(null);
        setPending(null);
        onCreated();
      } catch (e) {
        if (e.code === 'AUTH_REQUIRED') onSessionExpired();
        else if (e.status >= 400 && e.status < 500) {
          setPending(null);
          if (['RATE_CHANGED', 'CREDIT_INSUFFICIENT', 'RATE_UNAVAILABLE'].includes(e.code)) setPreview(null);
          if (['RATE_CHANGED', 'RATE_UNAVAILABLE'].includes(e.code)) {
            rates.reload();
            if (e.code === 'RATE_UNAVAILABLE') setDraft((d) => ({ ...d, rate: '' }));
          }
          setError(e.message);
        } else {
          setError('The booking could not be confirmed. Retry this submission instead of creating a new booking.');
        }
      }
    });
  };

  const listed = rates.result?.data;
  return (
    <Card title="Book fuel">
      {created ? <Receipt ticket={created} onDismiss={() => setCreated(null)} onSessionExpired={onSessionExpired} />
        : <>
          <Message>{error}</Message>
          {rates.error
            ? <><Message>{rates.error}</Message><button className="btn ghost" onClick={rates.reload}>Reload rates</button></>
            : !listed
              ? <p className="muted" role="status">Loading published rates…</p>
              : !listed.length
                ? <Empty>No station rates are published yet. Ask a MOIL administrator before booking.</Empty>
                : <form method="post" onSubmit={getQuote}>
                  <fieldset className="grid staging-fields" aria-label="Booking details" disabled={busy || Boolean(pending)}>
                    <div className="grid g2">
                      <LabeledField label="Station and fuel">
                        <select name="rate" value={draft.rate} onChange={update} required>
                          <option value="">Choose a station and fuel</option>
                          {listed.map((r) => (
                            <option key={r.id} value={rateOption(r)}>{r.stationName} ({r.stationCode}) — {fuel(r.product)}</option>
                          ))}
                        </select>
                      </LabeledField>
                      <LabeledField label="Volume (litres)">
                        <input type="number" inputMode="decimal" name="litres" value={draft.litres} onChange={update}
                          min="0.01" max="100000" step="0.01" required />
                      </LabeledField>
                      <LabeledField label="Vehicle registration">
                        <input name="vehicleRef" value={draft.vehicleRef} onChange={update} minLength={2}
                          maxLength={24} autoCapitalize="characters" required />
                      </LabeledField>
                      <LabeledField label="Driver name">
                        <input name="driverName" value={draft.driverName} onChange={update} minLength={2} maxLength={120} required />
                      </LabeledField>
                    </div>
                    <div>
                      <p className="muted staging-time-note">
                        Use invented references only. Do not enter real ID or licence numbers.
                      </p>
                      <div className="grid g2">
                        <LabeledField label="Synthetic driver ID reference" hint="For example, SYN-ID-123. After SYN-, use 3–32 uppercase letters, digits or hyphens.">
                          <input {...syntheticRefInput} name="driverIdRef" value={draft.driverIdRef} onChange={update} />
                        </LabeledField>
                        <LabeledField label="Synthetic driver licence reference" hint="For example, SYN-LIC-123. After SYN-, use 3–32 uppercase letters, digits or hyphens.">
                          <input {...syntheticRefInput} name="driverLicenceRef" value={draft.driverLicenceRef} onChange={update} />
                        </LabeledField>
                      </div>
                    </div>
                    <div>
                      <p className="muted staging-time-note">Collection times are in Zambia time (UTC+02:00).</p>
                      <div className="grid g2">
                        <LabeledField label="Collection window starts">
                          <input type="datetime-local" name="start" value={draft.start} onChange={update} required />
                        </LabeledField>
                        <LabeledField label="Collection window ends">
                          <input type="datetime-local" name="end" value={draft.end} onChange={update} min={draft.start || undefined} required />
                        </LabeledField>
                      </div>
                    </div>
                    <div><button className="btn ghost">Preview booking</button></div>
                  </fieldset>
                </form>}
          {busy && <p className="muted mt-s" role="status">{pending ? 'Confirming booking…' : 'Checking price and credit…'}</p>}
          {preview && (
            <div className="staging-quote">
              <Quote details={preview.details} />
              {preview.details.eligible &&
                <button type="button" className="btn" onClick={create} disabled={busy}>
                  {busy && pending ? 'Confirming…' : pending ? 'Retry booking confirmation' : 'Confirm booking'}
                </button>}
            </div>
          )}
        </>}
    </Card>
  );
}

function Quote({ details }) {
  return (
    <section aria-label="Booking quote">
      <h3>Booking quote</h3>
      <dl className="staging-totals">
        <div className="stat-row total"><dt>Booking total</dt><dd>{money(details.grossCents)}</dd></div>
        <div className="stat-row"><dt>Available credit</dt><dd>{money(details.credit.availableCents)}</dd></div>
        <div className="stat-row"><dt>Available volume</dt><dd>{litres(details.credit.availableMl)}</dd></div>
      </dl>
      {!details.eligible && <Message tone="warn">
        Not enough available credit to book this quantity.
        {details.shortfallCents > 0 && ` Money shortfall: ${money(details.shortfallCents)}.`}
        {details.shortfallMl > 0 && ` Volume shortfall: ${litres(details.shortfallMl)}.`}
      </Message>}
    </section>
  );
}

function Receipt({ ticket, onDismiss, onSessionExpired }) {
  const [code, setCode] = useState(ticket.otp ?? null);
  const [retryKey, setRetryKey] = useState(null);
  const [error, setError] = useState('');
  const [busy, run] = useSubmission();

  const replace = () => void run(async () => {
    const key = retryKey ?? newKey();
    setRetryKey(key);
    setError('');
    try {
      const { data } = await post(`/tickets/${encodeURIComponent(ticket.id)}/otp/regenerate`, undefined, key);
      setRetryKey(null);
      setCode(data.otp ?? null);
      if (!data.otp) setError('The previous request issued a code but it can’t be shown again. Issue a replacement to view a new code.');
    } catch (e) {
      if (e.code === 'AUTH_REQUIRED') onSessionExpired();
      else {
        if (e.status >= 400 && e.status < 500) setRetryKey(null);
        setError(e.message);
      }
    }
  });

  return (
    <section aria-label="Booking confirmation">
      <Message tone="ok">Booking confirmed: <strong>{ticket.ticketNo}</strong></Message>
      {code ? (
        <>
          <h3>One-time collection code</h3>
          <p className="muted">Save this code privately before leaving this screen. It will not appear in your ticket list.</p>
          <output className="otp staging-otp" aria-label="One-time collection code">{code}</output>
        </>
      ) : (
        <>
          <p className="muted">This booking was already created. Its original code can’t be shown again.</p>
          <Message>{error}</Message>
          {ticket.status === 'booked' && <button type="button" className="btn ghost mb" onClick={replace} disabled={busy}>
            {busy ? 'Issuing code…' : retryKey ? 'Retry code request' : 'Issue replacement code'}
          </button>}
        </>
      )}
      <p className="muted">A staging ticket does not authorise dispensing fuel.</p>
      <TicketQr number={ticket.ticketNo} />
       <div className="row wrap gap-s">
         <button className="btn" onClick={onDismiss} disabled={busy}>{code ? 'Done — hide code' : 'Done'}</button>
         <a className="btn ghost" href={`/api/v1/tickets/${encodeURIComponent(ticket.id)}/print`}>Download ticket PDF</a>
       </div>
    </section>
  );
}

function TicketQr({ number }) {
  const [open, setOpen] = useState(false);
  return <details className="mb" onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary>Show ticket QR</summary>
    {open && <QrCanvas value={number} label={`QR code for ${number}`} fallback={`Use ticket number ${number} instead.`} />}
  </details>;
}

const ticketColumns = [
  { h: 'Ticket', f: (t) => <span className="mono nowrap">{t.ticketNo}</span> },
  { h: 'Status', f: (t) => <Chip tone={t.status === 'booked' ? 'ok' : 'warn'}>{t.status}</Chip> },
  { h: 'Fuel', f: (t) => fuel(t.product) },
  { h: 'Volume', f: (t) => litres(t.volumeMl), num: true },
  { h: 'Total', f: (t) => money(t.grossCents), num: true },
  { h: 'Collection (Zambia time)', f: (t) => <>{dt(t.windowStart)} – {dt(t.windowEnd)}</> },
  { h: 'Vehicle registration', f: (t) => t.vehicleRef },
  { h: 'Documents', f: (t) => {
    const path = `/api/v1/tickets/${encodeURIComponent(t.id)}`;
    return <div className="row wrap gap-s">
      <a href={`${path}/print`} aria-label={`Ticket PDF for ${t.ticketNo}`}>Ticket PDF</a>
      {t.status === 'collected' && <>
        <a href={`${path}/collection/documents/certificate`} aria-label={`Certificate for ${t.ticketNo}`}>Certificate</a>
        <a href={`${path}/collection/documents/invoice`} aria-label={`Statement for ${t.ticketNo}`}>Statement</a>
      </>}
      <TicketQr number={t.ticketNo} />
    </div>;
  } },
];

function Tickets({ onSessionExpired }) {
  const [cursors, setCursors] = useState([]);
  const after = cursors.at(-1);
  const tickets = useData(after ? `/tickets?after=${encodeURIComponent(after)}` : '/tickets', onSessionExpired);
  const { data, page } = tickets.result ?? {};

  return (
    <Card title="Organisation tickets" actions={<button type="button" className="btn ghost" onClick={tickets.reload}>
      Refresh tickets
    </button>}>
      <Message>{tickets.error}</Message>
      {!tickets.error && !data && <p className="muted" role="status">Loading tickets…</p>}
      {data && <Table cols={ticketColumns} rows={data} empty="No tickets on this page." />}
      {data?.length > 0 && <p className="muted">Collection codes are not listed. Ticket cancellation is not available in this portal.</p>}
      {(cursors.length > 0 || page?.nextCursor) && (
        <div className="row wrap mt">
          <button type="button" className="btn ghost" disabled={!cursors.length}
            onClick={() => setCursors((current) => current.slice(0, -1))}>Previous page</button>
          <button type="button" className="btn ghost" disabled={!page?.nextCursor}
            onClick={() => setCursors((current) => [...current, page.nextCursor])}>Next page</button>
        </div>
      )}
    </Card>
  );
}
