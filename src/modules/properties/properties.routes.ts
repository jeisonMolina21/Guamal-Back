import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Property } from '../../database/models/Property';
import { Reservation } from '../../database/models/Reservation';
import { AvailabilityBlock } from '../../database/models/AvailabilityBlock';
import { Op } from 'sequelize';
import { isValidIsoDate, parseAssignedPropertyIds } from '../../utils/dates';
import { ADMIN_ROLES, isActiveStaffRequest, requireRole } from '../../middleware/auth';

export const propertiesRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/', {
    schema: {
      tags: ['Properties'],
      summary: 'Get all active properties with real-time date availability check',
      querystring: z.object({
        guests: z.coerce.number().int().min(1).max(40).optional(),
        checkIn: z.string().optional(),
        checkOut: z.string().optional(),
        all: z.enum(['true', 'false']).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { guests, checkIn, checkOut, all } = request.query;

      if (all === 'true' && (await isActiveStaffRequest(request))) {
        return await Property.findAll({ order: [['capacity', 'ASC']] });
      }

      const occupiedSet = new Set<string>();

      if (checkIn || checkOut) {
        if (!checkIn || !checkOut || !isValidIsoDate(checkIn) || !isValidIsoDate(checkOut)) {
          return reply.code(400).send({
            code: 'INVALID_DATES',
            error: 'Las fechas deben tener formato válido YYYY-MM-DD.',
          });
        }
        if (checkOut <= checkIn) {
          return reply.code(400).send({
            code: 'INVALID_DATES',
            error: 'La fecha de salida debe ser posterior a la fecha de llegada.',
          });
        }

        const now = new Date();
        const activeReservations = await Reservation.findAll({
          where: {
            [Op.and]: [
              { checkIn: { [Op.lt]: checkOut } },
              { checkOut: { [Op.gt]: checkIn } },
              {
                [Op.or]: [
                  { status: { [Op.in]: ['CONFIRMADA', 'CHECK_IN'] } },
                  {
                    status: 'PENDIENTE',
                    [Op.or]: [
                      { expiresAt: { [Op.gt]: now } },
                      { expiresAt: null },
                    ],
                  },
                ],
              },
            ],
          },
          attributes: ['propertyId', 'assignedPropertyIds'],
        });

        for (const res of activeReservations) {
          for (const pid of parseAssignedPropertyIds(res.assignedPropertyIds, res.propertyId)) {
            occupiedSet.add(pid);
          }
        }

        const activeBlocks = await AvailabilityBlock.findAll({
          where: {
            startDate: { [Op.lt]: checkOut },
            endDate: { [Op.gt]: checkIn },
          },
          attributes: ['propertyId'],
        });
        for (const block of activeBlocks) {
          occupiedSet.add(block.propertyId);
        }
      }

      const whereClause: any = { status: 'ACTIVA' };

      if (occupiedSet.size > 0) {
        whereClause.id = { [Op.notIn]: Array.from(occupiedSet) };
      }

      if (guests) {
        whereClause.capacity = { [Op.gte]: guests };
      }

      return await Property.findAll({
        where: whereClause,
        order: [['capacity', 'ASC']],
      });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });

  app.get('/:id', {
    schema: {
      tags: ['Properties'],
      summary: 'Get property by ID',
      params: z.object({ id: z.string() }),
    },
  }, async (request, reply) => {
    try {
      const property = await Property.findByPk(request.params.id);
      if (!property) {
        return reply.code(404).send({ error: 'Property not found' });
      }
      return property;
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });

  // CREATE PROPERTY (Admin)
  app.post('/', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Properties'],
      summary: 'Create a new property',
      body: z.object({
        name: z.string().min(2),
        description: z.string().optional().default(''),
        capacity: z.coerce.number().int().min(1),
        pricePerNight: z.coerce.number().positive(),
        imageUrl: z.string().optional().default('/hero-cabanas.jpg'),
        bedrooms: z.coerce.number().int().min(1).optional().default(2),
        bathrooms: z.coerce.number().int().min(1).optional().default(1),
        status: z.enum(['ACTIVA', 'MANTENIMIENTO', 'INACTIVA']).optional().default('ACTIVA'),
      }),
    },
  }, async (request, reply) => {
    try {
      const property = await Property.create(request.body);
      return reply.code(201).send(property);
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error creating property' });
    }
  });

  // UPDATE PROPERTY (Admin)
  app.put('/:id', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Properties'],
      summary: 'Update property by ID',
      params: z.object({ id: z.string() }),
      body: z.object({
        name: z.string().min(2).optional(),
        description: z.string().optional(),
        capacity: z.coerce.number().int().min(1).optional(),
        pricePerNight: z.coerce.number().positive().optional(),
        imageUrl: z.string().optional(),
        bedrooms: z.coerce.number().int().min(1).optional(),
        bathrooms: z.coerce.number().int().min(1).optional(),
        status: z.enum(['ACTIVA', 'MANTENIMIENTO', 'INACTIVA']).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const property = await Property.findByPk(request.params.id);
      if (!property) {
        return reply.code(404).send({ error: 'Property not found' });
      }
      await property.update(request.body);
      return reply.send(property);
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error updating property' });
    }
  });

  // DELETE PROPERTY (Admin)
  app.delete('/:id', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Properties'],
      summary: 'Delete property by ID',
      params: z.object({ id: z.string() }),
    },
  }, async (request, reply) => {
    try {
      const property = await Property.findByPk(request.params.id);
      if (!property) {
        return reply.code(404).send({ error: 'Property not found' });
      }
      await property.destroy();
      return reply.send({ success: true, message: 'Property deleted' });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error deleting property' });
    }
  });
};
