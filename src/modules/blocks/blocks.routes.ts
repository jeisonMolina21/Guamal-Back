import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AvailabilityBlock } from '../../database/models/AvailabilityBlock';
import { Property } from '../../database/models/Property';
import { Reservation } from '../../database/models/Reservation';
import { Op } from 'sequelize';
import { isValidIsoDate, parseAssignedPropertyIds } from '../../utils/dates';
import { requireRole, STAFF_ROLES } from '../../middleware/auth';

export const blocksRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Availability Blocks'],
      summary: 'List all per-cabin maintenance and admin date blocks',
      querystring: z.object({
        propertyId: z.string().optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const where: any = {};
      if (request.query.propertyId) where.propertyId = request.query.propertyId;
      return await AvailabilityBlock.findAll({
        where,
        include: [{ model: Property, attributes: ['id', 'name'] }],
        order: [['startDate', 'ASC']],
      });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });

  app.post('/', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Availability Blocks'],
      summary: 'Block a date range for a cabin (maintenance, owner use, event)',
      body: z.object({
        propertyId: z.string().trim().min(1),
        startDate: z.string(),
        endDate: z.string(),
        type: z.enum(['MANTENIMIENTO', 'BLOQUEO_ADMIN', 'EVENTO']).default('MANTENIMIENTO'),
        reason: z.string().max(240).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { propertyId, startDate, endDate, type, reason } = request.body;

      if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate) || endDate <= startDate) {
        return reply.code(400).send({
          error: 'Las fechas deben ser válidas (YYYY-MM-DD) y la fecha final debe ser posterior a la inicial.',
        });
      }

      const property = await Property.findByPk(propertyId);
      if (!property) {
        return reply.code(404).send({ error: 'Cabaña no encontrada.' });
      }

      const activeOverlaps = await Reservation.findAll({
        where: {
          status: { [Op.in]: ['CONFIRMADA', 'CHECK_IN'] },
          checkIn: { [Op.lt]: endDate },
          checkOut: { [Op.gt]: startDate },
        },
        attributes: ['id', 'reservationCode', 'propertyId', 'assignedPropertyIds'],
      });
      const conflict = activeOverlaps.find((r) =>
        parseAssignedPropertyIds(r.assignedPropertyIds, r.propertyId).includes(propertyId)
      );
      if (conflict) {
        return reply.code(409).send({
          error: `Conflicto: la cabaña ya tiene la reserva confirmada ${conflict.reservationCode || conflict.id} en esas fechas.`,
        });
      }

      const block = await AvailabilityBlock.create({
        propertyId,
        startDate,
        endDate,
        type,
        reason: reason?.trim() || null,
      });

      return reply.code(201).send(block);
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error creating availability block' });
    }
  });

  app.delete('/:id', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Availability Blocks'],
      summary: 'Delete an availability block',
      params: z.object({ id: z.string() }),
    },
  }, async (request, reply) => {
    try {
      const block = await AvailabilityBlock.findByPk(request.params.id);
      if (!block) {
        return reply.code(404).send({ error: 'Bloqueo no encontrado.' });
      }
      await block.destroy();
      return reply.send({ success: true });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error deleting block' });
    }
  });
};
