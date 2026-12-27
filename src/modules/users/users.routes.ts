import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import {
  ALL_USER_ROLES,
  User,
  normalizeRoleList,
  parseAvailableRoles,
  type UserRole,
} from '../../database/models/User';
import { ADMIN_ROLES, requireRole } from '../../middleware/auth';

const roleEnum = z.enum(ALL_USER_ROLES);

function sanitizeUser(u: User) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    availableRoles: parseAvailableRoles(u),
    isActive: u.isActive,
    lastLogin: u.lastLogin,
    createdAt: u.createdAt,
  };
}

function resolveRequestedRoles(primaryRole?: UserRole, rawList?: UserRole[]): UserRole[] {
  const combined = rawList && rawList.length > 0 ? rawList : primaryRole ? [primaryRole] : ['RECEPCIONISTA'];
  const normalized = normalizeRoleList(combined);
  return normalized.length > 0 ? normalized : ['RECEPCIONISTA'];
}

export const usersRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Users'],
      summary: 'Get all users and staff',
    },
  }, async (request, reply) => {
    try {
      const users = await User.findAll({
        attributes: ['id', 'name', 'email', 'role', 'availableRoles', 'isActive', 'lastLogin', 'createdAt'],
        order: [['createdAt', 'DESC']],
      });
      return users.map(sanitizeUser);
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to fetch users' });
    }
  });

  app.post('/', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Users'],
      summary: 'Create a new user/staff member (supports multiple roles)',
      body: z.object({
        name: z.string().trim().min(2, 'El nombre debe tener al menos 2 caracteres.'),
        email: z.string().trim().email('Correo electrónico inválido.'),
        password: z.string().min(8, 'La contraseña debe tener al menos 8 caracteres.'),
        role: roleEnum.optional(),
        availableRoles: z.array(roleEnum).min(1).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { name, email, password, role, availableRoles } = request.body;
      const roles = resolveRequestedRoles(role as UserRole | undefined, availableRoles as UserRole[] | undefined);
      const primaryRole = roles[0];

      // Prevent privilege escalation: only SUPERADMIN can create or grant SUPERADMIN
      if (roles.includes('SUPERADMIN') && request.user.role !== 'SUPERADMIN') {
        return reply.code(403).send({ error: 'Solo un Superadmin puede crear cuentas con rol Superadmin.' });
      }

      const normalizedEmail = email.toLowerCase().trim();
      const existing = await User.findOne({ where: { email: normalizedEmail } });
      if (existing) {
        return reply.code(409).send({ error: 'Ya existe un usuario con este correo electrónico.' });
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const newUser = await User.create({
        name: name.trim(),
        email: normalizedEmail,
        passwordHash,
        role: primaryRole,
        availableRoles: JSON.stringify(roles),
        isActive: true,
      });

      return reply.code(201).send({
        success: true,
        user: sanitizeUser(newUser),
      });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to create user' });
    }
  });

  app.put('/:id', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Users'],
      summary: 'Update user profile (name, email, roles, optional password reset)',
      params: z.object({ id: z.string().min(1) }),
      body: z.object({
        name: z.string().trim().min(2).optional(),
        email: z.string().trim().email().optional(),
        password: z.string().min(8).optional(),
        role: roleEnum.optional(),
        availableRoles: z.array(roleEnum).min(1).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params;
      const { name, email, password, role, availableRoles } = request.body;

      const user = await User.findByPk(id);
      if (!user) return reply.code(404).send({ error: 'Usuario no encontrado' });

      const currentRoles = parseAvailableRoles(user);
      if (currentRoles.includes('SUPERADMIN') && request.user.role !== 'SUPERADMIN') {
        return reply.code(403).send({ error: 'Solo un Superadmin puede modificar a otro Superadmin.' });
      }

      if (email !== undefined) {
        const normalizedEmail = email.toLowerCase().trim();
        if (normalizedEmail !== user.email) {
          const conflict = await User.findOne({ where: { email: normalizedEmail } });
          if (conflict) {
            return reply.code(409).send({ error: 'Ya existe otro usuario con este correo electrónico.' });
          }
          user.email = normalizedEmail;
        }
      }

      if (name !== undefined) {
        user.name = name.trim();
      }

      if (role !== undefined || availableRoles !== undefined) {
        const nextRoles = resolveRequestedRoles(
          role as UserRole | undefined,
          availableRoles as UserRole[] | undefined
        );
        if (nextRoles.includes('SUPERADMIN') && request.user.role !== 'SUPERADMIN') {
          return reply.code(403).send({ error: 'Solo un Superadmin puede asignar el rol de Superadmin.' });
        }
        if (user.id === request.user.id && !nextRoles.includes(request.user.role as UserRole)) {
          return reply.code(400).send({ error: 'No puedes quitarte el rol con el que estás conectado actualmente.' });
        }
        user.role = nextRoles[0];
        user.availableRoles = JSON.stringify(nextRoles);
      }

      if (password !== undefined) {
        user.passwordHash = await bcrypt.hash(password, 10);
      }

      await user.save();
      return { success: true, message: 'Usuario actualizado correctamente.', user: sanitizeUser(user) };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to update user' });
    }
  });

  app.put('/:id/role', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Users'],
      summary: 'Update user role(s)',
      params: z.object({ id: z.string().min(1) }),
      body: z.object({
        role: roleEnum.optional(),
        availableRoles: z.array(roleEnum).min(1).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params;
      const { role, availableRoles } = request.body;

      if (!role && (!availableRoles || availableRoles.length === 0)) {
        return reply.code(400).send({ error: 'Debes indicar al menos un rol.' });
      }

      const user = await User.findByPk(id);
      if (!user) return reply.code(404).send({ error: 'Usuario no encontrado' });

      const currentRoles = parseAvailableRoles(user);
      if (currentRoles.includes('SUPERADMIN') && request.user.role !== 'SUPERADMIN') {
        return reply.code(403).send({ error: 'Solo un Superadmin puede modificar a otro Superadmin.' });
      }

      const nextRoles = resolveRequestedRoles(
        role as UserRole | undefined,
        availableRoles as UserRole[] | undefined
      );
      if (nextRoles.includes('SUPERADMIN') && request.user.role !== 'SUPERADMIN') {
        return reply.code(403).send({ error: 'Solo un Superadmin puede asignar el rol de Superadmin.' });
      }
      if (user.id === request.user.id && !nextRoles.includes(request.user.role as UserRole)) {
        return reply.code(400).send({ error: 'No puedes quitarte el rol con el que estás conectado actualmente.' });
      }

      user.role = nextRoles[0];
      user.availableRoles = JSON.stringify(nextRoles);
      await user.save();

      return {
        success: true,
        message: `Roles actualizados: ${nextRoles.join(', ')}`,
        user: sanitizeUser(user),
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to update user role' });
    }
  });

  app.put('/:id/status', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Users'],
      summary: 'Activate or deactivate user',
      params: z.object({ id: z.string().min(1) }),
      body: z.object({
        isActive: z.boolean(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params;
      const { isActive } = request.body;

      const user = await User.findByPk(id);
      if (!user) return reply.code(404).send({ error: 'Usuario no encontrado' });

      if (user.id === request.user.id) {
        return reply.code(400).send({ error: 'No puedes desactivar tu propia cuenta.' });
      }
      if (parseAvailableRoles(user).includes('SUPERADMIN') && request.user.role !== 'SUPERADMIN') {
        return reply.code(403).send({ error: 'Solo un Superadmin puede modificar el estado de un Superadmin.' });
      }

      user.isActive = isActive;
      await user.save();

      return {
        success: true,
        message: `Estado actualizado a ${isActive ? 'Activo' : 'Inactivo'}`,
        user: sanitizeUser(user),
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to update user status' });
    }
  });

  app.delete('/:id', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Users'],
      summary: 'Delete user',
      params: z.object({ id: z.string().min(1) }),
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params;
      const user = await User.findByPk(id);
      if (!user) return reply.code(404).send({ error: 'Usuario no encontrado' });

      if (user.id === request.user.id) {
        return reply.code(400).send({ error: 'No puedes eliminar tu propia cuenta.' });
      }
      if (parseAvailableRoles(user).includes('SUPERADMIN') && request.user.role !== 'SUPERADMIN') {
        return reply.code(403).send({ error: 'Solo un Superadmin puede eliminar a un Superadmin.' });
      }

      await user.destroy();
      return { success: true, message: 'Usuario eliminado exitosamente' };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to delete user' });
    }
  });
};
