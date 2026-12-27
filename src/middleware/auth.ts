import { FastifyRequest, FastifyReply } from 'fastify';
import { User, parseAvailableRoles, type UserRole } from '../database/models/User';
import { ADMIN_ROLES, STAFF_ROLES } from '../constants';

export { STAFF_ROLES, ADMIN_ROLES };

async function verifyActiveUser(request: FastifyRequest): Promise<User | null> {
  await request.jwtVerify();
  const payload = request.user as { id?: string; role?: string; purpose?: string; tv?: number };
  if (!payload?.id) return null;

  // Strict allowlist: only normal session tokens are accepted on API endpoints
  if (payload.purpose !== 'session') return null;

  const user = await User.findByPk(payload.id, {
    attributes: ['id', 'role', 'availableRoles', 'email', 'name', 'isActive', 'tokenVersion'],
  });
  if (!user || !user.isActive) return null;

  // Reject tokens revoked by logout, password/email change, or role modification
  if (Number(payload.tv ?? 0) !== Number(user.tokenVersion ?? 0)) {
    return null;
  }

  const availableRoles = parseAvailableRoles(user);
  const claimedRole = payload.role as UserRole | undefined;

  // Allow active session role only if still granted in DB availableRoles (prevents spoofing & enforces revoked roles)
  if (!claimedRole || !availableRoles.includes(claimedRole)) {
    return null;
  }

  request.user = {
    id: user.id,
    role: claimedRole,
    availableRoles,
    email: user.email,
    name: user.name,
  };
  return user;
}

export async function verifyJWT(request: FastifyRequest, reply: FastifyReply) {
  try {
    const user = await verifyActiveUser(request);
    if (!user) {
      return reply.status(401).send({ error: 'No autorizado: sesión inválida o cuenta inactiva.' });
    }
  } catch {
    return reply.status(401).send({ error: 'No autorizado: token inválido o ausente.' });
  }
}

export function requireRole(allowedRoles: readonly string[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const user = await verifyActiveUser(request);
      if (!user) {
        return reply.status(401).send({ error: 'No autorizado: sesión inválida o cuenta inactiva.' });
      }
      if (!allowedRoles.includes(request.user.role)) {
        return reply.status(403).send({ error: 'Acceso denegado: permisos insuficientes.' });
      }
    } catch {
      return reply.status(401).send({ error: 'No autorizado: token inválido o ausente.' });
    }
  };
}

/**
 * Silently checks whether the incoming request carries a valid active JWT (any role, incl. USUARIO).
 * Populates request.user when valid; returns false without sending a response otherwise.
 */
export async function isActiveUserRequest(request: FastifyRequest): Promise<boolean> {
  const auth = request.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return false;
  try {
    const user = await verifyActiveUser(request);
    return Boolean(user);
  } catch {
    return false;
  }
}

/**
 * Silently checks whether the incoming request carries a valid active staff JWT.
 * Used on dual-mode endpoints (e.g. GET /properties?all=true, GET /reservations/:code).
 */
export async function isActiveStaffRequest(request: FastifyRequest): Promise<boolean> {
  const ok = await isActiveUserRequest(request);
  return ok && (STAFF_ROLES as readonly string[]).includes(request.user.role);
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: {
      id: string;
      role: string;
      email: string;
      name?: string;
      purpose?: 'session' | 'role_select';
      tv?: number;
    };
    user: {
      id: string;
      role: string;
      availableRoles?: UserRole[];
      email: string;
      name?: string;
      purpose?: 'session' | 'role_select';
      tv?: number;
    };
  }
}
