import PDFDocument from 'pdfkit';
import { readStored } from '../files.js';
import { config } from '../config.js';

const money = (n) => 'ZMK ' + Number(n || 0).toLocaleString('en-ZM', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = (s) => new Date(s).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lusaka' });

// Delivery receipt + tax invoice in one PDF, with the pump photo and the driver's signature embedded.
export function buildDeliveryPdf({ order, invoice, proof, customer }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `Delivery receipt ${order.id}`, Author: config.company.name } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    const W = doc.page.width - 80;
    doc.rect(0, 0, doc.page.width, 12).fill('#ff4f00');
    doc.fillColor('#12104a').fontSize(17).font('Helvetica-Bold').text(config.company.name, 40, 30);
    doc.fontSize(9).font('Helvetica').fillColor('#555').text(`${config.company.address}\n${config.company.email} | ${config.company.phone}\nTPIN: ${config.company.tpin || '-'}`);
    doc.fillColor('#ff4f00').fontSize(18).font('Helvetica-Bold').text('DELIVERY RECEIPT', 40, 30, { width: W, align: 'right' });
    doc.fillColor('#12104a').fontSize(10).text(`Order ${order.id}`, { width: W, align: 'right' });
    doc.font('Helvetica').fillColor('#555').text(`Collected ${when(order.collectedAt)}`, { width: W, align: 'right' });
    doc.moveDown(2).fillColor('#000');
    const row = (k, v) => { const y = doc.y; doc.font('Helvetica').fillColor('#666').fontSize(9).text(k, 40, y, { width: 130 }); doc.font('Helvetica-Bold').fillColor('#000').text(String(v ?? '-'), 175, y, { width: W - 135 }); doc.moveDown(0.3); };
    row('Customer', customer.company); row('Collection point', `${order.plantName} (${order.plantCode})`);
    row('Product / litres', `${order.product}, ${Number(order.qty).toLocaleString('en-ZM')} L`);
    row('Vehicle / driver', order.vehicles.map((v) => `${v.vehicleNo} | ${v.driverName} | ${v.driverNo}`).join('; '));
    if (invoice) { row('Invoice no.', invoice.id); row('Due date', invoice.dueDate); }
    doc.moveDown(0.5);
    if (invoice) {
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#12104a').text('Invoice');
      row('Bulk rate (invoiced)', `${money(invoice.bulkRate)} per litre`); row('Pump rate (reference)', `${money(invoice.pumpRate)} per litre`);
      row(invoice.vatInclusive ? 'Net excl. VAT' : 'Subtotal', money(invoice.net)); row(`VAT ${Math.round(invoice.vatRate * 100)}%`, money(invoice.vat));
      row('Total due', money(invoice.gross)); row('Saved versus pump price', money(invoice.discountSaved));
    }
    doc.moveDown(0.5);
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#12104a').text('Proof of delivery');
    if (proof) {
      row('Meter opening / closing', `${proof.meterOpen ?? '-'} / ${proof.meterClose ?? '-'}`); row('Metered litres', `${Number(proof.dispensed).toLocaleString('en-ZM')} L (ordered ${Number(proof.expected).toLocaleString('en-ZM')} L)`);
      if (proof.discrepancy) row('Variance note', proof.discrepancyNote || 'Variance recorded');
      row('Signed by', `${proof.signerName} at ${when(proof.signedAt)}`);
      const y0 = doc.y + 6;
      try { doc.image(readStored(proof.pumpSha), 40, y0, { fit: [250, 190] }); doc.font('Helvetica').fontSize(8).fillColor('#666').text('Pump reading', 40, y0 + 194); } catch { /* image missing: leave the slot empty */ }
      try { doc.rect(310, y0, 245, 190).stroke('#ccc'); doc.image(readStored(proof.signSha), 318, y0 + 8, { fit: [229, 174] }); doc.font('Helvetica').fontSize(8).fillColor('#666').text(`Driver signature: ${proof.signerName}`, 310, y0 + 194); } catch { /* ignore */ }
    }
    doc.font('Helvetica').fontSize(8).fillColor('#888').text('This receipt confirms release of fuel after OTP verification. Generated automatically.', 40, doc.page.height - 60, { width: W, align: 'center' });
    doc.end();
  });
}
