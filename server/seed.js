import { hashPassword, hmac } from './crypto.js';
import { config } from './config.js';
import { audit } from './audit.js';
import { bumpCounter, nowIso, todayLusaka, addDays, endOfDayLusaka } from './lib.js';
import { issueInvoice, approvePayment } from './services/finance.js';

// Demo data, derived from the screens of the original prototype (customers, depots, vehicles, orders).
// Dates are relative to "today" so the aging buckets and overdue lists are always populated.
export const DEMO = {
  admin: { email: 'admin@moilzambia.com', password: 'Kasupe#Ops!2026' },
  customerPassword: 'Lusaka#Fuel!2026',
  stationPassword: 'Depot#Fuel!2026',
  otps: { open1: '482913', open2: '193847' },
};

export async function seedDemo(db, raw) {
  if (db.prepare('SELECT COUNT(*) n FROM users').get().n > 0) return { seeded: false };
  const today = todayLusaka();
  const D = (n) => addDays(today, n);
  const at = (day, hh = '09:30') => `${day}T${hh}:00.000Z`;
  const t0 = nowIso();
  const hAdmin = await hashPassword(DEMO.admin.password);
  const hCust = await hashPassword(DEMO.customerPassword);
  const hStn = await hashPassword(DEMO.stationPassword);

  const tx = raw.transaction(() => {
    const ins = (sql, ...a) => raw.prepare(sql).run(...a);
    // stations / depots
    const stations = [
      ['LSK-01', 'Lusaka Depot', 'Plot 4821, Mungwi Road, Lusaka', 'Grace Banda', 182000, 260000, 58000, 140000],
      ['NDL-01', 'Ndola Depot', 'Plot 17, Industrial Area, Ndola', 'Peter Mwale', 146000, 220000, 84000, 120000],
      ['KIT-01', 'Kitwe Station', 'Independence Avenue, Kitwe', 'Chileshe Kunda', 64000, 110000, 39000, 70000],
      ['LIV-01', 'Livingstone Station', 'Mosi-oa-Tunya Road, Livingstone', 'Mweene Hamududu', 41000, 80000, 22000, 50000],
      ['SOL-01', 'Solwezi Station', 'Solwezi, North-Western', 'Nsofwa Kaluba', 98000, 150000, 31000, 60000],
    ];
    for (const s of stations) ins('INSERT INTO stations(id,name,location,manager_name,diesel,diesel_cap,petrol,petrol_cap,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', ...s, t0);

    // Super Admin (can create and manage Admins) + a regular Admin (manages stations and customers)
    ins(`INSERT INTO users(id,email,name,phone,role,sub_role,password_hash,must_change_password,password_changed_at,created_at) VALUES (?,?,?,?,?,?,?,0,?,?)`,
      'USR-ADMIN01', DEMO.admin.email, 'MOIL Super Admin', '+260 779 777 677', 'admin', 'Super Admin', hAdmin, t0, t0);
    ins(`INSERT INTO users(id,email,name,phone,role,sub_role,password_hash,must_change_password,password_changed_at,created_at) VALUES (?,?,?,?,?,?,?,0,?,?)`,
      'USR-ADMIN02', 'ops.admin@moilzambia.com', 'Operations Admin', '+260 977 111 222', 'admin', 'Admin', hAdmin, t0, t0);

    // tanks with a calibration (dip) chart each: a horizontal cylinder 250 cm high, so litres are not linear in dip height
    const cylFrac = (h, H) => { const r = H / 2; const x = 1 - h / r; return h <= 0 ? 0 : h >= H ? 1 : (Math.acos(x) - x * Math.sqrt(Math.max(0, 1 - x * x))) / Math.PI; };
    for (const s of stations) {
      for (const [prod, cap, tag] of [['Diesel', s[5], 'D1'], ['Petrol', s[7], 'P1']]) {
        const tid = `TNK-${s[0]}-${tag}`;
        ins('INSERT INTO tanks(id,station_code,name,product,capacity) VALUES (?,?,?,?,?)', tid, s[0], `Tank ${tag}`, prod, cap);
        const rows = []; for (let h = 0; h <= 250; h += 5) rows.push([h, Math.round(cap * cylFrac(h, 250))]);
        ins('INSERT INTO dip_charts(id,tank_id,unit,points,active,uploaded_by,uploaded_at,note) VALUES (?,?,?,?,1,?,?,?)', `CHT-${s[0]}-${tag}`, tid, 'cm', JSON.stringify(rows), 'USR-ADMIN01', t0, 'Demo calibration chart (replace with the tank manufacturer chart)');
      }
    }
    // station users
    const mgrs = [
      ['grace.banda@moilzambia.com', 'Grace Banda', '+260 971 023 241', 'LSK-01', 'Station Manager'],
      ['peter.mwale@moilzambia.com', 'Peter Mwale', '+260 977 502 118', 'NDL-01', 'Station Manager'],
      ['chileshe.kunda@moilzambia.com', 'Chileshe Kunda', '+260 966 881 442', 'KIT-01', 'Station Manager'],
      ['mweene@moilzambia.com', 'Mweene Hamududu', '+260 975 220 991', 'LIV-01', 'Employee'],
      ['nsofwa.kaluba@moilzambia.com', 'Nsofwa Kaluba', '+260 977 310 654', 'SOL-01', 'Employee'],
    ];
    mgrs.forEach((m, i) => ins(`INSERT INTO users(id,email,name,phone,role,sub_role,station_code,password_hash,must_change_password,password_changed_at,created_at) VALUES (?,?,?,?,?,?,?,?,0,?,?)`,
      `USR-STN0${i + 1}`, m[0], m[1], m[2], 'station', m[4], m[3], hStn, t0, t0));

    // customers + primary users
    const custs = [
      ['CUST-0412', 'Kabwe Fuels Ltd', 'Kabwe Road Service Station', 'Kabwe Road, Lusaka', 'Mwansa Kabaso', 'mwansa.kabaso@kabwefuels.co.zm', '+260 977 412 908', 2500000, 76920, 'Active', 'LSK-01', 'Diesel, Petrol', 30],
      ['CUST-0389', 'Copperbelt Haulage Ltd', 'Ndola Central Depot Site', 'Industrial Area, Ndola', 'Mutale Chanda', 'mutale@copperbelthaulage.co.zm', '+260 966 208 441', 980000, 30150, 'Active', 'NDL-01', 'Diesel', 30],
      ['CUST-0451', 'Livingstone Truck Stop Ltd', 'Livingstone Truck Stop', 'Mosi-oa-Tunya Road, Livingstone', 'Phiri Simasiku', 'phiri@livingstonetruck.co.zm', '+260 975 881 203', 900000, 27690, 'Active', 'LSK-01', 'Diesel, Petrol', 30],
      ['CUST-0477', 'Solwezi Mine Supply', 'Solwezi Mine Supply', 'Solwezi, North-Western', 'Chanda Musonda', 'chanda@solwezimine.co.zm', '+260 977 310 654', 1520000, 46770, 'Active', 'NDL-01', 'Diesel, Petrol', 21],
      ['333435', 'Inara Investment Moz Limited', 'Inara Investment Moz Limited', 'Ndola, Copperbelt', 'Inara Accounts', 'accounts@inarainvestment.co.zm', '+260 977 435 100', 2500000, 76920, 'Active', 'NDL-01', 'Diesel', 45],
      ['CUST-0490', 'Chipata Retail Outlet', 'Chipata Retail Outlet', 'Great East Road, Chipata', 'Nyambe Zulu', 'nyambe@chipataretail.co.zm', '+260 966 554 210', 420000, 12920, 'Pending First Login', 'LSK-01', 'Petrol, Diesel', 30],
    ];
    custs.forEach((c, i) => {
      ins(`INSERT INTO customers(id,company,station_name,location,contact,email,phone,credit_zmk,credit_litres,status,depot_code,products,payment_terms_days,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, ...c, at(D(-120 + i * 10)));
      ins(`INSERT INTO users(id,email,name,phone,role,sub_role,customer_id,password_hash,must_change_password,password_changed_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        `USR-C${i + 1}`, c[5], c[4], c[6], 'customer', 'Primary', c[0], hCust, c[9] === 'Pending First Login' ? 1 : 0, t0, t0);
    });
    // team members of Kabwe Fuels and Inara
    const team = [
      ['chanda.mulenga@kabwefuels.co.zm', 'Chanda Mulenga', '+260 977 201 445', 'Authorised Person', 'CUST-0412'],
      ['bwalya.tembo@kabwefuels.co.zm', 'Bwalya Tembo', '+260 966 318 902', 'Accountant', 'CUST-0412'],
      ['fleet@inarainvestment.co.zm', 'Inara Fleet Lead', '+260 977 435 101', 'Fleet Manager', '333435'],
    ];
    team.forEach((m, i) => ins(`INSERT INTO users(id,email,name,phone,role,sub_role,customer_id,password_hash,must_change_password,password_changed_at,created_at) VALUES (?,?,?,?,?,?,?,?,0,?,?)`,
      `USR-T${i + 1}`, m[0], m[1], m[2], 'customer', m[3], m[4], hCust, t0, t0));

    // negotiated bulk rate for Inara (demo of per-customer override)
    ins('INSERT INTO customer_prices(id,customer_id,product,bulk_rate,updated_at,updated_by) VALUES (?,?,?,?,?,?)', '333435:Diesel', '333435', 'Diesel', 32.0, t0, 'USR-ADMIN01');

    // vehicles
    const veh = [
      ['VEH-01', 'CUST-0412', 'BAJ 4821', 'Chanda M.', 'LIC-ZM-884120', '+260 977 482 100', 'Truck', 32000],
      ['VEH-02', 'CUST-0412', 'BAP 1207', 'Phiri S.', 'LIC-ZM-771205', '+260 966 120 700', 'Tanker', 18000],
      ['VEH-03', 'CUST-0412', 'BAJ 7710', 'Mweene H.', 'LIC-ZM-660129', '+260 975 771 010', 'Truck', 24000],
      ['VEH-04', '333435', 'MOZ 2210', 'Joao M.', 'PP-MZ-221045', '+260 977 221 010', 'Truck', 30000],
      ['VEH-05', '333435', 'MOZ 3345', 'Ana P.', 'PP-MZ-334578', '+260 966 334 500', 'Trailer', 36000],
      ['VEH-06', 'CUST-0389', 'ALX 9134', 'Mutale K.', 'PP-ZM-A912884', '+260 966 208 000', 'Truck', 30000],
    ];
    for (const v of veh) ins('INSERT INTO vehicles(id,customer_id,vehicle_no,driver_name,driver_no,driver_phone,vehicle_type,capacity,status) VALUES (?,?,?,?,?,?,?,?,?)', ...v, 'Active');
  });
  tx();

  // ---- orders ----
  const year = today.slice(0, 4);
  const BULK = { Diesel: 32.5, Petrol: 34.2 };
  const PUMP = { Diesel: 35.0, Petrol: 36.9 };
  const rate = (cust, product) => (cust === '333435' && product === 'Diesel' ? 32.0 : BULK[product]);
  const veh1 = (n, d, no) => JSON.stringify([{ vehicleNo: n, driverName: d, driverNo: no }]);
  const orders = [
    // id suffix, cust, plant, product, qty, collectionDate offset, status, vehicles, otp, createdOffset, ref, stationName, location
    ['0142', 'CUST-0412', 'LSK-01', 'Diesel', 32000, 2, 'Created - Awaiting Collection', veh1('BAJ 4821', 'Chanda M.', 'LIC-ZM-884120'), DEMO.otps.open1, -1, 'REF-KAB-114', 'Kabwe Road Service Station', 'Kabwe Road, Lusaka'],
    ['0138', 'CUST-0389', 'NDL-01', 'Diesel', 18000, 1, 'Created - Awaiting Collection', veh1('ALX 9134', 'Mutale K.', 'PP-ZM-A912884'), DEMO.otps.open2, -1, 'REF-CBH-092', 'Ndola Central Depot Site', 'Industrial Area, Ndola'],
    ['0135', 'CUST-0412', 'LSK-01', 'Petrol', 12000, -4, 'Collected', veh1('BAP 1207', 'Phiri S.', 'LIC-ZM-771205'), '771204', -6, 'REF-KAB-109', 'Kabwe Road Service Station', 'Kabwe Road, Lusaka'],
    ['0129', 'CUST-0451', 'LIV-01', 'Diesel', 24000, -35, 'Collected', veh1('BAJ 7710', 'Mweene H.', 'LIC-ZM-660129'), '660128', -37, 'REF-LIV-061', 'Livingstone Truck Stop', 'Mosi-oa-Tunya Road, Livingstone'],
    ['0121', 'CUST-0477', 'SOL-01', 'Diesel', 28000, -50, 'Collected', veh1('ALX 4410', 'Kaluba N.', 'PP-ZM-B229481'), '229481', -52, 'REF-SOL-044', 'Solwezi Mine Supply', 'Solwezi, North-Western'],
    ['0110', '333435', 'NDL-01', 'Diesel', 22000, -70, 'Collected', veh1('MOZ 2210', 'Joao M.', 'PP-MZ-221045'), '554433', -72, 'REF-INA-021', 'Inara Investment Moz Limited', 'Ndola, Copperbelt'],
    ['0118', 'CUST-0389', 'NDL-01', 'Diesel', 8000, -9, 'Cancelled', veh1('BAJ 3321', 'Chanda M.', 'LIC-ZM-884120'), '918273', -10, 'REF-CBH-081', 'Ndola Central Depot Site', 'Industrial Area, Ndola'],
  ];
  const userOf = { 'CUST-0412': 'USR-C1', 'CUST-0389': 'USR-C2', 'CUST-0451': 'USR-C3', 'CUST-0477': 'USR-C4', '333435': 'USR-C5', 'CUST-0490': 'USR-C6' };
  for (const [suffix, cust, plant, product, qty, collOff, status, vehicles, otp, createdOff, ref, stationName, location] of orders) {
    const prefix = plant.split('-')[0];
    const id = `MOIL-${prefix}-${year}-${suffix}`;
    const amount = Math.round(qty * rate(cust, product) * 100) / 100;
    const collectionDate = D(collOff);
    const collected = status === 'Collected';
    raw.prepare(
      `INSERT INTO orders(id,customer_id,plant_code,product,qty,bulk_rate,pump_rate,amount,vat_rate,vat_inclusive,reference,station_name,location,collection_date,vehicles,status,approved,otp_hash,otp_expires_at,otp_used,created_by,created_at,collected_at,collected_by,cancelled_at,cancel_reason)
       VALUES (?,?,?,?,?,?,?,?,0.16,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, cust, plant, product, qty, rate(cust, product), PUMP[product], amount, ref, stationName, location, collectionDate, vehicles, status, collected ? 1 : 0,
      hmac(config.otpPepper, `${id}:${otp}`), new Date(endOfDayLusaka(collectionDate).getTime() + 12 * 3600000).toISOString(), collected || status === 'Cancelled' ? 1 : 0,
      userOf[cust], at(D(createdOff)), collected ? at(D(collOff), '11:15') : null, collected ? 'USR-STN01' : null, status === 'Cancelled' ? at(D(createdOff + 1)) : null, status === 'Cancelled' ? 'Customer request' : null);
    bumpCounter(raw, `order:${prefix}:${year}`, Number(suffix));
    if (collected) {
      const o = raw.prepare('SELECT * FROM orders WHERE id = ?').get(id);
      const inv = issueInvoice(raw, o, { issuedAt: at(D(collOff), '11:20'), otpMask: `****${otp.slice(-2)}`, actorUserId: 'USR-STN01' });
      raw.prepare('UPDATE orders SET invoice_id = ? WHERE id = ?').run(inv.id, id);
    }
  }

  // ---- stock events ----
  const ev = [
    [D(0), 'LSK-01', 'Diesel', 40000, 'Received', 'Supplier delivery - DN-8841'],
    [D(-1), 'NDL-01', 'Diesel', 30000, 'Received', 'Supplier delivery - DN-8837'],
    [D(-4), 'LSK-01', 'Petrol', 12000, 'Collection', `MOIL-LSK-${year}-0135 - Kabwe Fuels Ltd`],
    [D(-35), 'LIV-01', 'Diesel', 24000, 'Collection', `MOIL-LIV-${year}-0129 - Livingstone Truck Stop Ltd`],
  ];
  ev.forEach((e, i) => raw.prepare('INSERT INTO stock_events(id,date,station_code,product,litres,type,note,user_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(`LOG-SEED-${i}`, e[0], e[1], e[2], e[3], e[4], e[5], 'USR-STN01', at(e[0])));

  // ---- payments (approved through the real approval path so receipts and allocations are genuine) ----
  const admin = raw.prepare("SELECT * FROM users WHERE id = 'USR-ADMIN01'").get();
  const fakeReq = { user: admin, ip: 'seed', socket: {}, get: () => 'seed-script' };
  const pay = [
    ['PAY-SEED-1', '333435', D(-60), 95284.0, 'POP-2026-0911', 'Diesel prepayment', true],
    ['PAY-SEED-2', '333435', D(-30), 463143.0, 'POP-2026-1048', 'Bulk diesel payment', true],
    ['PAY-SEED-3', 'CUST-0477', D(-25), 400000.0, 'POP-SOL-0207', 'Part payment on invoice', true],
    ['PAY-SEED-4', 'CUST-0412', D(0), 250000.0, 'POP-KAB-0511', 'Top-up for next week', false],
  ];
  for (const [id, cust, date, amount, ref, desc, approve] of pay) {
    raw.prepare(`INSERT INTO payments(id,customer_id,date,amount,reference,description,status,proof_name,submitted_by,created_at) VALUES (?,?,?,?,?,?,'Pending Approval',?,?,?)`)
      .run(id, cust, date, amount, ref, desc, `${ref}.pdf`, userOf[cust], at(date));
    if (approve) approvePayment(raw, fakeReq, id);
  }
  raw.prepare("UPDATE counters SET value = 1004 WHERE id = ?").run(`payment:${year}`);
  if (!raw.prepare('SELECT 1 FROM counters WHERE id = ?').get(`payment:${year}`)) raw.prepare('INSERT INTO counters(id,value) VALUES (?,1004)').run(`payment:${year}`);
  audit(raw, { role: 'system', email: 'seed' }, 'seed.demo_loaded', 'system', '', { note: 'Demo data loaded (SEED_DEMO=true)' });
  return { seeded: true };
}
