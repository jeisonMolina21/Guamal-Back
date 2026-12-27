import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Guest } from '../../database/models/Guest';
import { Reservation } from '../../database/models/Reservation';
import { ADMIN_ROLES, requireRole, STAFF_ROLES } from '../../middleware/auth';

export const guestsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Guests'],
      summary: 'Get all guests with their reservations',
    },
  }, async (request, reply) => {
    try {
      return await Guest.findAll({
        include: [{ model: Reservation }],
        order: [['createdAt', 'DESC']],
      });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });

  app.get('/:id', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Guests'],
      summary: 'Get guest by ID',
      params: z.object({ id: z.string().min(1) }),
    },
  }, async (request, reply) => {
    try {
      const guest = await Guest.findByPk(request.params.id, {
        include: [{ model: Reservation }],
      });
      if (!guest) return reply.code(404).send({ error: 'Guest not found' });
      return guest;
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });

  app.post('/', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Guests'],
      summary: 'Create a new guest manually',
      body: z.object({
        fullName: z.string().trim().min(2),
        phone: z.string().trim().min(7),
        email: z.string().trim().email().optional().or(z.literal('')),
        documentType: z.string().optional().default('CC'),
        documentId: z.string().optional(),
        cityOrigin: z.string().optional(),
        notes: z.string().optional(),
        customerTag: z.string().optional().default('NUEVO'),
      }),
    },
  }, async (request, reply) => {
    try {
      const guest = await Guest.create({
        ...request.body,
        email: request.body.email ? request.body.email.toLowerCase().trim() : null,
        totalStays: 0,
        totalSpent: 0,
      });
      return reply.code(201).send(guest);
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error creating guest' });
    }
  });

  app.put('/:id', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Guests'],
      summary: 'Update guest profile (financial stats remain server-computed)',
      params: z.object({ id: z.string().min(1) }),
      body: z.object({
        fullName: z.string().trim().min(2).optional(),
        phone: z.string().trim().min(7).optional(),
        email: z.string().trim().email().optional().or(z.literal('')),
        documentType: z.string().optional(),
        documentId: z.string().optional(),
        cityOrigin: z.string().optional(),
        customerTag: z.string().optional(),
        notes: z.string().optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const guest = await Guest.findByPk(request.params.id);
      if (!guest) return reply.code(404).send({ error: 'Guest not found' });

      const payload: any = { ...request.body };
      if (payload.email !== undefined) {
        payload.email = payload.email ? payload.email.toLowerCase().trim() : null;
      }
      await guest.update(payload);
      return reply.send(guest);
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error updating guest' });
    }
  });

  app.delete('/:id', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Guests'],
      summary: 'Delete guest by ID',
      params: z.object({ id: z.string().min(1) }),
    },
  }, async (request, reply) => {
    try {
      const guest = await Guest.findByPk(request.params.id);
      if (!guest) return reply.code(404).send({ error: 'Guest not found' });

      const resCount = await Reservation.count({ where: { guestId: guest.id } });
      if (resCount > 0) {
        return reply.code(409).send({
          error: 'No se puede eliminar este huésped porque tiene reservas registradas.',
        });
      }

      await guest.destroy();
      return reply.send({ success: true, message: 'Guest deleted' });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error deleting guest' });
    }
  });
};
