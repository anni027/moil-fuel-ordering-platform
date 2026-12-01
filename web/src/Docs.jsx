import React from 'react';
import { api } from './api.js';
import { Chip, Err, Loading, Logo, day, dt, litres, num, useLoad, zmk } from './ui.jsx';

function Head({ seller, kind, no, date }) {
  return (
    <div className="hd">
      <div className="row top"><Logo size={44} /><div><b style={{ fontSize: 17, color: '#12104a' }}>{seller?.name}</b><div className="muted">{seller?.address}<br />{seller?.email} | {seller?.phone}<br />{seller?.tpin}</div></div></div>
      <div className="right"><div style={{ fontSize: 24, fontWeight: 800, color: '#ff4f00' }}>{kind}</div><div className="mono"><b>{no}</b></div><div className="muted">{date}</div></div>
    </div>
  );
}
const Row = ({ k, v, cls = '' }) => <div className={`stat-row ${cls}`}><span>{k}</span><span>{v}</span></div>;

export function InvoiceView({ id, back }) {
  const { data: i, error } = useLoad(() => api('/invoices/' + encodeURIComponent(id)), [id]);
  if (error) return <Err error={error} />;
  if (!i) return <Loading />;
  const vatLabel = `VAT ${Math.round(i.vatRate * 100)}%`;
  return (
    <>
      <div className="row between mb noprint"><a href={'#' + back} className="btn ghost">Back</a><button className="btn navy" onClick={() => window.print()}>Print / Save as PDF</button></div>
      <article className="doc">
        <Head seller={i.seller} kind="TAX INVOICE" no={i.id} date={`Issued ${dt(i.issuedAt)}`} />
        <div className="grid g2 mb">
          <div><h3>Billed to</h3><b>{i.customer?.company || i.company}</b><div className="muted">{i.customer?.contact}<br />{i.customer?.location}<br />{i.customer?.email}</div></div>
          <div><h3>Reference</h3>
            <dl className="kv"><dt>Order No.</dt><dd className="mono">{i.orderId}</dd><dt>Customer ref</dt><dd>{i.order?.reference}</dd><dt>Collected at</dt><dd>{i.plantName} ({i.plantCode})</dd><dt>Truck / Driver</dt><dd>{i.truck} / {i.driver}</dd><dt>OTP verified</dt><dd>{i.otpMask} at {dt(i.otpVerifiedAt)}</dd><dt>Due date</dt><dd>{day(i.dueDate)}</dd></dl>
          </div>
        </div>
        <table>
          <thead><tr><th>Description</th><th className="num">Litres</th><th className="num">Bulk rate (invoiced)</th><th className="num">Pump rate</th><th className="num">Amount</th></tr></thead>
          <tbody><tr><td>{i.product} (bulk collection)</td><td className="num">{num(i.qty)}</td><td className="num">{zmk(i.bulkRate)}</td><td className="num">{zmk(i.pumpRate)}</td><td className="num">{zmk(i.gross)}</td></tr></tbody>
        </table>
        <div className="tot mt">
          <Row k={i.vatInclusive ? 'Net (excl. VAT)' : 'Subtotal'} v={zmk(i.net)} /><Row k={vatLabel} v={zmk(i.vat)} /><Row k="Total due" v={zmk(i.gross)} cls="total" />
          <Row k="Paid to date" v={zmk(i.paid)} /><Row k="Balance" v={zmk(i.balance)} cls={i.balance > 0 ? 'bad' : ''} />
        </div>
        <div className="save">Bulk-rate saving versus pump price: {zmk(i.discountSaved)} on {litres(i.qty)}.</div>
        <p className="muted mt" style={{ fontSize: 12 }}>Status: <Chip>{i.status}</Chip>. Rates shown were locked when the order was placed. {i.vatInclusive ? 'Rates are VAT-inclusive.' : 'Rates are VAT-exclusive; VAT added.'}</p>
      </article>
    </>
  );
}

export function ReceiptView({ id, back }) {
  const { data: r, error } = useLoad(() => api('/receipts/' + encodeURIComponent(id)), [id]);
  if (error) return <Err error={error} />;
  if (!r) return <Loading />;
  return (
    <>
      <div className="row between mb noprint"><a href={'#' + back} className="btn ghost">Back</a><button className="btn navy" onClick={() => window.print()}>Print / Save as PDF</button></div>
      <article className="doc">
        <Head seller={r.seller} kind="PAYMENT RECEIPT" no={r.id} date={`Issued ${dt(r.issuedAt)}`} />
        <div className="grid g2 mb">
          <div><h3>Received from</h3><b>{r.customer?.company || r.company}</b><div className="muted">{r.customer?.contact}<br />{r.customer?.location}</div></div>
          <div><h3>Payment</h3><dl className="kv"><dt>Reference</dt><dd>{r.reference}</dd><dt>Payment ID</dt><dd className="mono">{r.paymentId}</dd><dt>Approved by</dt><dd>{r.approvedBy}</dd></dl></div>
        </div>
        <div className="card" style={{ background: '#e3f6ea', border: 0 }}><div className="muted">Amount received</div><div style={{ fontSize: 30, fontWeight: 800, color: '#137a3f' }}>{zmk(r.amount)}</div></div>
        <h3 className="mt">Applied to invoices (oldest first)</h3>
        {r.allocations?.length ? <table><thead><tr><th>Invoice</th><th className="num">Applied</th></tr></thead><tbody>{r.allocations.map((a) => <tr key={a.invoice}><td className="mono">{a.invoice}</td><td className="num">{zmk(a.applied)}</td></tr>)}</tbody></table> : <p className="muted">No open invoices at the time. Held as credit on account.</p>}
        <Row k="Account balance after this payment" v={zmk(r.balanceAfter)} cls="total" />
        <p className="muted mt" style={{ fontSize: 12 }}>Issued only after Admin approval of the proof of payment. Approved payments increase your available credit.</p>
      </article>
    </>
  );
}
