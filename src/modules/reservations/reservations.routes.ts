import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { sequelize } from '../../database/sequelize';
import { Property } from '../../database/models/Property';
import { Guest } from '../../database/models/Guest';
import { Reservation } from '../../database/models/Reservation';
import { Payment } from '../../database/models/Payment';
import { Package } from '../../database/models/Package';
import { AvailabilityBlock } from '../../database/models/AvailabilityBlock';
import { ReservationAuditLog } from '../../database/models/ReservationAuditLog';
import { SystemSetting } from '../../database/models/SystemSetting';
import { Op, Transaction } from 'sequelize';
import {
  diffNights,
  generateUniqueReservationCode,
  isValidIsoDate,
  parseAssignedPropertyIds,
  todayInBogota,
} from '../../utils/dates';
import { syncReservationAndGuestFinancials } from '../../utils/reservationLedger';
import {
  calculateCancellationOutcome,
  canTransitionStatus,
  logReservationEvent,
} from '../../utils/reservationLifecycle';
import { isActiveStaffRequest, isActiveUserRequest, requireRole, STAFF_ROLES, verifyJWT } from '../../middleware/auth';
import { emitN8nEvent } from '../../utils/n8nWebhook';
import { env } from '../../config/env';

function sanitizePayments(payments: Payment[] | undefined) {
  return (payments || []).map((p) => ({
    id: p.id,
    amount: Number(p.amount),
    method: p.method,
    status: p.status,
    transactionId: p.transactionId,
    createdAt: p.createdAt,
  }));
}

async function resolveAssignedCabins(rawIds: string | null | undefined, primaryProp: Property | null | undefined) {
  const ids = parseAssignedPropertyIds(rawIds, primaryProp?.id || null);
  if (ids.length === 0) return [];
  if (ids.length === 1 && primaryProp && primaryProp.id === ids[0]) {
    return [{ id: primaryProp.id, name: primaryProp.name, imageUrl: primaryProp.imageUrl }];
  }
  const props = await Property.findAll({
    where: { id: { [Op.in]: ids } },
    attributes: ['id', 'name', 'imageUrl'],
  });
  return props.map((p) => ({ id: p.id, name: p.name, imageUrl: p.imageUrl }));
}

