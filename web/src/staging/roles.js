export const roleLabels = {
  super_admin: 'Super Admin',
  admin: 'Admin',
  station_manager: 'Station Manager',
  org_admin: 'Organisation Admin',
  org_booker: 'Organisation Booker',
  org_finance: 'Organisation Finance',
  org_fleet: 'Organisation Fleet',
  org_viewer: 'Organisation Viewer',
};
export const operators = ['admin', 'super_admin'];
export const ticketRoles = ['org_admin', 'org_booker', 'org_finance', 'org_viewer'];
export const bookingRoles = ['org_admin', 'org_booker'];
export const paymentRoles = ['org_admin', 'org_finance'];

export const inviteRoles = (actorRole) => actorRole === 'super_admin'
  ? Object.keys(roleLabels).filter((role) => role !== 'super_admin')
  : actorRole === 'admin' ? ['station_manager', 'org_admin']
    : actorRole === 'org_admin' ? Object.keys(roleLabels).filter((role) => role.startsWith('org_')) : [];
