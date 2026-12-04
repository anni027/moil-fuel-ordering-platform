import type { FastifyRequest } from 'fastify';
import type { AuditContext, Actor } from './access.js';

export class Problem extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfter?: number,
      readonly meta?: Record<string, unknown>) {
    super(message);
  }
}

export const denied = () => new Problem(403, 'FORBIDDEN', 'You are not allowed to perform this action.');
export const missing = () => new Problem(404, 'NOT_FOUND', 'The resource was not found.');
export const authRequired = () => new Problem(401, 'AUTH_REQUIRED', 'Sign in to continue.');

export function context(req: FastifyRequest, actor?: Actor): AuditContext {
  return { actor, requestId: req.id, ip: req.ip, userAgent: req.headers['user-agent']?.slice(0, 512) };
}

export function objectSchema(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const text = (maxLength: number, minLength = 1) => ({ type: 'string', minLength, maxLength });
export const uuid = { type: 'string', pattern: '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' };
