import crypto from 'crypto';
import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { sequelize } from '../../database/sequelize';
import { Payment } from '../../database/models/Payment';
import { Reservation } from '../../database/models/Reservation';
import { Guest } from '../../database/models/Guest';
import { Property } from '../../database/models/Property';
import { SystemSetting } from '../../database/models/SystemSetting';
import { env } from '../../config/env';
import { syncReservationAndGuestFinancials } from '../../utils/reservationLedger';
import { logReservationEvent } from '../../utils/reservationLifecycle';
import {
  buildWompiCheckoutPayload,
  getEffectiveWompiConfig,
  invalidateWompiConfigCache,
  mapWompiPaymentMethod,
  mapWompiTransactionStatus,
  testWompiConnection,
  verifyWompiWebhookChecksum,
} from './wompi.service';
import { ADMIN_ROLES, isActiveStaffRequest, isActiveUserRequest, requireRole, STAFF_ROLES } from '../../middleware/auth';
import { emitN8nEvent } from '../../utils/n8nWebhook';
import { encryptSecret, maskSecret } from '../../utils/secrets';

const ALLOWED_PAYMENT_TRANSITIONS: Record<string, string[]> = {
  PENDIENTE: ['APROBADO', 'RECHAZADO'],
  APROBADO: ['REEMBOLSADO'],
  RECHAZADO: ['PENDIENTE'],
  REEMBOLSADO: [],
};

function isSafeReceiptUrl(url?: string): boolean {
  if (!url) return true;
  const trimmed = url.trim();
  if (!trimmed) return true;
  return /^\/uploads\/[a-zA-Z0-9._-]+$/.test(trimmed) || /^https:\/\/[^\s]+$/i.test(trimmed);
}

