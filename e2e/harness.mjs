// Shared helpers for the live staging browser test.
//
// Everything here is synthetic staging scaffolding: it signs in with real MFA
// codes, creates one organisation/station/rate, and invites three real accounts
// through the deployed API. It never touches the owner demo or production data.
import { createHmac } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const DEFAULT_BASE_URL = 'https://frontend-production-25159472.up.railway.app';
export const statePath = resolve('.qa/e2e-state.json');

const ORG = { legalName: 'E2E Fuels Ltd', tpin: '9999999991', sector: 'Logistics', province: 'Lusaka', email: 'ops@example.test', phone: '+260971234567' };
const STATION = { code: 'E2E-01', name: 'E2E Lusaka Depot', province: 'Lusaka' };
const RATE = { product: 'DIESEL', unitPriceCents: 150, vatBp: 0, vatMode: 'inclusive' };
const CREDIT = { moneyCents: 50_000_000, volumeMl: 50_000_000, reason: 'Automated staging browser test credit' };

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function base32Decode(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let buffer = 0;
  const bytes = [];
  for (const char of value.replace(/=+$/, '').toUpperCase()) {
    const index = alphabet.indexOf(char);
    if (index === -1) throw new Error('The authenticator secret is not valid base32.');
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function totp(secret, step = Math.floor(Date.now() / 30_000)) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
}

// The API rejects a TOTP step that was already used for that account. Wait for
// the next 30-second window instead of reusing a code.
export async function freshCode(account) {
  let step = Math.floor(Date.now() / 30_000);
  while (step <= Number(account.lastStep ?? 0)) {
    await sleep(750);
    step = Math.floor(Date.now() / 30_000);
  }
  account.lastStep = step;
  return totp(account.secret, step);
}

export function secretFromOtpUri(uri) {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error('The invitation did not return a usable authenticator setup link.');
  }
  const secret = parsed.searchParams.get('secret');
  if (parsed.protocol !== 'otpauth:' || parsed.hostname !== 'totp' || !/^[A-Z2-7]+$/.test(secret ?? '')) {
    throw new Error('The invitation did not return a usable authenticator secret.');
  }
  return secret;
}

export class Api {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.cookies = new Map();
  }

  async call(path, { method = 'GET', body, headers: extra } = {}) {
    const headers = { accept: 'application/json', ...extra };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method !== 'GET' && method !== 'HEAD') {
      headers.origin = this.baseUrl;
      headers['x-requested-with'] = 'moil';
    }
    if (this.cookies.size) {
      headers.cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    }
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      cache: 'no-store',
    });
    for (const cookie of response.headers.getSetCookie?.() ?? []) {
      const pair = cookie.split(';', 1)[0];
      const split = pair.indexOf('=');
      if (split > 0) this.cookies.set(pair.slice(0, split), pair.slice(split + 1));
    }
    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw new ApiError(`The staging API returned a non-JSON response for ${path}.`, response.status, null);
      }
    }
    if (!response.ok) {
      throw new ApiError(payload?.detail ?? `The staging API failed with status ${response.status}.`,
        response.status, payload?.code ?? null);
    }
    return payload && typeof payload === 'object' && Object.hasOwn(payload, 'data') ? payload.data : payload;
  }

  get(path) {
    return this.call(path);
  }

  post(path, body) {
    return this.call(path, { method: 'POST', body });
  }
}

export async function signIn(api, account) {
  const result = await api.post('/api/v1/auth/login', {
    identifier: account.identifier,
    password: account.password,
  });
  if (result?.step === 'done') return;
  if (result?.step !== 'mfa_verify') throw new Error(`Unexpected sign-in step for ${account.identifier}.`);
  if (!account.secret) {
    throw new Error(`No authenticator secret is stored for ${account.identifier}. Delete .qa/e2e-state.json and re-provision.`);
  }
  const code = await freshCode(account);
  await api.post('/api/v1/auth/mfa/verify', { code });
}

async function activateInvitation(api, token, account, password) {
  const prepared = await api.post('/api/v1/auth/invitations/prepare', { token });
  if (prepared?.mfaRequired === false) {
    await api.post('/api/v1/auth/invitations/accept', { token, password });
    return;
  }
  account.secret = secretFromOtpUri(prepared?.otpAuthUri);
  account.lastStep = 0;
  const code = await freshCode(account);
  await api.post('/api/v1/auth/invitations/accept', { token, password, code });
}

