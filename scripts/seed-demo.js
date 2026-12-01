#!/usr/bin/env node
// Loads the demo customers, stations, orders and invoices into an EMPTY database. Refuses in production.
import { isProd } from '../server/config.js';
import { initDb } from '../server/bootstrap.js';
import { seedDemo } from '../server/seed.js';

if (isProd && process.env.ALLOW_DEMO_IN_PROD !== 'true') { console.error('Refusing to load demo data in production (demo logins have well-known passwords).'); process.exit(1); }
const { db, raw } = initDb();
const r = await seedDemo(db, raw);
console.log(r.seeded ? 'Demo data loaded. See README for the demo accounts.' : 'Database is not empty. Demo data was not loaded.');
raw.close();
