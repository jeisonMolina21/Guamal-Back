import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { ALL_USER_ROLES, User, parseAvailableRoles, type UserRole } from '../../database/models/User';
import { ROLE_PRIORITY } from '../../constants';
import { verifyJWT } from '../../middleware/auth';

const roleEnum = z.enum(ALL_USER_ROLES);

function signSessionToken(app: { jwt: { sign: (p: any, o: any) => string } }, user: User, role: UserRole) {
  return app.jwt.sign(
    {
      id: user.id,
      email: user.email,
      name: user.name,
      role,
      purpose: 'session',
      tv: Number(user.tokenVersion ?? 0),
    },
    { expiresIn: '24h' }
  );
}

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/login', {
    config: {
      rateLimit: {
        max: 10,
        timeWindow: '1 minute',
      },
    },
    schema: {
      tags: ['Auth'],
      summary: 'Login user with email and password (supports multi-role selection)',
      body: z.object({
        email: z.string().trim().email(),
        password: z.string().min(6).max(128),
        selectedRole: roleEnum.optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { email, password, selectedRole } = request.body;
      const user = await User.findOne({ where: { email: email.toLowerCase().trim() } });

      // Uniform 401 prevents user enumeration (unknown email vs inactive vs wrong password)
      if (!user || !user.isActive) {
        return reply.code(401).send({
          success: false,
          error: 'Credenciales inválidas. Verifica tu correo y contraseña.',
        });
      }

      const isValid = await bcrypt.compare(password, user.passwordHash);
      if (!isValid) {
        return reply.code(401).send({
          success: false,
          error: 'Credenciales inválidas. Verifica tu correo y contraseña.',
        });
      }

      const availableRoles = parseAvailableRoles(user);

      // If caller already selected a role, validate it strictly against DB availableRoles
      if (selectedRole) {
        if (!availableRoles.includes(selectedRole as UserRole)) {
          return reply.code(403).send({
            success: false,
            error: 'No tienes permisos asignados para el rol seleccionado.',
          });
        }
        user.lastLogin = new Date();
        await user.save();

        const token = signSessionToken(app, user, selectedRole as UserRole);

        return {
          success: true,
          requiresRoleSelection: false,
          token,
          user: {
            id: user.id,
            email: user.email,
            name: user.name,
            role: selectedRole,
            availableRoles,
          },
        };
      }

      // Multi-role profile: issue short-lived selection token (rejected by all normal API routes)
      if (availableRoles.length > 1) {
        const selectionToken = app.jwt.sign(
          {
            id: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            purpose: 'role_select',
            tv: Number(user.tokenVersion ?? 0),
          },
          { expiresIn: '5m' }
        );

        return {
          success: true,
          requiresRoleSelection: true,
          availableRoles,
          selectionToken,
          userPreview: {
            id: user.id,
            email: user.email,
            name: user.name,
          },
        };
      }

      const activeRole = availableRoles[0];
      user.lastLogin = new Date();
      await user.save();

      const token = signSessionToken(app, user, activeRole);

      return {
        success: true,
        requiresRoleSelection: false,
        token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: activeRole,
          availableRoles,
        },
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ success: false, error: 'Error interno del servidor' });
    }
  });

  app.post('/select-role', {
    config: {
      rateLimit: {
        max: 15,
        timeWindow: '1 minute',
      },
    },
    schema: {
      tags: ['Auth'],
      summary: 'Select active role using a login selectionToken or switch role from an active session',
      body: z.object({
        role: roleEnum,
        selectionToken: z.string().min(1).optional(),
        password: z.string().min(1).max(128).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const authHeader = request.headers.authorization;
      const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const rawToken = request.body.selectionToken || bearerToken;

      if (!rawToken) {
        return reply.code(401).send({ success: false, error: 'Token de selección ausente.' });
      }

      let decoded: { id?: string; role?: string; purpose?: string; tv?: number };
      try {
        decoded = app.jwt.verify<{ id?: string; role?: string; purpose?: string; tv?: number }>(rawToken);
      } catch {
        return reply.code(401).send({ success: false, error: 'La sesión de selección expiró. Vuelve a iniciar sesión.' });
      }

      if (!decoded?.id || (decoded.purpose !== 'role_select' && decoded.purpose !== 'session')) {
        return reply.code(401).send({ success: false, error: 'Token inválido para selección de rol.' });
      }

      const user = await User.findByPk(decoded.id, {
        attributes: ['id', 'name', 'email', 'passwordHash', 'role', 'availableRoles', 'isActive', 'tokenVersion'],
      });
      if (!user || !user.isActive) {
        return reply.code(401).send({ success: false, error: 'Cuenta inactiva o no encontrada.' });
      }

      if (Number(decoded.tv ?? 0) !== Number(user.tokenVersion ?? 0)) {
        return reply.code(401).send({ success: false, error: 'La sesión fue revocada. Vuelve a iniciar sesión.' });
      }

      const availableRoles = parseAvailableRoles(user);
      const chosenRole = request.body.role as UserRole;
      if (!availableRoles.includes(chosenRole)) {
        return reply.code(403).send({
          success: false,
          error: `No tienes permisos para ingresar como ${chosenRole}.`,
        });
      }

      // Step-up authentication: elevating from an active lower-role session requires password re-entry
      if (decoded.purpose === 'session') {
        const currentRole = (decoded.role || 'USUARIO') as UserRole;
        const currentRank = ROLE_PRIORITY[currentRole] ?? 0;
        const targetRank = ROLE_PRIORITY[chosenRole] ?? 0;
        if (targetRank > currentRank) {
          if (!request.body.password) {
            return reply.code(403).send({
              success: false,
              code: 'STEP_UP_REQUIRED',
              error: `Confirma tu contraseña para cambiar al rol ${chosenRole}.`,
            });
          }
          const validPwd = await bcrypt.compare(request.body.password, user.passwordHash);
          if (!validPwd) {
            return reply.code(401).send({
              success: false,
              code: 'STEP_UP_INVALID',
              error: 'Contraseña incorrecta. No se cambió el rol.',
            });
          }
        }
      }

      user.lastLogin = new Date();
      await user.save();

      const token = signSessionToken(app, user, chosenRole);

      return {
        success: true,
        token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: chosenRole,
          availableRoles,
        },
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ success: false, error: 'Error interno del servidor' });
    }
  });

  app.post('/register', {
    config: {
      rateLimit: {
        max: 10,
        timeWindow: '1 minute',
      },
    },
    schema: {
      tags: ['Auth'],
      summary: 'Public self-registration for guest accounts (always assigns USUARIO role)',
      body: z.object({
        name: z.string().trim().min(2, 'El nombre debe tener al menos 2 caracteres.').max(120),
        email: z.string().trim().email('Correo electrónico inválido.').max(160),
        password: z.string().min(8, 'La contraseña debe tener al menos 8 caracteres.').max(128),
      }),
    },
  }, async (request, reply) => {
    try {
      const normalizedEmail = request.body.email.toLowerCase().trim();
      const existing = await User.findOne({ where: { email: normalizedEmail }, attributes: ['id'] });
      if (existing) {
        return reply.code(409).send({
          success: false,
          error: 'Ya existe una cuenta registrada con este correo electrónico.',
        });
      }

      const passwordHash = await bcrypt.hash(request.body.password, 10);
      const user = await User.create({
        name: request.body.name.trim(),
        email: normalizedEmail,
        passwordHash,
        role: 'USUARIO',
        availableRoles: JSON.stringify(['USUARIO']),
        isActive: true,
        tokenVersion: 0,
        lastLogin: new Date(),
      });

      const token = signSessionToken(app, user, 'USUARIO');
      return reply.code(201).send({
        success: true,
        token,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: 'USUARIO' as UserRole,
          availableRoles: ['USUARIO'] as UserRole[],
        },
      });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ success: false, error: 'Error al registrar la cuenta.' });
    }
  });

  app.patch('/me', {
    preHandler: [verifyJWT],
    config: {
      rateLimit: {
        max: 15,
        timeWindow: '1 minute',
      },
    },
    schema: {
      tags: ['Auth'],
      summary: 'Update own profile (name, email, or password; email/password requires currentPassword)',
      body: z.object({
        name: z.string().trim().min(2).max(120).optional(),
        email: z.string().trim().email().max(160).optional(),
        currentPassword: z.string().min(1).max(128).optional(),
        newPassword: z.string().min(8, 'La nueva contraseña debe tener al menos 8 caracteres.').max(128).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const user = await User.findByPk(request.user.id);
      if (!user || !user.isActive) {
        return reply.code(401).send({ success: false, error: 'Cuenta inactiva o no encontrada.' });
      }

      const { name, email, currentPassword, newPassword } = request.body;
      const changingEmail = email !== undefined && email.toLowerCase().trim() !== user.email;
      const changingPassword = newPassword !== undefined;

      if (changingEmail || changingPassword) {
        if (!currentPassword) {
          return reply.code(400).send({
            success: false,
            error: 'Ingresa tu contraseña actual para cambiar el correo o la contraseña.',
          });
        }
        const ok = await bcrypt.compare(currentPassword, user.passwordHash);
        if (!ok) {
          return reply.code(401).send({
            success: false,
            error: 'La contraseña actual es incorrecta.',
          });
        }
      }

      if (name !== undefined) user.name = name.trim();
      if (changingEmail && email) {
        const normalizedEmail = email.toLowerCase().trim();
        const conflict = await User.findOne({ where: { email: normalizedEmail }, attributes: ['id'] });
        if (conflict && conflict.id !== user.id) {
          return reply.code(409).send({
            success: false,
            error: 'Ese correo ya está en uso por otra cuenta.',
          });
        }
        user.email = normalizedEmail;
      }
      if (changingPassword && newPassword) {
        user.passwordHash = await bcrypt.hash(newPassword, 10);
      }

      let rotatedToken: string | undefined;
      if (changingEmail || changingPassword) {
        user.tokenVersion = Number(user.tokenVersion ?? 0) + 1;
        await user.save();
        rotatedToken = signSessionToken(app, user, request.user.role as UserRole);
      } else {
        await user.save();
      }

      const availableRoles = parseAvailableRoles(user);
      return {
        success: true,
        ...(rotatedToken ? { token: rotatedToken } : {}),
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: request.user.role,
          availableRoles,
        },
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ success: false, error: 'Error al actualizar el perfil.' });
    }
  });

  app.post('/logout', {
    preHandler: [verifyJWT],
    schema: {
      tags: ['Auth'],
      summary: 'Invalidate all active JWT sessions for the current user',
    },
  }, async (request, reply) => {
    try {
      const user = await User.findByPk(request.user.id);
      if (user) {
        user.tokenVersion = Number(user.tokenVersion ?? 0) + 1;
        await user.save();
      }
      return { success: true };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ success: false, error: 'Error al cerrar sesión.' });
    }
  });

  app.get('/me', {
    preHandler: [verifyJWT],
    schema: {
      tags: ['Auth'],
      summary: 'Get currently authenticated active user and active session role',
    },
  }, async (request, reply) => {
    try {
      const user = await User.findByPk(request.user.id, {
        attributes: ['id', 'name', 'email', 'role', 'availableRoles', 'isActive', 'lastLogin', 'createdAt'],
      });
      if (!user || !user.isActive) {
        return reply.code(401).send({ error: 'No autorizado' });
      }
      const availableRoles = parseAvailableRoles(user);
      return {
        success: true,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: request.user.role,
          availableRoles,
          isActive: user.isActive,
          lastLogin: user.lastLogin,
          createdAt: user.createdAt,
        },
      };
    } catch {
      return reply.code(401).send({ error: 'No autorizado' });
    }
  });
};