export const reservationsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Reservations'],
      summary: 'Get all reservations',
      querystring: z.object({
        status: z.string().optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { status } = request.query;
      const where: any = {};
      if (status) where.status = status;

      return await Reservation.findAll({
        where,
        include: [{ model: Property }, { model: Guest }, { model: Payment }],
        order: [['createdAt', 'DESC']],
      });
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });

  // Authenticated client endpoint: list ONLY the logged-in user's own reservations
  app.get('/mine', {
    preHandler: [verifyJWT],
    schema: {
      tags: ['Reservations'],
      summary: 'Get reservations owned by the authenticated user',
    },
  }, async (request, reply) => {
    try {
      const userId = request.user.id;
      const userEmail = request.user.email.toLowerCase().trim();
      const matchingGuests = await Guest.findAll({
        where: { email: userEmail },
        attributes: ['id'],
      });
      const guestIds = matchingGuests.map((g) => g.id);

      const orClauses: any[] = [{ userId }];
      if (guestIds.length > 0) {
        orClauses.push({ guestId: { [Op.in]: guestIds } });
      }

      const rows = await Reservation.findAll({
        where: { [Op.or]: orClauses },
        include: [
          { model: Property, attributes: ['id', 'name', 'imageUrl'] },
          { model: Payment },
        ],
        order: [['createdAt', 'DESC']],
      });

      const allAssignedIds = Array.from(
        new Set(rows.flatMap((r) => parseAssignedPropertyIds(r.assignedPropertyIds, r.propertyId)))
      );
      const cabinRows =
        allAssignedIds.length > 0
          ? await Property.findAll({
              where: { id: { [Op.in]: allAssignedIds } },
              attributes: ['id', 'name', 'imageUrl'],
            })
          : [];
      const cabinMap = new Map(cabinRows.map((p) => [p.id, { id: p.id, name: p.name, imageUrl: p.imageUrl }]));

      return rows.map((res) => {
        const assignedCabins = parseAssignedPropertyIds(res.assignedPropertyIds, res.propertyId)
          .map((pid) => cabinMap.get(pid))
          .filter(Boolean);
        return {
          id: res.id,
          reservationCode: res.reservationCode,
          propertyId: res.propertyId,
          property: res.property ? { id: res.property.id, name: res.property.name, imageUrl: res.property.imageUrl } : null,
          assignedPropertyIds: res.assignedPropertyIds,
          assignedCabins,
          checkIn: res.checkIn,
          checkOut: res.checkOut,
          guestsCount: res.guestsCount,
          totalPrice: res.totalPrice,
          depositRequired: res.depositRequired,
          balanceDue: res.balanceDue,
          status: res.status,
          expiresAt: res.expiresAt,
          createdAt: res.createdAt,
          payments: sanitizePayments(res.payments),
        };
      });
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Error al consultar tus reservas.' });
    }
  });

  app.get('/:identifier', {
    config: {
      rateLimit: { max: 20, timeWindow: '1 minute' },
    },
    schema: {
      tags: ['Reservations'],
      summary: 'Get reservation by ID or Reservation Code',
      params: z.object({ identifier: z.string() }),
    },
  }, async (request, reply) => {
    try {
      const rawId = request.params.identifier.trim();
      const include = [{ model: Property }, { model: Guest }, { model: Payment }];
      let res = await Reservation.findOne({ where: { reservationCode: rawId.toUpperCase() }, include });
      if (!res) {
        res = await Reservation.findByPk(rawId, { include });
      }
      if (!res) {
        return reply.code(404).send({ error: 'Reserva no encontrada.' });
      }
      const isUser = await isActiveUserRequest(request);
      const isStaff = isUser && (STAFF_ROLES as readonly string[]).includes(request.user.role);
      const ownerEmail = res.guest?.email?.trim().toLowerCase();
      const isOwner =
        isUser &&
        ((res.userId && res.userId === request.user.id) ||
          (ownerEmail && request.user.email.toLowerCase() === ownerEmail));

      if (!isStaff) {
        const assignedCabins = await resolveAssignedCabins(res.assignedPropertyIds, res.property);
        // Public lookup stays redacted; authenticated owner also receives own safe payment summary
        return {
          id: res.id,
          reservationCode: res.reservationCode,
          propertyId: res.propertyId,
          property: res.property ? { id: res.property.id, name: res.property.name, imageUrl: res.property.imageUrl } : null,
          assignedPropertyIds: res.assignedPropertyIds,
          assignedCabins,
          checkIn: res.checkIn,
          checkOut: res.checkOut,
          guestsCount: res.guestsCount,
          totalPrice: res.totalPrice,
          depositRequired: res.depositRequired,
          balanceDue: res.balanceDue,
          status: res.status,
          expiresAt: res.expiresAt,
          ...(isOwner ? { payments: sanitizePayments(res.payments) } : {}),
        };
      }
      const auditLogs = await ReservationAuditLog.findAll({
        where: { reservationId: res.id },
        order: [['createdAt', 'DESC']],
        limit: 20,
      });
      return { ...(res.toJSON() as Record<string, any>), auditLogs };
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });

  app.post('/', {
    config: {
      rateLimit: { max: 20, timeWindow: '1 minute' },
    },
    schema: {
      tags: ['Reservations'],
      summary: 'Create a reservation with strict dates, blocks, package discounts, concurrency locks and audit log',
      body: z.object({
        propertyId: z.string().optional(),
        propertyIds: z.array(z.string()).optional(),
        autoCombine: z.boolean().optional().default(true),
        packageSlug: z.string().optional(),
        checkInDate: z.string(),
        checkOutDate: z.string(),
        guestsCount: z.number().int().min(1).max(40),
        source: z.enum(['WEB_DIRECT', 'WHATSAPP', 'ADMIN', 'WALK_IN', 'AIRBNB', 'BOOKING']).default('WEB_DIRECT'),
        notes: z.string().max(1000).optional(),
        guest: z.object({
          name: z.string().trim().min(2),
          email: z.string().trim().email(),
          phone: z.string().trim().min(7),
          documentId: z.string().max(40).optional(),
          cityOrigin: z.string().max(100).optional(),
        }),
      }),
    },
  }, async (request, reply) => {
    const {
      propertyId,
      propertyIds,
      autoCombine,
      packageSlug,
      checkInDate,
      checkOutDate,
      guestsCount,
      guest,
      source,
      notes,
    } = request.body;

    const isUserAuth = await isActiveUserRequest(request);
    const isStaffCreator = isUserAuth && (STAFF_ROLES as readonly string[]).includes(request.user.role);
    const linkedUserId = isUserAuth && !isStaffCreator ? request.user.id : null;

    const checkInStr = checkInDate.trim().split('T')[0];
    const checkOutStr = checkOutDate.trim().split('T')[0];

    if (!isValidIsoDate(checkInStr) || !isValidIsoDate(checkOutStr)) {
      return reply.code(400).send({
        success: false,
        code: 'INVALID_DATES',
        error: 'Las fechas deben tener formato válido YYYY-MM-DD.',
      });
    }

    if (checkInStr < todayInBogota()) {
      return reply.code(400).send({
        success: false,
        code: 'PAST_DATE',
        error: 'La fecha de llegada no puede estar en el pasado.',
      });
    }

    const nights = diffNights(checkInStr, checkOutStr);
    if (nights < 1) {
      return reply.code(400).send({
        success: false,
        code: 'INVALID_DATES',
        error: 'La fecha de salida debe ser posterior a la fecha de llegada.',
      });
    }

    const now = new Date();
    const normalizedEmail = guest.email.trim().toLowerCase();

    try {
      const result = await sequelize.transaction(
        { isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED },
        async (t) => {
          // 1. Lock ALL active properties in deterministic ID order (prevents deadlocks)
          const allActiveProperties = await Property.findAll({
            where: { status: 'ACTIVA' },
            order: [['id', 'ASC']],
            transaction: t,
            lock: t.LOCK.UPDATE,
          });

          const byId = new Map(allActiveProperties.map((p) => [p.id, p]));

          // 2. Validate requested property IDs strictly
          const requestedIds = Array.from(
            new Set(
              propertyIds && propertyIds.length > 0
                ? propertyIds.filter((id) => Boolean(id && id.trim()))
                : propertyId && propertyId.trim()
                  ? [propertyId.trim()]
                  : []
            )
          );

          // 3. Gather occupied IDs from active reservations AND AvailabilityBlocks FIRST
          const [overlappingReservations, overlappingBlocks] = await Promise.all([
            Reservation.findAll({
              where: {
                [Op.and]: [
                  { checkIn: { [Op.lt]: checkOutStr } },
                  { checkOut: { [Op.gt]: checkInStr } },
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
              transaction: t,
              lock: t.LOCK.UPDATE,
            }),
            AvailabilityBlock.findAll({
              where: {
                startDate: { [Op.lt]: checkOutStr },
                endDate: { [Op.gt]: checkInStr },
              },
              transaction: t,
            }),
          ]);

          const occupiedIds = new Set<string>();
          for (const res of overlappingReservations) {
            for (const pid of parseAssignedPropertyIds(res.assignedPropertyIds, res.propertyId)) {
              occupiedIds.add(pid);
            }
          }
          for (const block of overlappingBlocks) {
            occupiedIds.add(block.propertyId);
          }

          let selectedProperties: Property[] = [];
          if (requestedIds.length > 0) {
            for (const id of requestedIds) {
              const found = byId.get(id);
              if (!found) {
                throw {
                  status: 404,
                  code: 'PROPERTY_NOT_FOUND',
                  message: 'Una o más cabañas seleccionadas no están disponibles o no existen.',
                };
              }
              selectedProperties.push(found);
            }
            if (selectedProperties.some((p) => occupiedIds.has(p.id))) {
              throw {
                status: 409,
                code: 'DATES_ALREADY_BOOKED',
                message:
                  'Lo sentimos, las cabañas seleccionadas no están disponibles para estas fechas (ya reservadas o bloqueadas por mantenimiento).',
              };
            }
          } else {
            const freeProps = allActiveProperties.filter((p) => !occupiedIds.has(p.id));
            const byCapacity = [...freeProps].sort((a, b) => a.capacity - b.capacity);
            const singleFit = byCapacity.find((p) => p.capacity >= guestsCount);
            selectedProperties = singleFit
              ? [singleFit]
              : [...freeProps].sort((a, b) => b.capacity - a.capacity);
          }

          // 4. Capacity check + optional auto-combine
          let totalCapacity = selectedProperties.reduce((acc, p) => acc + p.capacity, 0);
          if (totalCapacity < guestsCount) {
            if (!autoCombine) {
              throw {
                status: 400,
                code: 'CAPACITY_EXCEEDED',
                message: `El aforo máximo de la selección es de ${totalCapacity} personas (solicitaste ${guestsCount}).`,
              };
            }

            const selectedIds = new Set(selectedProperties.map((p) => p.id));
            const freeExtras = allActiveProperties
              .filter((p) => !selectedIds.has(p.id) && !occupiedIds.has(p.id))
              .sort((a, b) => b.capacity - a.capacity);

            for (const extra of freeExtras) {
              if (totalCapacity >= guestsCount) break;
              selectedProperties.push(extra);
              selectedIds.add(extra.id);
              totalCapacity += extra.capacity;
            }

            if (totalCapacity < guestsCount) {
              throw {
                status: 400,
                code: 'CAPACITY_EXCEEDED',
                message: `El aforo máximo disponible para esas fechas es de ${totalCapacity} personas (solicitaste ${guestsCount}).`,
              };
            }
          }

          if (requestedIds.length === 0 && selectedProperties.length > 1) {
            const trimmed: Property[] = [];
            let accCap = 0;
            for (const p of selectedProperties) {
              if (accCap >= guestsCount) break;
              trimmed.push(p);
              accCap += p.capacity;
            }
            selectedProperties = trimmed;
          }

          const targetIds = selectedProperties.map((p) => p.id);

          // 5. Compute server-side pricing + optional Package / Coupon validation
          const pricePerNightTotal = selectedProperties.reduce(
            (sum, p) => sum + Number(p.pricePerNight),
            0
          );
          let subtotal = Math.round(pricePerNightTotal * nights);
          let discountApplied = 0;
          let appliedPackageTitle: string | null = null;

          if (packageSlug?.trim()) {
            const pkg = await Package.findOne({
              where: { slug: packageSlug.trim().toLowerCase(), isActive: true },
              transaction: t,
            });
            if (!pkg) {
              throw {
                status: 400,
                code: 'INVALID_PACKAGE',
                message: 'El código promocional o paquete no existe o no está activo.',
              };
            }
            if (pkg.startDate && checkInStr < String(pkg.startDate)) {
              throw {
                status: 400,
                code: 'PACKAGE_NOT_STARTED',
                message: `Este paquete aplica a partir del ${pkg.startDate}.`,
              };
            }
            if (pkg.endDate && checkOutStr > String(pkg.endDate)) {
              throw {
                status: 400,
                code: 'PACKAGE_EXPIRED',
                message: `Este paquete venció el ${pkg.endDate}.`,
              };
            }
            if (nights < Number(pkg.minNights || 1)) {
              throw {
                status: 400,
                code: 'PACKAGE_MIN_NIGHTS',
                message: `Este paquete requiere mínimo ${pkg.minNights} noches.`,
              };
            }
            if (guestsCount < Number(pkg.minGuests || 1)) {
              throw {
                status: 400,
                code: 'PACKAGE_MIN_GUESTS',
                message: `Este paquete requiere mínimo ${pkg.minGuests} huéspedes.`,
              };
            }

            if (pkg.fixedPrice != null && Number(pkg.fixedPrice) > 0) {
              const fixedTotal = Math.round(Number(pkg.fixedPrice)) * nights;
              discountApplied = Math.max(0, subtotal - fixedTotal);
              subtotal = fixedTotal;
            } else if (Number(pkg.discountPercentage) > 0) {
              const pct = Math.min(100, Number(pkg.discountPercentage));
              discountApplied = Math.round((subtotal * pct) / 100);
              subtotal = Math.max(0, subtotal - discountApplied);
            }
            appliedPackageTitle = pkg.title;
          }

          let depositPercent = 50;
          const depositSetting = await SystemSetting.findOne({
            where: { key: 'min_deposit_percentage' },
            transaction: t,
          });
          if (depositSetting?.value) {
            const parsed = Number(depositSetting.value);
            if (Number.isFinite(parsed) && parsed > 0 && parsed <= 100) {
              depositPercent = parsed;
            }
          }

          const totalPrice = subtotal;
          const depositRequired = Math.round((totalPrice * depositPercent) / 100);

          // 6. Upsert guest (starts at totalStays: 0; incremented only once confirmed!)
          const fullName = guest.name.trim();
          // Do not overwrite existing guest contact fields on unauthenticated public booking
          const [guestRecord, wasCreated] = await Guest.findOrCreate({
            where: { email: normalizedEmail },
            defaults: {
              fullName,
              phone: guest.phone.trim(),
              email: normalizedEmail,
              documentId: guest.documentId?.trim() || null,
              cityOrigin: guest.cityOrigin?.trim() || null,
              customerTag: 'NUEVO',
              totalStays: 0,
              totalSpent: 0,
            },
            transaction: t,
          });

          if (!wasCreated) {
            let dirty = false;
            if (!guestRecord.documentId && guest.documentId?.trim()) {
              guestRecord.documentId = guest.documentId.trim();
              dirty = true;
            }
            if (!guestRecord.cityOrigin && guest.cityOrigin?.trim()) {
              guestRecord.cityOrigin = guest.cityOrigin.trim();
              dirty = true;
            }
            if (dirty) await guestRecord.save({ transaction: t });
          }

          // 7. Create reservation + audit log
          const reservationCode = await generateUniqueReservationCode(t);
          const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
          const primaryPropertyId = selectedProperties[0].id;
          const assignedIds = targetIds.length > 1 ? JSON.stringify(targetIds) : null;
          const autoNotes = [
            targetIds.length > 1 ? `Reserva Multi-Cabaña (${selectedProperties.map((p) => p.name).join(' + ')})` : '',
            appliedPackageTitle ? `Paquete aplicado: ${appliedPackageTitle} (-$${discountApplied.toLocaleString('es-CO')})` : '',
          ]
            .filter(Boolean)
            .join(' | ');

          const newReservation = await Reservation.create(
            {
              reservationCode,
              propertyId: primaryPropertyId,
              assignedPropertyIds: assignedIds,
              guestId: guestRecord.id,
              userId: linkedUserId,
              status: 'PENDIENTE',
              checkIn: checkInStr,
              checkOut: checkOutStr,
              guestsCount,
              totalPrice,
              depositRequired,
              balanceDue: totalPrice,
              expiresAt,
              source: isStaffCreator ? source || 'ADMIN' : 'WEB_DIRECT',
              notes: [notes?.trim(), autoNotes].filter(Boolean).join(' | ') || null,
            },
            { transaction: t }
          );

          await logReservationEvent(
            {
              reservationId: newReservation.id,
              action: 'CREATED',
              fromStatus: null,
              toStatus: 'PENDIENTE',
              actor: isStaffCreator ? request.user.role : 'WEB_DIRECT',
              metadata: {
                nights,
                discountApplied,
                packageSlug: packageSlug || null,
                depositPercent,
                cabins: selectedProperties.map((p) => p.name),
              },
            },
            t
          );

          return {
            newReservation,
            assignedHouses: selectedProperties.map((p) => p.name),
            discountApplied,
            appliedPackageTitle,
          };
        }
      );

      emitN8nEvent('reservation.created', {
        reservationId: result.newReservation.id,
        reservationCode: result.newReservation.reservationCode,
        status: result.newReservation.status,
        checkIn: checkInStr,
        checkOut: checkOutStr,
        nights: diffNights(checkInStr, checkOutStr),
        guestsCount,
        totalPrice: result.newReservation.totalPrice,
        depositRequired: result.newReservation.depositRequired,
        assignedHouses: result.assignedHouses,
        guestName: guest.name.trim(),
        guestEmail: guest.email.trim().toLowerCase(),
        guestPhone: guest.phone.trim(),
        manageUrl: `${env.PUBLIC_SITE_URL}/reservar/mi-reserva?code=${encodeURIComponent(result.newReservation.reservationCode || '')}`,
      });

      return reply.code(201).send({
        success: true,
        message: 'Reserva creada exitosamente',
        reservationId: result.newReservation.id,
        reservationCode: result.newReservation.reservationCode,
        assignedHouses: result.assignedHouses,
        discountApplied: result.discountApplied,
        appliedPackageTitle: result.appliedPackageTitle,
        reservation: result.newReservation,
      });
    } catch (err: any) {
      request.log.error(err);
      const statusCode = err.status || 400;
      return reply.code(statusCode).send({
        success: false,
        code: err.code || 'RESERVATION_FAILED',
        error: err.message || 'Error al procesar la reserva',
      });
    }
  });

  // Cancel reservation with automatic cancellation policy calculation & audit log
  app.post('/:id/cancel', {
    config: {
      rateLimit: { max: 15, timeWindow: '1 minute' },
    },
    schema: {
      tags: ['Reservations'],
      summary: 'Cancel a reservation applying the cancellation policy',
      params: z.object({ id: z.string() }),
      body: z.object({
        reason: z.string().max(300).optional(),
        guestEmail: z.string().trim().email().optional(),
      }).optional(),
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params;
      const reason = request.body?.reason?.trim();
      const guestEmail = request.body?.guestEmail?.trim().toLowerCase();
      const isUser = await isActiveUserRequest(request);
      const isStaff = isUser && (STAFF_ROLES as readonly string[]).includes(request.user.role);
      const actor = isStaff ? request.user.role : 'GUEST';

      const outcome = await sequelize.transaction(async (t) => {
        const include = [
          { model: Guest },
          { model: Property, attributes: ['id', 'name', 'imageUrl'] },
        ];
        let reservation = await Reservation.findByPk(id.trim(), { include, transaction: t, lock: t.LOCK.UPDATE });
        if (!reservation) {
          reservation = await Reservation.findOne({
            where: { reservationCode: id.trim().toUpperCase() },
            include,
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
        }
        if (!reservation) return { error: { code: 404, message: 'Reserva no encontrada.' } };

        // Non-staff callers must either own the reservation via JWT or confirm guestEmail
        if (!isStaff) {
          const ownerEmail = reservation.guest?.email?.trim().toLowerCase();
          const isOwnerJwt =
            isUser &&
            ((reservation.userId && reservation.userId === request.user.id) ||
              (ownerEmail && request.user.email.toLowerCase() === ownerEmail));
          if (!isOwnerJwt && (!guestEmail || !ownerEmail || guestEmail !== ownerEmail)) {
            return {
              error: {
                code: 403,
                message: 'Debes confirmar el correo electrónico asociado a la reserva o iniciar sesión como titular para cancelarla.',
              },
            };
          }
        }

        if (!canTransitionStatus(reservation.status, 'CANCELADA') || reservation.status === 'CANCELADA') {
          return {
            error: {
              code: 409,
              message: `No es posible cancelar una reserva en estado ${reservation.status}.`,
            },
          };
        }

        const approvedPaid =
          (await Payment.sum('amount', {
            where: { reservationId: reservation.id, status: 'APROBADO' },
            transaction: t,
          })) || 0;

        const policy = calculateCancellationOutcome(reservation.checkIn, approvedPaid);
        const fromStatus = reservation.status;
        reservation.status = 'CANCELADA';
        reservation.expiresAt = null;
        if (reason) {
          reservation.notes = reservation.notes
            ? `${reservation.notes} | Cancelada: ${reason}`
            : `Cancelada: ${reason}`;
        }
        await reservation.save({ transaction: t });

        await logReservationEvent(
          {
            reservationId: reservation.id,
            action: 'CANCELLED',
            fromStatus,
            toStatus: 'CANCELADA',
            actor,
            metadata: { reason: reason || null, ...policy },
          },
          t
        );

        const synced = await syncReservationAndGuestFinancials(reservation.id, t);
        const propJson = reservation.property
          ? { id: reservation.property.id, name: reservation.property.name, imageUrl: reservation.property.imageUrl }
          : null;
        return {
          reservation: isStaff
            ? { ...(synced?.toJSON() || reservation.toJSON()), property: propJson }
            : {
                id: reservation.id,
                reservationCode: reservation.reservationCode,
                checkIn: reservation.checkIn,
                checkOut: reservation.checkOut,
                guestsCount: reservation.guestsCount,
                totalPrice: reservation.totalPrice,
                depositRequired: reservation.depositRequired,
                balanceDue: synced?.balanceDue ?? reservation.balanceDue,
                status: 'CANCELADA',
                expiresAt: null,
                property: propJson,
              },
          policy,
        };
      });

      if ('error' in outcome && outcome.error) {
        return reply.code(outcome.error.code).send({ success: false, error: outcome.error.message });
      }

      if (outcome.reservation) {
        emitN8nEvent('reservation.cancelled', {
          reservationId: outcome.reservation.id,
          reservationCode: outcome.reservation.reservationCode,
          status: outcome.reservation.status,
          actor,
          reason: reason || null,
          refundPercent: outcome.policy?.refundPercent ?? 0,
          refundAmount: outcome.policy?.refundAmount ?? 0,
        });
      }

      return reply.send({ success: true, ...outcome });
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });

  app.put('/:id/status', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Reservations'],
      summary: 'Update reservation status respecting the state machine and logging audit trail',
      params: z.object({ id: z.string() }),
      body: z.object({
        status: z.enum(['PENDIENTE', 'CONFIRMADA', 'CHECK_IN', 'COMPLETADA', 'CANCELADA']),
        notes: z.string().optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params;
      const { status, notes } = request.body;

      const outcome = await sequelize.transaction(async (t) => {
        const reservation = await Reservation.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
        if (!reservation) return { error: { code: 404, message: 'Reservation not found' } };

        if (!canTransitionStatus(reservation.status, status)) {
          return {
            error: {
              code: 409,
              message: `Transición no permitida: ${reservation.status} → ${status}.`,
            },
          };
        }

        const fromStatus = reservation.status;
        reservation.status = status;
        if (notes !== undefined) reservation.notes = notes;
        if (['CONFIRMADA', 'CHECK_IN', 'COMPLETADA', 'CANCELADA'].includes(status)) {
          reservation.expiresAt = null;
        }
        await reservation.save({ transaction: t });

        if (fromStatus !== status) {
          if (status === 'CONFIRMADA' && fromStatus === 'PENDIENTE') {
            const targetIds = new Set(
              parseAssignedPropertyIds(reservation.assignedPropertyIds, reservation.propertyId)
            );
            const now = new Date();
            const overlapping = await Reservation.findAll({
              where: {
                id: { [Op.ne]: reservation.id },
                checkIn: { [Op.lt]: reservation.checkOut },
                checkOut: { [Op.gt]: reservation.checkIn },
                [Op.or]: [
                  { status: { [Op.in]: ['CONFIRMADA', 'CHECK_IN'] } },
                  {
                    status: 'PENDIENTE',
                    [Op.or]: [{ expiresAt: { [Op.gt]: now } }, { expiresAt: null }],
                  },
                ],
              },
              attributes: ['id', 'propertyId', 'assignedPropertyIds'],
              transaction: t,
            });
            if (
              overlapping.some((o) =>
                parseAssignedPropertyIds(o.assignedPropertyIds, o.propertyId).some((pid) => targetIds.has(pid))
              )
            ) {
              return {
                error: {
                  code: 409,
                  message: 'No se puede confirmar: otra reserva ya ocupa estas fechas.',
                },
              };
            }
          }

          await logReservationEvent(
            {
              reservationId: reservation.id,
              action: 'STATUS_CHANGED',
              fromStatus,
              toStatus: status,
              actor: request.user.role,
              metadata: notes ? { notes } : null,
            },
            t
          );
        }

        const synced = await syncReservationAndGuestFinancials(reservation.id, t);
        return { reservation: synced };
      });

      if ('error' in outcome && outcome.error) {
        return reply.code(outcome.error.code).send({ error: outcome.error.message });
      }

      return { success: true, reservation: outcome.reservation };
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });
};
