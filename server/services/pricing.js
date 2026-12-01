import { bad, round2 } from '../lib.js';

export const PRODUCTS = ['Diesel', 'Petrol'];

// Bulk rate = customer override if one exists, otherwise the list bulk rate. Pump rate is the retail
// reference printed on invoices so the customer sees what the bulk rate saves them.
export function ratesFor(db, customerId, product) {
  const list = db.prepare('SELECT * FROM price_list WHERE product = ?').get(product);
  if (!list) throw bad(`No price is configured for ${product}`);
  const ov = customerId ? db.prepare('SELECT bulk_rate FROM customer_prices WHERE customer_id = ? AND product = ?').get(customerId, product) : null;
  return { bulk: ov ? ov.bulk_rate : list.bulk_rate, pump: list.pump_rate, override: !!ov };
}

// All amounts in ZMK. Rates are VAT-inclusive by default (settings.vat_inclusive); either way
// gross is what is reserved against credit and what the customer pays.
export function priceLine(qty, bulk, pump, settings) {
  const v = settings.vat_rate;
  let net, vat, gross, pumpGross;
  if (settings.vat_inclusive) {
    gross = round2(qty * bulk);
    net = round2(gross / (1 + v));
    vat = round2(gross - net);
    pumpGross = round2(qty * pump);
  } else {
    net = round2(qty * bulk);
    vat = round2(net * v);
    gross = round2(net + vat);
    pumpGross = round2(qty * pump * (1 + v));
  }
  return { net, vat, gross, pumpGross, discountSaved: round2(pumpGross - gross), vatRate: v, vatInclusive: !!settings.vat_inclusive };
}
