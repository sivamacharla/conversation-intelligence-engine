import { AppError, hasPermission, type Permission } from '@cie/contracts';
import { resolveSession, type PrismaClient, type SessionContext, type SessionPolicy } from '@cie/db';
import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import fp from 'fastify-plugin';

export const SESSION_COOKIE = 'cie_session';
export const CLIENT_HEADER = 'x-cie-client';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

declare module 'fastify' {
  interface FastifyRequest {
    auth: SessionContext | null;
    authVia: 'cookie' | 'bearer' | null;
  }
}

/** Resolves the session from `Authorization: Bearer` or the session cookie. Never throws. */
export const authPlugin = fp<{ prisma: PrismaClient; policy?: SessionPolicy }>(
  (app: FastifyInstance, { prisma, policy }, done) => {
    app.decorateRequest('auth', null);
    app.decorateRequest('authVia', null);
    app.addHook('onRequest', async (request) => {
      const header = request.headers.authorization;
      let token: string | undefined;
      let via: 'cookie' | 'bearer' | null = null;
      if (header?.startsWith('Bearer ')) {
        token = header.slice('Bearer '.length).trim();
        via = 'bearer';
      } else if (request.cookies[SESSION_COOKIE]) {
        token = request.cookies[SESSION_COOKIE];
        via = 'cookie';
      }
      if (!token) return;
      const session = await resolveSession(prisma, token, policy);
      if (session) {
        request.auth = session;
        request.authVia = via;
      }
    });
    done();
  },
  { name: 'cie-auth' },
);

function check(request: FastifyRequest, permission?: Permission): SessionContext {
  const auth = request.auth;
  if (!auth) throw new AppError('unauthenticated', 'Sign in to continue.');
  // A cross-site form can carry the cookie but cannot set a custom header.
  if (request.authVia === 'cookie' && !SAFE_METHODS.has(request.method) && request.headers[CLIENT_HEADER] !== 'web') {
    throw new AppError('csrf_header_missing', `Cookie-authenticated requests must send the ${CLIENT_HEADER} header.`);
  }
  if (permission && !hasPermission(auth.role, permission)) {
    throw new AppError('forbidden', 'Your role does not allow this action.');
  }
  return auth;
}

function guard(permission?: Permission): preHandlerHookHandler {
  return (request, _reply, done) => {
    try {
      check(request, permission);
      done();
    } catch (error) {
      done(error as Error);
    }
  };
}

export const requireAuth = guard();

export function requirePermission(permission: Permission): preHandlerHookHandler {
  return guard(permission);
}

/** For handlers behind a guard: returns the session or fails loudly if the guard was forgotten. */
export function sessionOf(request: FastifyRequest): SessionContext {
  if (!request.auth) throw new AppError('unauthenticated', 'Sign in to continue.');
  return request.auth;
}
