import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { ALL_USER_ROLES, User, parseAvailableRoles, type UserRole } from '../../database/models/User';
import { verifyJWT } from '../../middleware/auth';

const roleEnum = z.enum(ALL_USER_ROLES);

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
        password: z.string().min(6),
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

        const token = app.jwt.sign(
          {
            id: user.id,
            email: user.email,
            name: user.name,
            role: selectedRole,
            purpose: 'session',
          },
          { expiresIn: '24h' }
        );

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

      const token = app.jwt.sign(
        {
          id: user.id,
          email: user.email,
          name: user.name,
          role: activeRole,
          purpose: 'session',
        },
        { expiresIn: '24h' }
      );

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

      let decoded: { id?: string; purpose?: string };
      try {
        decoded = app.jwt.verify<{ id?: string; purpose?: string }>(rawToken);
      } catch {
        return reply.code(401).send({ success: false, error: 'La sesión de selección expiró. Vuelve a iniciar sesión.' });
      }

      if (!decoded?.id || (decoded.purpose && decoded.purpose !== 'role_select' && decoded.purpose !== 'session')) {
        return reply.code(401).send({ success: false, error: 'Token inválido para selección de rol.' });
      }

      const user = await User.findByPk(decoded.id, {
        attributes: ['id', 'name', 'email', 'role', 'availableRoles', 'isActive'],
      });
      if (!user || !user.isActive) {
        return reply.code(401).send({ success: false, error: 'Cuenta inactiva o no encontrada.' });
      }

      const availableRoles = parseAvailableRoles(user);
      const chosenRole = request.body.role as UserRole;
      if (!availableRoles.includes(chosenRole)) {
        return reply.code(403).send({
          success: false,
          error: `No tienes permisos para ingresar como ${chosenRole}.`,
        });
      }

      user.lastLogin = new Date();
      await user.save();

      const token = app.jwt.sign(
        {
          id: user.id,
          email: user.email,
          name: user.name,
          role: chosenRole,
          purpose: 'session',
        },
        { expiresIn: '24h' }
      );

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
