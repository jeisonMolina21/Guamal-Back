import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Package } from '../../database/models/Package';
import { UniqueConstraintError } from 'sequelize';
import { isValidIsoDate } from '../../utils/dates';
import { ADMIN_ROLES, isActiveUserRequest, requireRole } from '../../middleware/auth';

export const packagesRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/', {
    schema: {
      tags: ['Packages'],
      summary: 'Get active promotional packages (?all=true requires staff JWT)',
      querystring: z.object({
        all: z.enum(['true', 'false']).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const wantAll = request.query.all === 'true';
      if (wantAll) {
        const isUser = await isActiveUserRequest(request);
        if (!isUser) {
          return reply.code(401).send({ error: 'No autorizado para listar paquetes inactivos.' });
        }
        if (!(ADMIN_ROLES as readonly string[]).includes(request.user.role)) {
          return reply.code(403).send({ error: 'Acceso denegado: solo administradores.' });
        }
        return await Package.findAll({ order: [['createdAt', 'DESC']] });
      }
      return await Package.findAll({
        where: { isActive: true },
        order: [['createdAt', 'DESC']],
      });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to fetch packages' });
    }
  });

  app.get('/:identifier', {
    schema: {
      tags: ['Packages'],
      summary: 'Get active package by slug or ID',
      params: z.object({ identifier: z.string() }),
    },
  }, async (request, reply) => {
    try {
      const { identifier } = request.params;
      const slugNorm = identifier.toLowerCase().trim();
      let pkg = await Package.findOne({ where: { slug: slugNorm } });
      if (!pkg) pkg = await Package.findByPk(identifier);
      if (!pkg) return reply.code(404).send({ error: 'Package not found' });

      if (!pkg.isActive) {
        const isUser = await isActiveUserRequest(request);
        if (!isUser || !(ADMIN_ROLES as readonly string[]).includes(request.user.role)) {
          return reply.code(404).send({ error: 'Package not found' });
        }
      }
      return pkg;
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to fetch package' });
    }
  });

  app.post('/', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Packages'],
      summary: 'Create a new promotional package (Admin only)',
      body: z.object({
        title: z.string().trim().min(3).max(160),
        slug: z.string().trim().min(3).max(120).regex(/^[a-z0-9-]+$/),
        description: z.string().trim().min(1).max(2000),
        discountPercentage: z.number().min(0).max(100).default(0),
        fixedPrice: z.number().positive().optional(),
        minNights: z.number().int().min(1).default(1),
        minGuests: z.number().int().min(1).default(1),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        isActive: z.boolean().default(true),
        bannerImage: z.string().optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { startDate, endDate } = request.body;
      if (startDate && !isValidIsoDate(startDate)) {
        return reply.code(400).send({ error: 'startDate inválida (usa YYYY-MM-DD).' });
      }
      if (endDate && !isValidIsoDate(endDate)) {
        return reply.code(400).send({ error: 'endDate inválida (usa YYYY-MM-DD).' });
      }
      if (startDate && endDate && endDate < startDate) {
        return reply.code(400).send({ error: 'endDate no puede ser anterior a startDate.' });
      }
      const pkg = await Package.create({
        ...request.body,
        slug: request.body.slug.toLowerCase().trim(),
      });
      return reply.code(201).send(pkg);
    } catch (error) {
      if (error instanceof UniqueConstraintError) {
        return reply.code(409).send({ error: 'Ya existe un paquete con ese slug.' });
      }
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to create package' });
    }
  });

  app.put('/:id', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Packages'],
      summary: 'Update a promotional package (Admin only)',
      params: z.object({ id: z.string().min(1) }),
      body: z.object({
        title: z.string().trim().min(3).max(160).optional(),
        description: z.string().trim().max(2000).optional(),
        discountPercentage: z.number().min(0).max(100).optional(),
        fixedPrice: z.number().positive().nullable().optional(),
        minNights: z.number().int().min(1).optional(),
        minGuests: z.number().int().min(1).optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        isActive: z.boolean().optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const pkg = await Package.findByPk(request.params.id);
      if (!pkg) return reply.code(404).send({ error: 'Package not found' });

      const nextStart = request.body.startDate ?? pkg.startDate;
      const nextEnd = request.body.endDate ?? pkg.endDate;
      if (nextStart && !isValidIsoDate(nextStart)) {
        return reply.code(400).send({ error: 'startDate debe tener formato YYYY-MM-DD.' });
      }
      if (nextEnd && !isValidIsoDate(nextEnd)) {
        return reply.code(400).send({ error: 'endDate debe tener formato YYYY-MM-DD.' });
      }
      if (nextStart && nextEnd && nextEnd < nextStart) {
        return reply.code(400).send({ error: 'endDate no puede ser anterior a startDate.' });
      }

      await pkg.update(request.body);
      return { success: true, package: pkg };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to update package' });
    }
  });
};