export const paymentsRoutes: FastifyPluginAsyncZod = async (app) => {
  // Public payment gateway configuration (safe keys only — never secrets)
  app.get('/config', {
    schema: {
      tags: ['Payments'],
      summary: 'Get active payment gateway mode and public transfer instructions',
    },
  }, async (request) => {
    const wompiCfg = await getEffectiveWompiConfig();
    const wompiEnabled = wompiCfg.isActive;
    const isStaff = await isActiveStaffRequest(request);
    if (!isStaff) {
      return {
        gateway: wompiEnabled ? 'wompi' : 'manual',
        wompiEnv: wompiEnabled ? wompiCfg.wompiEnv : null,
        publicKey: wompiEnabled ? wompiCfg.publicKey : null,
        manualTransferEnabled: !wompiEnabled,
      };
    }

    const bankSettings = await SystemSetting.findAll({
      where: { key: ['payment_bancolombia', 'payment_nequi_daviplata'] },
    });
    const map = new Map(bankSettings.map((s) => [s.key, s.value]));

    return {
      gateway: wompiEnabled ? 'wompi' : 'manual',
      wompiEnv: wompiEnabled ? wompiCfg.wompiEnv : null,
      publicKey: wompiEnabled ? wompiCfg.publicKey : null,
      manualTransferEnabled: !wompiEnabled,
      bankTransfer: {
        bancolombia: map.get('payment_bancolombia') || null,
        nequiDaviplata: map.get('payment_nequi_daviplata') || null,
      },
    };
  });

  // SUPERADMIN: read masked Wompi gateway configuration + manual bank instructions
  app.get('/admin/config', {
    preHandler: [requireRole(['SUPERADMIN'])],
    schema: {
      tags: ['Payments'],
      summary: 'Get masked Wompi gateway configuration (Superadmin only)',
    },
  }, async () => {
    const cfg = await getEffectiveWompiConfig(true);
    const bankSettings = await SystemSetting.findAll({
      where: { key: ['payment_bancolombia', 'payment_nequi_daviplata'] },
    });
    const map = new Map(bankSettings.map((s) => [s.key, s.value]));
    const webhookUrl = 'https://api-villamcj.markivo.site/api/payments/wompi/webhook';

    return {
      enabled: cfg.enabled,
      wompiEnv: cfg.wompiEnv,
      publicKey: cfg.publicKey,
      hasPrivateKey: Boolean(cfg.privateKey),
      privateKeyHint: maskSecret(cfg.privateKey),
      hasIntegritySecret: Boolean(cfg.integritySecret),
      integritySecretHint: maskSecret(cfg.integritySecret),
      hasEventsSecret: Boolean(cfg.eventsSecret),
      eventsSecretHint: maskSecret(cfg.eventsSecret),
      isConfigured: cfg.isConfigured,
      gatewayActive: cfg.isActive,
      source: cfg.source,
      webhookUrl,
      bankTransfer: {
        bancolombia: map.get('payment_bancolombia') || '',
        nequiDaviplata: map.get('payment_nequi_daviplata') || '',
      },
    };
  });

  // SUPERADMIN: update Wompi credentials (encrypted at rest via AES-256-GCM) and bank transfer instructions
  app.put('/admin/config', {
    preHandler: [requireRole(['SUPERADMIN'])],
    schema: {
      tags: ['Payments'],
      summary: 'Update Wompi gateway config encrypted in DB (Superadmin only)',
      body: z.object({
        enabled: z.boolean().optional(),
        wompiEnv: z.enum(['sandbox', 'production']).optional(),
        publicKey: z.string().trim().max(240).optional(),
        privateKey: z.string().trim().max(240).optional(),
        integritySecret: z.string().trim().max(240).optional(),
        eventsSecret: z.string().trim().max(240).optional(),
        clearSecrets: z.array(z.enum(['privateKey', 'integritySecret', 'eventsSecret'])).optional(),
        bancolombia: z.string().trim().max(1000).optional(),
        nequiDaviplata: z.string().trim().max(1000).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const b = request.body;
      const upsert = async (key: string, value: string, label: string, description: string, category = 'PASARELA') => {
        const existing = await SystemSetting.findOne({ where: { key } });
        if (existing) {
          existing.value = value;
          existing.isPublic = false;
          await existing.save();
        } else {
          await SystemSetting.create({ key, value, label, description, category, isPublic: false });
        }
      };

      if (b.publicKey !== undefined && b.publicKey !== '') {
        if (!/^pub_(test|prod)_[A-Za-z0-9]+$/.test(b.publicKey)) {
          return reply.code(400).send({ error: 'La Public Key de Wompi debe iniciar con pub_test_ o pub_prod_.' });
        }
        await upsert('wompi_public_key', b.publicKey, 'Wompi Public Key', 'Llave pública de Wompi Web Checkout');
      } else if (b.publicKey === '') {
        await upsert('wompi_public_key', '', 'Wompi Public Key', 'Llave pública de Wompi Web Checkout');
      }

      if (b.wompiEnv !== undefined) {
        await upsert('wompi_env', b.wompiEnv, 'Wompi Entorno', 'sandbox o production');
      }
      if (b.enabled !== undefined) {
        await upsert('wompi_enabled', b.enabled ? 'true' : 'false', 'Wompi Activo', 'Activa pasarela en línea');
      }

      const secretMap: Array<[string, string | undefined, 'privateKey' | 'integritySecret' | 'eventsSecret', string]> = [
        ['wompi_private_key', b.privateKey, 'privateKey', 'Wompi Private Key'],
        ['wompi_integrity_secret', b.integritySecret, 'integritySecret', 'Wompi Integrity Secret'],
        ['wompi_events_secret', b.eventsSecret, 'eventsSecret', 'Wompi Events Secret'],
      ];

      for (const [key, val, field, label] of secretMap) {
        if (b.clearSecrets?.includes(field)) {
          await upsert(key, '', label, 'Credencial cifrada de Wompi');
        } else if (val && val.length > 0) {
          await upsert(key, encryptSecret(val), label, 'Credencial cifrada de Wompi');
        }
      }

      if (b.bancolombia !== undefined) {
        await upsert('payment_bancolombia', b.bancolombia, 'Cuenta Bancolombia', 'Datos bancarios oficiales para consignaciones', 'PAGOS');
      }
      if (b.nequiDaviplata !== undefined) {
        await upsert('payment_nequi_daviplata', b.nequiDaviplata, 'Billeteras Digitales (Nequi / Daviplata)', 'Línea autorizada para pagos móviles inmediatos', 'PAGOS');
      }

      invalidateWompiConfigCache();
      const updated = await getEffectiveWompiConfig(true);

      return {
        success: true,
        enabled: updated.enabled,
        wompiEnv: updated.wompiEnv,
        publicKey: updated.publicKey,
        hasPrivateKey: Boolean(updated.privateKey),
        privateKeyHint: maskSecret(updated.privateKey),
        hasIntegritySecret: Boolean(updated.integritySecret),
        integritySecretHint: maskSecret(updated.integritySecret),
        hasEventsSecret: Boolean(updated.eventsSecret),
        eventsSecretHint: maskSecret(updated.eventsSecret),
        isConfigured: updated.isConfigured,
        gatewayActive: updated.isActive,
        source: updated.source,
      };
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'No se pudo guardar la configuración de la pasarela.' });
    }
  });

  // SUPERADMIN: verify live connectivity against Wompi merchant endpoint
  app.post('/admin/test', {
    preHandler: [requireRole(['SUPERADMIN'])],
    schema: {
      tags: ['Payments'],
      summary: 'Test Wompi public key connectivity (Superadmin only)',
      body: z.object({
        wompiEnv: z.enum(['sandbox', 'production']).optional(),
        publicKey: z.string().trim().max(240).optional(),
      }).optional(),
    },
  }, async (request) => {
    const cfg = await getEffectiveWompiConfig(true);
    return await testWompiConnection({
      wompiEnv: request.body?.wompiEnv || cfg.wompiEnv,
      publicKey: request.body?.publicKey || cfg.publicKey,
    });
  });

  // Create server-priced checkout session (Wompi signed redirect OR manual transfer reference)
  app.post('/checkout', {
    config: {
      rateLimit: { max: 20, timeWindow: '1 minute' },
    },
    schema: {
      tags: ['Payments'],
      summary: 'Initialize payment checkout for a reservation (deposit or full balance)',
      body: z.object({
        reservationId: z.string().min(1),
        paymentOption: z.enum(['DEPOSIT', 'FULL']).default('DEPOSIT'),
        guestEmail: z.string().trim().email().optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { reservationId, paymentOption } = request.body;
      const providedEmail = request.body.guestEmail?.trim().toLowerCase();
      const isUser = await isActiveUserRequest(request);
      const isStaff = isUser && (STAFF_ROLES as readonly string[]).includes(request.user.role);

      const outcome = await sequelize.transaction(async (t) => {
        const include = [{ model: Guest }];
        let reservation = await Reservation.findByPk(reservationId.trim(), {
          include,
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!reservation) {
          reservation = await Reservation.findOne({
            where: { reservationCode: reservationId.trim().toUpperCase() },
            include,
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
        }
        if (!reservation) {
          return { error: { code: 404, message: 'Reserva no encontrada.' } };
        }

        const ownerEmail = reservation.guest?.email?.trim().toLowerCase();
        const isOwnerJwt =
          isUser &&
          ((reservation.userId && reservation.userId === request.user.id) ||
            (ownerEmail && request.user.email.toLowerCase() === ownerEmail));
        const emailMatches = Boolean(providedEmail && ownerEmail && providedEmail === ownerEmail);

        if (!isStaff && !isOwnerJwt && !emailMatches) {
          return {
            error: {
              code: 403,
              message: 'Confirma el correo electrónico asociado a la reserva o inicia sesión para pagar.',
            },
          };
        }
        if (reservation.status === 'CANCELADA') {
          return { error: { code: 409, message: 'Esta reserva ya fue cancelada.' } };
        }
        if (
          reservation.status === 'PENDIENTE' &&
          reservation.expiresAt &&
          new Date(reservation.expiresAt).getTime() < Date.now()
        ) {
          return { error: { code: 409, message: 'El tiempo de reserva expiró. Crea una nueva solicitud.' } };
        }

        const approvedPaid =
          (await Payment.sum('amount', {
            where: { reservationId: reservation.id, status: 'APROBADO' },
            transaction: t,
          })) || 0;

        const remainingBalance = Math.max(0, Math.round(Number(reservation.totalPrice) - approvedPaid));
        if (remainingBalance <= 0) {
          return { error: { code: 409, message: 'Esta reserva ya está pagada en su totalidad.' } };
        }

        const requiredDepositRemaining = Math.max(
          0,
          Math.round(Number(reservation.depositRequired || reservation.totalPrice * 0.5) - approvedPaid)
        );
        const amount =
          paymentOption === 'FULL' || requiredDepositRemaining <= 0
            ? remainingBalance
            : requiredDepositRemaining;

        const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
        const reference = `${reservation.reservationCode}-${suffix}`;
        const wompiCfg = await getEffectiveWompiConfig();
        const wompiEnabled = wompiCfg.isActive;

        const payment = await Payment.create(
          {
            reservationId: reservation.id,
            amount,
            method: wompiEnabled ? 'WOMPI' : 'TRANSFERENCIA',
            status: 'PENDIENTE',
            transactionId: reference,
          },
          { transaction: t }
        );

        await logReservationEvent(
          {
            reservationId: reservation.id,
            action: 'PAYMENT_CHECKOUT_CREATED',
            fromStatus: reservation.status,
            toStatus: reservation.status,
            actor: 'GUEST',
            metadata: { paymentId: payment.id, reference, amount, paymentOption, gateway: wompiEnabled ? 'wompi' : 'manual' },
          },
          t
        );

        if (wompiEnabled) {
          const expirationTime = reservation.expiresAt
            ? new Date(reservation.expiresAt).toISOString()
            : undefined;
          const wompi = buildWompiCheckoutPayload({
            reference,
            amountCop: amount,
            reservationCode: reservation.reservationCode,
            customerEmail: reservation.guest?.email,
            customerName: reservation.guest?.fullName,
            customerPhone: reservation.guest?.phone,
            expirationTime,
          }, wompiCfg);
          return {
            gateway: 'wompi',
            paymentId: payment.id,
            amount,
            ...wompi,
          };
        }

        const bankSettings = await SystemSetting.findAll({
          where: { key: ['payment_bancolombia', 'payment_nequi_daviplata'] },
          transaction: t,
        });
        const map = new Map(bankSettings.map((s) => [s.key, s.value]));

        return {
          gateway: 'manual',
          paymentId: payment.id,
          reference,
          amount,
          currency: 'COP',
          bankTransfer: {
            bancolombia: map.get('payment_bancolombia') || null,
            nequiDaviplata: map.get('payment_nequi_daviplata') || null,
          },
        };
      });

      if ('error' in outcome && outcome.error) {
        return reply.code(outcome.error.code).send({ success: false, error: outcome.error.message });
      }
      return reply.code(201).send({ success: true, ...outcome });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error al iniciar el pago.' });
    }
  });

  // Signed, idempotent Wompi webhook receiver
  app.post('/wompi/webhook', {
    schema: {
      tags: ['Payments'],
      summary: 'Receive and verify signed Wompi webhook events',
    },
  }, async (request, reply) => {
    const wompiCfg = await getEffectiveWompiConfig();
    if (!wompiCfg.isConfigured) {
      return reply.code(503).send({ error: 'Wompi gateway is not configured' });
    }

    const body = request.body as any;
    const headerChecksum = request.headers['x-event-checksum'] as string | undefined;

    if (!verifyWompiWebhookChecksum(body, headerChecksum, wompiCfg)) {
      request.log.warn('Rejected Wompi webhook with invalid checksum');
      return reply.code(401).send({ error: 'Invalid webhook signature' });
    }

    if (body?.event !== 'transaction.updated') {
      return reply.code(200).send({ received: true, ignored: body?.event || 'unknown' });
    }

    const tx = body?.data?.transaction;
    if (!tx?.reference || !tx?.status) {
      return reply.code(400).send({ error: 'Malformed transaction payload' });
    }

    try {
      const outcome = await sequelize.transaction(async (t) => {
        const payment = await Payment.findOne({
          where: { transactionId: String(tx.reference) },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        if (!payment) {
          return { notFound: true };
        }

        // Amount guard: strictly require numeric finite amount_in_cents matching expected COP cents
        const expectedCents = Math.round(Number(payment.amount)) * 100;
        if (
          typeof tx.amount_in_cents !== 'number' ||
          !Number.isFinite(tx.amount_in_cents) ||
          tx.amount_in_cents !== expectedCents
        ) {
          await logReservationEvent(
            {
              reservationId: payment.reservationId,
              action: 'WEBHOOK_AMOUNT_MISMATCH',
              actor: 'WOMPI_WEBHOOK',
              metadata: { paymentId: payment.id, expectedCents, receivedCents: tx.amount_in_cents ?? null },
            },
            t
          );
          return { mismatch: true };
        }

        const nextStatus = mapWompiTransactionStatus(tx.status);
        // Idempotent guard: never downgrade an already approved or refunded payment
        if (payment.status === 'APROBADO' || payment.status === 'REEMBOLSADO') {
          return { idempotent: true, status: payment.status };
        }
        if (payment.status === nextStatus) {
          return { idempotent: true, status: payment.status };
        }

        payment.status = nextStatus;
        payment.method = mapWompiPaymentMethod(tx.payment_method_type);
        await payment.save({ transaction: t });

        await logReservationEvent(
          {
            reservationId: payment.reservationId,
            action: `WEBHOOK_PAYMENT_${nextStatus}`,
            actor: 'WOMPI_WEBHOOK',
            metadata: {
              paymentId: payment.id,
              wompiTransactionId: tx.id,
              wompiStatus: tx.status,
              reference: tx.reference,
            },
          },
          t
        );

        const syncedRes = await syncReservationAndGuestFinancials(payment.reservationId, t);
        return {
          processed: true,
          status: nextStatus,
          paymentId: payment.id,
          amount: payment.amount,
          reservationId: payment.reservationId,
          reservationCode: syncedRes?.reservationCode || null,
          method: payment.method,
        };
      });

      if ('mismatch' in outcome && outcome.mismatch) {
        return reply.code(400).send({ error: 'Transaction amount mismatch' });
      }
      if ('processed' in outcome && outcome.processed && outcome.status === 'APROBADO') {
        emitN8nEvent('payment.approved', {
          paymentId: outcome.paymentId,
          reservationId: outcome.reservationId,
          reservationCode: outcome.reservationCode,
          amount: outcome.amount,
          method: outcome.method,
          source: 'WOMPI_WEBHOOK',
        });
      }
      return reply.code(200).send({ received: true, ...outcome });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Webhook processing error' });
    }
  });

  // Refund an approved payment (Admin only)
  app.post('/:id/refund', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Payments'],
      summary: 'Mark an approved payment as refunded and sync reservation balance',
      params: z.object({ id: z.string() }),
      body: z.object({
        reason: z.string().max(240).optional(),
      }).optional(),
    },
  }, async (request, reply) => {
    try {
      const outcome = await sequelize.transaction(async (t) => {
        const payment = await Payment.findByPk(request.params.id, { transaction: t, lock: t.LOCK.UPDATE });
        if (!payment) return { error: { code: 404, message: 'Pago no encontrado.' } };
        if (payment.status !== 'APROBADO') {
          return { error: { code: 409, message: 'Solo se pueden reembolsar pagos aprobados.' } };
        }

        payment.status = 'REEMBOLSADO';
        await payment.save({ transaction: t });

        await logReservationEvent(
          {
            reservationId: payment.reservationId,
            action: 'PAYMENT_REFUNDED',
            actor: request.user.role,
            metadata: { paymentId: payment.id, amount: payment.amount, reason: request.body?.reason || null },
          },
          t
        );

        await syncReservationAndGuestFinancials(payment.reservationId, t);
        return { payment };
      });

      if ('error' in outcome && outcome.error) {
        return reply.code(outcome.error.code).send({ success: false, error: outcome.error.message });
      }
      return reply.send({ success: true, payment: outcome.payment });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error al reembolsar el pago.' });
    }
  });

  // GET ALL REAL PERSISTED PAYMENTS (Staff)
  app.get('/', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Payments'],
      summary: 'Get all persisted payment records',
    },
  }, async (request, reply) => {
    try {
      return await Payment.findAll({
        include: [
          {
            model: Reservation,
            include: [
              { model: Guest, attributes: ['id', 'fullName', 'phone', 'email'] },
              { model: Property, attributes: ['id', 'name'] },
            ],
          },
        ],
        order: [['createdAt', 'DESC']],
      });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Internal Server Error' });
    }
  });

  // CREATE MANUAL PAYMENT (Staff/Admin)
  app.post('/', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Payments'],
      summary: 'Record a manual payment and synchronize reservation balance/status',
      body: z.object({
        reservationId: z.string().min(1),
        amount: z.coerce.number().positive(),
        method: z.string().min(2).default('TRANSFERENCIA'),
        status: z.enum(['PENDIENTE', 'APROBADO', 'RECHAZADO', 'REEMBOLSADO']).default('PENDIENTE'),
        transactionId: z.string().optional(),
        receiptUrl: z.string().optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const isAdmin = (ADMIN_ROLES as readonly string[]).includes(request.user.role);
      if (!isAdmin && request.body.status !== 'PENDIENTE') {
        return reply.code(403).send({
          error: 'Solo un Administrador puede registrar pagos aprobados o reembolsados directamente.',
        });
      }
      if (!isSafeReceiptUrl(request.body.receiptUrl)) {
        return reply.code(400).send({ error: 'La URL del comprobante debe iniciar con https:// o /uploads/.' });
      }

      const outcome = await sequelize.transaction(async (t) => {
        const reservation = await Reservation.findByPk(request.body.reservationId, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!reservation) {
          return { error: { code: 404, message: 'Reserva no encontrada.' } };
        }
        if (reservation.status === 'CANCELADA') {
          return { error: { code: 409, message: 'No se pueden registrar pagos para una reserva cancelada.' } };
        }

        if (request.body.transactionId?.trim()) {
          const dup = await Payment.findOne({
            where: { transactionId: request.body.transactionId.trim() },
            transaction: t,
          });
          if (dup) {
            return { error: { code: 409, message: 'Ya existe un pago con ese número de referencia.' } };
          }
        }

        const payment = await Payment.create(
          {
            ...request.body,
            amount: Math.round(request.body.amount),
            transactionId: request.body.transactionId?.trim() || null,
          },
          { transaction: t }
        );

        await logReservationEvent(
          {
            reservationId: reservation.id,
            action: 'MANUAL_PAYMENT_RECORDED',
            actor: request.user.role,
            metadata: { paymentId: payment.id, amount: payment.amount, method: payment.method, status: payment.status },
          },
          t
        );

        const syncedRes = await syncReservationAndGuestFinancials(reservation.id, t);
        return { payment, reservationCode: syncedRes?.reservationCode || null };
      });

      if ('error' in outcome && outcome.error) {
        return reply.code(outcome.error.code).send({ error: outcome.error.message });
      }
      if (outcome.payment.status === 'APROBADO') {
        emitN8nEvent('payment.approved', {
          paymentId: outcome.payment.id,
          reservationId: outcome.payment.reservationId,
          reservationCode: outcome.reservationCode,
          amount: outcome.payment.amount,
          method: outcome.payment.method,
          source: request.user.role,
        });
      }
      return reply.code(201).send(outcome.payment);
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error recording payment' });
    }
  });

  // UPDATE PAYMENT STATUS (Admin only)
  app.put('/:id/status', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Payments'],
      summary: 'Update payment status and sync reservation balance',
      params: z.object({ id: z.string() }),
      body: z.object({
        status: z.enum(['PENDIENTE', 'APROBADO', 'RECHAZADO', 'REEMBOLSADO']),
      }),
    },
  }, async (request, reply) => {
    try {
      const { id } = request.params;
      if (id.startsWith('PAY-')) {
        return reply.code(400).send({
          error: 'Este registro es solo una referencia pendiente. Registra un pago real primero.',
        });
      }

      const updated = await sequelize.transaction(async (t) => {
        const payment = await Payment.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
        if (!payment) return null;

        const prevStatus = payment.status;
        if (request.body.status === prevStatus) {
          return { payment, prevStatus, reservationCode: null };
        }
        const allowed = ALLOWED_PAYMENT_TRANSITIONS[prevStatus] || [];
        if (!allowed.includes(request.body.status)) {
          return { invalidTransition: true, prevStatus };
        }
        payment.status = request.body.status;
        await payment.save({ transaction: t });

        await logReservationEvent(
          {
            reservationId: payment.reservationId,
            action: 'PAYMENT_STATUS_CHANGED',
            fromStatus: prevStatus,
            toStatus: payment.status,
            actor: request.user.role,
            metadata: { paymentId: payment.id },
          },
          t
        );

        const syncedRes = await syncReservationAndGuestFinancials(payment.reservationId, t);
        return { payment, prevStatus, reservationCode: syncedRes?.reservationCode || null };
      });

      if (!updated) {
        return reply.code(404).send({ error: 'Payment not found' });
      }
      if ('invalidTransition' in updated && updated.invalidTransition) {
        return reply.code(409).send({
          error: `Transición de pago inválida desde ${updated.prevStatus} hacia ${request.body.status}.`,
        });
      }
      if (!updated.payment) {
        return reply.code(404).send({ error: 'Payment not found' });
      }
      if (updated.prevStatus !== 'APROBADO' && updated.payment.status === 'APROBADO') {
        emitN8nEvent('payment.approved', {
          paymentId: updated.payment.id,
          reservationId: updated.payment.reservationId,
          reservationCode: updated.reservationCode,
          amount: updated.payment.amount,
          method: updated.payment.method,
          source: request.user.role,
        });
      }
      return reply.send(updated.payment);
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error updating payment status' });
    }
  });
};
