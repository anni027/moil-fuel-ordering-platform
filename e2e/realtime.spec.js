import { expect, test } from '@playwright/test';
import { freshCode, persist, provision } from './harness.mjs';

const REFRESH_BUDGET_MS = 45_000;

function lusakaLocal(value) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lusaka', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(value);
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

function windowFor(offsetHours) {
  const start = new Date(Date.now() + offsetHours * 3_600_000);
  return { start: lusakaLocal(start), end: lusakaLocal(new Date(start.getTime() + 3_600_000)) };
}

async function signIn(page, account, roleLabel) {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await page.getByLabel('Email or phone number').fill(account.identifier);
  await page.getByLabel('Password').fill(account.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  const verifyHeading = page.getByRole('heading', { name: 'Verify your sign-in' });
  const signedIn = page.getByRole('button', { name: 'Sign out' });
  await expect(verifyHeading.or(signedIn)).toBeVisible({ timeout: 30_000 });
  if (await verifyHeading.isVisible()) {
    await page.getByLabel('Authenticator code').fill(await freshCode(account));
    await page.getByRole('button', { name: 'Verify code' }).click();
    await expect(signedIn).toBeVisible({ timeout: 30_000 });
  }
  await expect(page.getByText(roleLabel, { exact: true })).toBeVisible();
}

async function bookTicket(page, station, volumeLitres, vehicleRef) {
  const { start, end } = windowFor(2);
  await page.getByLabel('Station and fuel').selectOption({
    label: `${station.name} (${station.code}) — Diesel`,
  });
  await page.getByLabel('Volume (litres)').fill(String(volumeLitres));
  await page.getByLabel('Vehicle registration').fill(vehicleRef);
  await page.getByLabel('Driver name').fill('E2E Driver');
  await page.getByLabel('Driver number').fill('SYN-ID-123');
  await page.getByLabel('Driver licence').fill('SYN-LIC-456');
  await page.getByLabel('Collection window starts').fill(start);
  await page.getByLabel('Collection window ends').fill(end);

  await page.getByRole('button', { name: 'Preview booking' }).click();
  const confirm = page.getByRole('button', { name: 'Confirm booking' });
  await expect(confirm).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('heading', { name: 'Booking quote' })).toBeVisible();

  const createdAt = Date.now();
  await confirm.click();
  const receipt = page.getByRole('status').filter({ hasText: 'Booking confirmed:' });
  await expect(receipt).toBeVisible({ timeout: 30_000 });
  const ticketNo = (await receipt.locator('strong').innerText()).trim();
  expect(ticketNo).toMatch(/^TKT-/);
  // Resolve the ticket id so the audit assertion can look for this booking's own
  // entity instead of a row-count delta (counts race the baseline snapshot).
  const list = await page.request.get('/api/v1/tickets');
  const rows = (await list.json()).data ?? [];
  const ticketId = rows.find((row) => row.ticketNo === ticketNo)?.id;
  return { ticketNo, createdAt, ticketId };
}

test.describe.configure({ mode: 'serial' });
test.setTimeout(300_000);