function readState() {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

function saveState(state) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

async function ensureOwner(api, state, password) {
  const owner = state.accounts.owner ?? {
    identifier: process.env.MOIL_E2E_OWNER ?? 'staging-owner@example.test',
    name: 'Staging Owner',
    role: 'super_admin',
  };
  owner.password = owner.password ?? process.env.MOIL_E2E_OWNER_PASSWORD ?? password;
  state.accounts.owner = owner;

  if (owner.password) {
    try {
      await signIn(api, owner);
      saveState(state);
      return owner;
    } catch (error) {
      if (error.code !== 'INVALID_CREDENTIALS') throw error;
    }
  }
  const token = process.env.MOIL_E2E_OWNER_TOKEN;
  if (!token) {
    throw new Error('Owner sign-in failed and MOIL_E2E_OWNER_TOKEN is not set. Provide a current Super Admin invitation token.');
  }
  owner.password = password;
  await activateInvitation(api, token, owner, password);
  saveState(state);
  await signIn(api, owner);
  saveState(state);
  return owner;
}

async function findOrCreateOrg(api, state) {
  // List routes return { data: [...], page }, and Api.call already unwraps the
  // top-level envelope, so the value here is the row array itself.
  const listed = await api.get('/api/v1/organisations');
  let org = listed?.find((row) => row.legalName === ORG.legalName);
  if (!org) {
    try {
      org = await api.post('/api/v1/organisations', ORG);
    } catch (error) {
      if (error.code !== 'CONFLICT') throw error;
      const again = await api.get('/api/v1/organisations');
      org = again?.find((row) => row.legalName === ORG.legalName);
    }
  }
  if (!org?.id) throw new Error('The staging organisation could not be created.');
  state.orgId = org.id;
  return org;
}

async function findOrCreateStation(api, state) {
  const listed = await api.get('/api/v1/stations');
  let station = listed?.find((row) => row.code === STATION.code);
  if (!station) {
    try {
      station = await api.post('/api/v1/stations', STATION);
    } catch (error) {
      if (error.code !== 'CONFLICT') throw error;
      const again = await api.get('/api/v1/stations');
      station = again?.find((row) => row.code === STATION.code);
    }
  }
  if (!station?.id) throw new Error('The staging station could not be created.');
  state.stationId = station.id;
  return station;
}

async function ensureRate(api, state, station) {
  const rates = await api.get('/api/v1/rates');
  let rate = rates?.find((row) => row.stationId === station.id && row.product === RATE.product);
  if (!rate) rate = await api.post('/api/v1/rates', { stationId: station.id, ...RATE });
  if (!rate?.id) throw new Error('The staging fuel rate could not be published.');
  state.rateId = rate.id;
  return rate;
}

async function ensureCredit(api, state, org) {
  const position = await api.get(`/api/v1/credit/${org.id}`);
  if (Number(position?.limitCents ?? 0) < CREDIT.moneyCents) {
    await api.post(`/api/v1/credit/${org.id}/limit`, CREDIT);
  }
}

async function ensureMember(adminApi, state, key, { identifier, name, role, extra }) {
  const password = state.accounts[key]?.password ?? process.env.MOIL_E2E_PASSWORD;
  if (!password) throw new Error('MOIL_E2E_PASSWORD is required to create the staging test accounts.');
  const account = state.accounts[key] ?? { identifier, name, password };
  account.password = password;
  account.name = name;

  // Each account needs its own cookie jar. Sharing the admin's Api instance
  // would replace the Super Admin session with the member's session, and then
  // the follow-up /users and password-reset calls would run with the wrong role.
  const memberApi = () => new Api(adminApi.baseUrl);

  const users = await adminApi.get('/api/v1/users');
  let user = users?.find((row) => row.identifier === account.identifier);
  if (!user) {
    const invitation = await adminApi.post('/api/v1/users', { identifier: account.identifier, name, role, ...extra });
    account.userId = invitation.id;
    state.accounts[key] = account;
    saveState(state);
    await activateInvitation(memberApi(), invitation.activationToken, account, password);
    saveState(state);
    return account;
  }

  account.userId = user.id;
  if (user.status === 'invited') {
    const renewed = await adminApi.post(`/api/v1/users/${user.id}/invitations`);
    state.accounts[key] = account;
    saveState(state);
    await activateInvitation(memberApi(), renewed.activationToken, account, password);
    saveState(state);
    return account;
  }
  if (user.status !== 'active') throw new Error(`${account.identifier} is ${user.status}; reactivate it before running the browser test.`);

  state.accounts[key] = account;
  saveState(state);
  try {
    await signIn(memberApi(), account);
  } catch (error) {
    if (error.code !== 'INVALID_CREDENTIALS') throw error;
    if (!account.secret) {
      throw new Error(`The password for ${account.identifier} is unknown and no authenticator secret is stored.`);
    }
    const reset = await adminApi.post(`/api/v1/users/${user.id}/password-reset`);
    const code = await freshCode(account);
    await memberApi().post('/api/v1/auth/password-reset/complete', { token: reset.resetToken, password, code });
    saveState(state);
    await signIn(memberApi(), account);
  }
  saveState(state);
  return account;
}

// Idempotent: safe to run before every browser run. It reuses the stored
// synthetic accounts and only creates records that are missing.
export async function provision() {
  const baseUrl = (process.env.MOIL_E2E_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const password = process.env.MOIL_E2E_PASSWORD ?? readState()?.accounts?.owner?.password;
  const state = readState() ?? { accounts: {} };
  state.baseUrl = baseUrl;
  state.accounts ??= {};

  const api = new Api(baseUrl);
  const owner = await ensureOwner(api, state, password);
  const org = await findOrCreateOrg(api, state);
  const station = await findOrCreateStation(api, state);
  const rate = await ensureRate(api, state, station);
  await ensureCredit(api, state, org);
  saveState(state);

  const stationManager = await ensureMember(api, state, 'stationManager', {
    identifier: 'e2e.station@example.test',
    name: 'E2E Station Manager',
    role: 'station_manager',
    extra: { stationIds: [station.id] },
  });
  const orgAdmin = await ensureMember(api, state, 'orgAdmin', {
    identifier: 'e2e.orgadmin@example.test',
    name: 'E2E Organisation Admin',
    role: 'org_admin',
    extra: { orgId: org.id },
  });

  saveState(state);
  return { baseUrl, state, owner, stationManager, orgAdmin, org, station, rate };
}

export function persist(state) {
  saveState(state);
}
