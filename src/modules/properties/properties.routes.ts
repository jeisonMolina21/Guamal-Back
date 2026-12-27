import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Property } from '../../database/models/Property';
import { Reservation } from '../../database/models/Reservation';
import { AvailabilityBlock } from '../../database/models/AvailabilityBlock';
import { Op } from 'sequelize';
import { addDaysIso, isValidIsoDate, parseAssignedPropertyIds, todayInBogota } from '../../utils/dates';
import { ADMIN_ROLES, isActiveStaffRequest, isActiveUserRequest, requireRole } from '../../middleware/auth';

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

      if (all === 'true') {
        const isUser = await isActiveUserRequest(request);
        if (!isUser) {
          return reply.code(401).send({ error: 'No autorizado para listar propiedades inactivas.' });
        }
        const isStaff = await isActiveStaffRequest(request);
        if (!isStaff) {
          return reply.code(403).send({ error: 'Acceso denegado: solo personal autorizado.' });
        }
        // Read-only listing allowed for all STAFF_ROLES so RECEPCIONISTA calendar/reservations display all cabins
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

  // Public visual availability calendar (zero PII — only occupied/blocked night counts)
  app.get('/availability-calendar', {
    schema: {
      tags: ['Properties'],
      summary: 'Get occupied and blocked dates for visual calendar picker (no PII)',
      querystring: z.object({
        month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
        months: z.coerce.number().int().min(1).max(3).optional().default(2),
        propertyId: z.string().min(1).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const today = todayInBogota();
      const monthParam = request.query.month || today.slice(0, 7);
      const [yearStr, mStr] = monthParam.split('-');
      const year = Number(yearStr);
      const monthIdx = Number(mStr) - 1;
      if (!Number.isInteger(year) || !Number.isInteger(monthIdx) || monthIdx < 0 || monthIdx > 11) {
        return reply.code(400).send({ error: 'Mes inválido. Usa formato YYYY-MM.' });
      }

      const startUtc = new Date(Date.UTC(year, monthIdx, 1));
      const endUtc = new Date(Date.UTC(year, monthIdx + request.query.months, 1));
      const from = startUtc.toISOString().slice(0, 10);
      const to = endUtc.toISOString().slice(0, 10);

      const activeProperties = await Property.findAll({
        where: { status: 'ACTIVA' },
        attributes: ['id'],
      });
      const activeIds = new Set(activeProperties.map((p) => p.id));
      const totalActiveProperties = activeIds.size;

      const now = new Date();
      const [reservations, blocks] = await Promise.all([
        Reservation.findAll({
          where: {
            [Op.and]: [
              { checkIn: { [Op.lt]: to } },
              { checkOut: { [Op.gt]: from } },
              {
                [Op.or]: [
                  { status: { [Op.in]: ['CONFIRMADA', 'CHECK_IN'] } },
                  {
                    status: 'PENDIENTE',
                    [Op.or]: [{ expiresAt: { [Op.gt]: now } }, { expiresAt: null }],
                  },
                ],
              },
            ],
          },
          attributes: ['propertyId', 'assignedPropertyIds', 'checkIn', 'checkOut'],
        }),
        AvailabilityBlock.findAll({
          where: {
            startDate: { [Op.lt]: to },
            endDate: { [Op.gt]: from },
          },
          attributes: ['propertyId', 'startDate', 'endDate'],
        }),
      ]);

      const busyByDate = new Map<string, Set<string>>();
      const markRange = (pid: string, rawStart: string, rawEnd: string) => {
        if (!activeIds.has(pid)) return;
        const start = rawStart < from ? from : rawStart;
        const end = rawEnd > to ? to : rawEnd;
        let cursor = start;
        let guard = 0;
        while (cursor < end && guard < 120) {
          let set = busyByDate.get(cursor);
          if (!set) {
            set = new Set();
            busyByDate.set(cursor, set);
          }
          set.add(pid);
          cursor = addDaysIso(cursor, 1);
          guard++;
        }
      };

      for (const r of reservations) {
        const ci = String(r.checkIn).slice(0, 10);
        const co = String(r.checkOut).slice(0, 10);
        for (const pid of parseAssignedPropertyIds(r.assignedPropertyIds, r.propertyId)) {
          markRange(pid, ci, co);
        }
      }
      for (const b of blocks) {
        markRange(b.propertyId, String(b.startDate).slice(0, 10), String(b.endDate).slice(0, 10));
      }

      const fullyBookedDates: string[] = [];
      const partialDates: Record<string, number> = {};
      const propertyBusyDates: string[] = [];
      const filterPid = request.query.propertyId;

      for (const [date, set] of busyByDate.entries()) {
        if (filterPid && set.has(filterPid)) {
          propertyBusyDates.push(date);
        }
        if (totalActiveProperties > 0 && set.size >= totalActiveProperties) {
          fullyBookedDates.push(date);
        } else if (set.size > 0) {
          partialDates[date] = set.size;
        }
      }

      fullyBookedDates.sort();
      propertyBusyDates.sort();

      return {
        from,
        to,
        totalActiveProperties,
        fullyBookedDates,
        partialDates,
        ...(filterPid ? { propertyId: filterPid, propertyBusyDates } : {}),
      };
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
      if (property.status !== 'ACTIVA' && !(await isActiveStaffRequest(request))) {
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
        name: z.string().trim().min(2),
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
        name: z.string().trim().min(2).optional(),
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
      const linkedReservations = await Reservation.findAll({
        attributes: ['id', 'propertyId', 'assignedPropertyIds'],
      });
      const hasRes = linkedReservations.some((r) =>
        parseAssignedPropertyIds(r.assignedPropertyIds, r.propertyId).includes(property.id)
      );
      if (hasRes) {
        return reply.code(409).send({
          error: 'No se puede eliminar esta cabaña porque tiene reservas asociadas. Cámbiala a INACTIVA.',
        });
      }
      const hasBlock = await AvailabilityBlock.count({ where: { propertyId: property.id } });
      if (hasBlock > 0) {
        return reply.code(409).send({
          error: 'Elimina primero los bloqueos de calendario de esta cabaña antes de borrarla.',
        });
      }
      await property.destroy();
      return reply.send({ success: true, message: 'Property deleted' });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error deleting property' });
    }
  });
};
