import { forbidden } from './lib.js';

const CUSTOMER_PERMS = {
  Primary: ['orders.create', 'orders.view', 'orders.cancel', 'vehicles.manage', 'vehicles.view', 'payments.view', 'payments.upload', 'invoices.view', 'ledger.view', 'users.manage'],
  'Authorised Person': ['orders.create', 'orders.view', 'orders.cancel', 'vehicles.manage', 'vehicles.view', 'payments.view', 'payments.upload', 'invoices.view', 'ledger.view'],
  Accountant: ['orders.view', 'vehicles.view', 'payments.view', 'payments.upload', 'invoices.view', 'ledger.view'],
  'Fleet Manager': ['orders.create', 'orders.view', 'orders.cancel', 'vehicles.manage', 'vehicles.view'],
};
const STATION_PERMS = {
  'Station Manager': ['collection.verify', 'stock.receive', 'stock.adjust', 'stock.view', 'orders.view', 'dips.record', 'dips.view', 'rates.manage'],
  Employee: ['collection.verify', 'stock.receive', 'stock.view', 'orders.view', 'dips.view'],
};

export const CUSTOMER_SUB_ROLES = Object.keys(CUSTOMER_PERMS);
export const STATION_SUB_ROLES = Object.keys(STATION_PERMS);

// Super Admin sits above Admin: only a Super Admin may create or manage other Admin accounts.
export const isSuperAdmin = (user) => user?.role === 'admin' && user?.sub_role === 'Super Admin';

export function permsOf(user) {
  if (user.role === 'admin') return ['*'];
  if (user.role === 'customer') return CUSTOMER_PERMS[user.sub_role] || [];
  if (user.role === 'station') return STATION_PERMS[user.sub_role] || [];
  return [];
}
export const can = (user, perm) => {
  const p = permsOf(user);
  return p.includes('*') || p.includes(perm);
};

// Server-side authorisation. Hiding a button in the UI is never the control; these are.
export const requireRole = (...roles) => (req, _res, next) => (roles.includes(req.user?.role) ? next() : next(forbidden()));
export const requirePerm = (perm) => (req, _res, next) => (req.user && can(req.user, perm) ? next() : next(forbidden()));
