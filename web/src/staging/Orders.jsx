import React, { useEffect, useRef, useState } from 'react';
import { Card, Chip, SearchCtx, Table, dt } from '../ui.jsx';
import { fuel, litres, money } from './booking-values.js';
import { LabeledField } from './controls.jsx';
import { DataState, PageControls, usePagedData } from './workspace-controls.jsx';
import { byId, useData } from './workspace-data.js';

const statuses = {
  booked: ['Booked', 'info'],
  checked_in: ['Checked in', 'info'],
  otp_verified: ['Code verified', 'info'],
  collected: ['Collected', 'ok'],
  cancelled: ['Cancelled', 'warn'],
  expired: ['Expired', 'warn'],
};

function OrderStatus({ status }) {
  const [label, tone] = statuses[status] ?? [status, 'info'];
  return <Chip tone={tone}>{label}</Chip>;
}

export default function Orders({ query, onSessionExpired }) {
  const search = query.trim().slice(0, 160);
  const [settledSearch, setSettledSearch] = useState(search);
  const [status, setStatus] = useState('');
  const [selected, setSelected] = useState(null);
  const listHeading = useRef(null);

  useEffect(() => {
    const timer = setTimeout(() => setSettledSearch(search), 250);
    return () => clearTimeout(timer);
  }, [search]);

  return <>
    <div hidden={Boolean(selected)}>
      <Card>
        <h1 ref={listHeading} tabIndex={-1} className="mb-s">All orders</h1>
        <p className="muted">Orders from every company and station, newest first. Search by ticket, company, station, vehicle or driver.</p>
        <div className="staging-short mb">
          <LabeledField label="Order status">
            <select value={status} onChange={(event) => setStatus(event.target.value)}>
              <option value="">All statuses</option>
              {Object.entries(statuses).map(([value, [label]]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </LabeledField>
        </div>
        <OrderList key={JSON.stringify([settledSearch, status])} search={settledSearch} status={status}
          onOpen={setSelected} onSessionExpired={onSessionExpired} />
      </Card>
    </div>
    {selected && <OrderDetail key={selected.id} selected={selected} onSessionExpired={onSessionExpired} onBack={() => {
      setSelected(null);
      requestAnimationFrame(() => listHeading.current?.focus());
    }} />}
  </>;
}

function OrderList({ search, status, onOpen, onSessionExpired }) {
  const orders = usePagedData('/admin/orders', onSessionExpired, { search, status });
  const columns = [
    { h: 'Order', f: (row) => <button type="button" className="btn ghost sm mono nowrap"
      onClick={() => onOpen(row)} aria-label={`Open order ${row.ticketNo}`}>{row.ticketNo}</button> },
    { h: 'Company', f: (row) => row.companyName },
    { h: 'Station', f: (row) => row.stationName },
    { h: 'Placed (Zambia time)', f: (row) => <span className="nowrap">{dt(row.createdAt)}</span> },
    { h: 'Status', f: (row) => <OrderStatus status={row.status} /> },
    { h: 'Fuel', f: (row) => fuel(row.product) },
    { h: 'Volume', f: (row) => litres(row.volumeMl), num: true },
    { h: 'Total', f: (row) => money(row.grossCents), num: true },
  ];
  return <>
    <button type="button" className="btn ghost sm mb" disabled={orders.loading} onClick={orders.reload}>Refresh orders</button>
    <DataState state={orders} label="orders" />
    {orders.result && <SearchCtx.Provider value="">
      <Table rows={orders.result.data} cols={columns}
        empty={search || status ? 'No orders match these filters.' : 'No orders have been placed yet.'} />
      <PageControls state={orders} />
    </SearchCtx.Provider>}
  </>;
}

function OrderFields({ rows }) {
  return <dl className="staging-totals order-fields mb">
    {rows.map(([label, value]) => <div key={label} className="stat-row"><dt>{label}</dt><dd>{value ?? '—'}</dd></div>)}
  </dl>;
}

function OrderDetail({ selected, onBack, onSessionExpired }) {
  const state = useData(byId('/admin/orders', selected.id), onSessionExpired);
  const heading = useRef(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const order = state.result?.data;
  const collection = order?.collection;
  const evidence = useData(collection ? `${byId('/admin/orders', selected.id)}/evidence` : null, onSessionExpired);
  const documents = `/api/v1${byId('/tickets', selected.id)}`;
  return <Card>
    <button type="button" className="btn ghost sm mb" onClick={onBack}>Back to orders</button>
    <div className="row wrap gap-s mb">
      <h1 ref={heading} tabIndex={-1}>{selected.ticketNo}</h1>
      {order && <OrderStatus status={order.status} />}
    </div>
    <DataState state={state} label="order details" />
    {order && <>
      <div className="grid g2 mb">
        <section>
          <h2 className="mb-s">Booking details</h2>
          <OrderFields rows={[
            ['Company', order.companyName], ['Station', order.stationName], ['Booked by', order.bookerName],
            ['Placed (Zambia time)', dt(order.createdAt)], ['Driver', order.driverName], ['Vehicle registration', order.vehicleRef],
            ['Fuel', fuel(order.product)], ['Booked volume', litres(order.volumeMl)],
            ['Price per litre', money(order.unitPriceCents)], ['Booked total', money(order.grossCents)],
          ]} />
        </section>
        <section>
          <h2 className="mb-s">Collection details</h2>
          <OrderFields rows={[
            ['Scheduled start (Zambia time)', dt(order.windowStart)], ['Scheduled end (Zambia time)', dt(order.windowEnd)],
            ...(order.cancelledAt ? [['Cancelled (Zambia time)', dt(order.cancelledAt)]] : []),
            ...(collection ? [
              ['Collected (Zambia time)', dt(collection.postedAt)], ['Confirmed by', collection.confirmedBy],
              ['Tank', collection.tankCode], ['Volume collected', litres(collection.actualMl)],
              ['Collected total', money(collection.grossCents)], ['Certificate', collection.certificateNo],
              ['Statement', collection.statementNo],
            ] : []),
          ]} />
          {!collection && <p className="muted">No collection has been recorded for this order.</p>}
        </section>
      </div>
      <h2 className="mb-s">Documents</h2>
      <div className="row wrap gap-s">
        <a className="btn ghost" href={`${documents}/print`}>Download ticket</a>
        {collection && <>
          <a className="btn ghost" href={`${documents}/collection/documents/certificate`}>Download certificate</a>
          <a className="btn ghost" href={`${documents}/collection/documents/invoice`}>Download statement</a>
        </>}
      </div>
      {collection && <section className="mt">
        <h2 className="mb-s">Collection evidence</h2>
        <DataState state={evidence} label="collection evidence" />
        {evidence.result?.data && <CollectionEvidence evidence={evidence.result.data} />}
      </section>}
    </>}
  </Card>;
}

function SignatureLines({ strokes }) {
  return strokes.map((stroke, i) => <polyline key={i} points={stroke.map((point) => point.join(',')).join(' ')}
    fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
    vectorEffect="non-scaling-stroke" />);
}

function CollectionEvidence({ evidence }) {
  return <>
    <div className="grid g2 staging-evidence-preview mb">
      <figure>
        <figcaption className="f">Meter photo</figcaption>
        <img src={`data:image/jpeg;base64,${evidence.meterPhotoBase64}`} alt="Meter photo captured at collection" />
      </figure>
      {evidence.driverPhotoBase64
        ? <figure>
          <figcaption className="f">Driver photo</figcaption>
          <img src={`data:image/jpeg;base64,${evidence.driverPhotoBase64}`} alt="Driver photo captured at collection" />
        </figure>
        : <p className="muted">No driver photo was stored for this collection.</p>}
    </div>
    <figure className="staging-evidence-preview mb">
      <figcaption className="f">Driver signature</figcaption>
      <svg className="staging-signature" viewBox="0 0 1000 1000" preserveAspectRatio="none"
        role="img" aria-label="Driver signature captured at collection">
        <SignatureLines strokes={evidence.signature} />
      </svg>
    </figure>
  </>;
}
