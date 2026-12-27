import { Op, Transaction } from 'sequelize';
import { sequelize } from '../database/sequelize';
import { Reservation } from '../database/models/Reservation';
import { ReservationAuditLog } from '../database/models/ReservationAuditLog';
import { Payment } from '../database/models/Payment';
import { syncGuestStats } from './reservationLedger';

export const ALLOWED_STATUS_TRANSITIONS: Record<string, string[]> = {
  PENDIENTE: ['PENDIENTE', 'CONFIRMADA', 'CANCELADA'],
  CONFIRMADA: ['CONFIRMADA', 'CHECK_IN', 'CANCELADA'],
  CHECK_IN: ['CHECK_IN', 'COMPLETADA'],
  COMPLETADA: ['COMPLETADA'],
  CANCELADA: ['CANCELADA'],
};

export function canTransitionStatus(from: string, to: string): boolean {
  const allowed = ALLOWED_STATUS_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

export async function logReservationEvent(
  params: {
    reservationId: string;
    action: string;
    fromStatus?: string | null;
    toStatus?: string | null;
    actor?: string;
    metadata?: Record<string, any> | string | null;
  },
  transaction?: Transaction
): Promise<void> {
  await ReservationAuditLog.create(
    {
      reservationId: params.reservationId,
      action: params.action,
      fromStatus: params.fromStatus ?? null,
      toStatus: params.toStatus ?? null,
      actor: params.actor ?? 'SYSTEM',
      metadata:
        params.metadata == null
          ? null
          : typeof params.metadata === 'string'
            ? params.metadata
            : JSON.stringify(params.metadata),
    },
    transaction ? { transaction } : undefined
  );
}

/**
 * Cancellation policy calculator (Colombian hospitality default):
 * - >= 72h before check-in (15:00 America/Bogota): 100% refundable (0 penalty)
 * - 24h..72h before check-in: 50% of deposit retained
 * - < 24h or already past check-in: 100% of paid deposit retained
 */
export function calculateCancellationOutcome(checkInDate: string, paidAmount: number): {
  hoursBeforeCheckIn: number;
  refundPercent: number;
  refundAmount: number;
  penaltyAmount: number;
  policyLabel: string;
} {
  const checkInAt = new Date(`${checkInDate}T15:00:00-05:00`).getTime();
  const hoursBefore = Math.round((checkInAt - Date.now()) / (1000 * 60 * 60));

  let refundPercent = 0;
  let policyLabel = 'Cancelación con menos de 24 horas: retención del 100% de lo abonado.';
  if (hoursBefore >= 72) {
    refundPercent = 100;
    policyLabel = 'Cancelación gratuita (>= 72 horas antes del check-in).';
  } else if (hoursBefore >= 24) {
    refundPercent = 50;
    policyLabel = 'Cancelación entre 24 y 72 horas antes del check-in: reembolso del 50% de lo abonado.';
  }

  const paid = Math.max(0, Math.round(paidAmount));
  const refundAmount = Math.round((paid * refundPercent) / 100);
  return {
    hoursBeforeCheckIn: hoursBefore,
    refundPercent,
    refundAmount,
    penaltyAmount: Math.max(0, paid - refundAmount),
    policyLabel,
  };
}

/**
 * Cancels all PENDIENTE reservations whose 30-min payment hold has expired,
 * freeing inventory atomically and recording an audit trail entry.
 */
export async function expireStaleReservations(): Promise<number> {
  const now = new Date();
  return await sequelize.transaction(async (t) => {
    const stale = await Reservation.findAll({
      where: {
        status: 'PENDIENTE',
        expiresAt: { [Op.ne]: null, [Op.lt]: now },
      },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (stale.length === 0) return 0;

    let expiredCount = 0;
    for (const res of stale) {
      const approvedPaid =
        (await Payment.sum('amount', {
          where: { reservationId: res.id, status: 'APROBADO' },
          transaction: t,
        })) || 0;

      // Never expire a reservation that already has an approved deposit
      if (approvedPaid > 0 && approvedPaid >= Number(res.depositRequired || 0)) {
        res.status = 'CONFIRMADA';
        res.expiresAt = null;
        await res.save({ transaction: t });
        await syncGuestStats(res.guestId, t);
        await logReservationEvent(
          {
            reservationId: res.id,
            action: 'AUTO_CONFIRMED_ON_SWEEP',
            fromStatus: 'PENDIENTE',
            toStatus: 'CONFIRMADA',
            actor: 'HOLD_EXPIRY_WORKER',
            metadata: { approvedPaid },
          },
          t
        );
        continue;
      }

      res.status = 'CANCELADA';
      res.expiresAt = null;
      const suffix = 'Expirada automáticamente por tiempo límite de pago.';
      res.notes = res.notes ? `${res.notes} | ${suffix}` : suffix;
      await res.save({ transaction: t });
      await syncGuestStats(res.guestId, t);
      await logReservationEvent(
        {
          reservationId: res.id,
          action: 'HOLD_EXPIRED',
          fromStatus: 'PENDIENTE',
          toStatus: 'CANCELADA',
          actor: 'HOLD_EXPIRY_WORKER',
        },
        t
      );
      expiredCount++;
    }

    return expiredCount;
  });
}