test('customer bookings reach the station queue and admin audit log without a manual refresh', async ({ browser }) => {
  const site = await provision();
  const baseURL = site.baseUrl;
  // Each role gets its own context: cookies are shared inside a context, so
  // signing the second role in on a shared context would land on the first
  // role's session instead of the sign-in screen.
  const contexts = [];
  const signInAs = async (account, roleLabel) => {
    const context = await browser.newContext({ baseURL });
    contexts.push(context);
    const page = await context.newPage();
    await signIn(page, account, roleLabel);
    return page;
  };

  try {
    const adminPage = await signInAs(site.owner, 'Super Admin');
    const orgPage = await signInAs(site.orgAdmin, 'Organisation Admin');
    const stationPage = await signInAs(site.stationManager, 'Station Manager');

    // Admin: the audit log is a view inside the dashboard's Ledger panel.
    const auditCard = adminPage.locator('section.dash-panel').filter({
      has: adminPage.getByRole('tab', { name: 'Audit log', exact: true }),
    });
    await adminPage.getByRole('tab', { name: 'Audit log', exact: true }).click();
    await expect(auditCard).toBeVisible();
    await expect(auditCard.getByText(/Checks for updates every 30 seconds/)).toBeVisible();

    // Station manager: select the assigned station and wait for the live queue.
    await expect(stationPage.getByRole('heading', { name: 'Assigned stations' })).toBeVisible();
    const stationSelect = stationPage.getByLabel('Station');
    await expect(stationSelect).toBeEnabled({ timeout: 20_000 });
    await stationSelect.selectOption({ label: `${site.station.name} (${site.station.code}) — Lusaka` });
    await expect(stationPage.getByRole('heading', { name: 'Station queue' })).toBeVisible();
    await expect(stationPage.getByText(/Checks for updates every 30 seconds/)).toBeVisible();

    // Remount the dashboard so its 30-second window starts at booking time.
    await adminPage.getByRole('button', { name: 'Controls', exact: true }).click();
    await adminPage.getByRole('button', { name: 'Realtime overview', exact: true }).click();
    await adminPage.getByRole('tab', { name: 'Audit log', exact: true }).click();
    await expect(auditCard.getByText(/Loading audit events/)).toHaveCount(0, { timeout: 20_000 });

    // 1) Customer books in the browser, with no reload on the other two screens.
    const first = await bookTicket(orgPage, site.station, 500, 'E2E-1001');
    // The dashboard only keeps polling for 60s after the last real interaction, so an
    // attentive watcher (a harmless wheel) keeps the window open while the poll budget runs.
    await adminPage.mouse.wheel(0, 1);

    await expect(stationPage.getByText(first.ticketNo, { exact: true })).toBeVisible({ timeout: REFRESH_BUDGET_MS });
    const stationLatencyMs = Date.now() - first.createdAt;

    // Poll for this booking's own audit entity (shown truncated in the table), not a
    // row-count delta: a count baseline races the booking commit on a slow server.
    expect(first.ticketId, 'first ticket id resolved').toBeTruthy();
    await expect.poll(
      () => auditCard.getByText(`${first.ticketId.slice(0, 8)}…`).count(),
      { timeout: REFRESH_BUDGET_MS, intervals: [500, 1_000, 2_000] },
    ).toBeGreaterThan(0);
    const adminLatencyMs = Date.now() - first.createdAt;

    console.log(`[realtime] first booking ${first.ticketNo}: station queue ${stationLatencyMs} ms, admin audit ${adminLatencyMs} ms`);

    // 2) A second booking proves the screens keep polling, not just one reload.
    await orgPage.getByRole('button', { name: /Done/ }).click();
    await stationPage.getByRole('button', { name: 'Station day', exact: true }).click();
    await adminPage.getByRole('button', { name: 'Controls', exact: true }).click();
    await adminPage.getByRole('button', { name: 'Realtime overview', exact: true }).click();
    await adminPage.getByRole('tab', { name: 'Audit log', exact: true }).click();
    await expect(auditCard.getByText(/Loading audit events/)).toHaveCount(0, { timeout: 20_000 });

    const second = await bookTicket(orgPage, site.station, 250, 'E2E-1002');
    expect(second.ticketNo).not.toBe(first.ticketNo);
    await adminPage.mouse.wheel(0, 1);

    await expect(stationPage.getByText(second.ticketNo, { exact: true })).toBeVisible({ timeout: REFRESH_BUDGET_MS });
    const secondStationLatencyMs = Date.now() - second.createdAt;

    expect(second.ticketId, 'second ticket id resolved').toBeTruthy();
    await expect.poll(
      () => auditCard.getByText(`${second.ticketId.slice(0, 8)}…`).count(),
      { timeout: REFRESH_BUDGET_MS, intervals: [500, 1_000, 2_000] },
    ).toBeGreaterThan(0);
    const secondAdminLatencyMs = Date.now() - second.createdAt;

    console.log(`[realtime] second booking ${second.ticketNo}: station queue ${secondStationLatencyMs} ms, admin audit ${secondAdminLatencyMs} ms`);

    expect(stationLatencyMs).toBeLessThan(REFRESH_BUDGET_MS);
    expect(adminLatencyMs).toBeLessThan(REFRESH_BUDGET_MS);
    expect(secondStationLatencyMs).toBeLessThan(REFRESH_BUDGET_MS);
    expect(secondAdminLatencyMs).toBeLessThan(REFRESH_BUDGET_MS);

    // The service worker must not be registered on the platform portal.
    const registrations = await adminPage.evaluate(() => navigator.serviceWorker.getRegistrations());
    expect(registrations).toHaveLength(0);
  } finally {
    persist(site.state);
    for (const context of contexts) await context.close();
  }
});
