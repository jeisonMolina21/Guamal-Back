import { Op, Transaction } from 'sequelize';
import { Reservation } from '../database/models/Reservation';
import { Payment } from '../database/models/Payment';
import { Guest } from '../database/models/Guest';

const CONFIRMED_STATUSES = ['CONFIRMADA', 'CHECK_IN', 'COMPLETADA'];

/**
 * Recalculates reservation balanceDue, auto-promotes PENDIENTE -> CONFIRMADA when
 * approved payments cover depositRequired, clears expiresAt on confirmation, and
 * recomputes Guest.totalStays & Guest.totalSpent from persisted database truth.
 */
export async function syncReservationAndGuestFinancials(
  reservationId: string,
  transaction: Transaction
): Promise<Reservation | null> {
  const reservation = await Reservation.findByPk(reservationId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!reservation) return null;

  const approvedSum =
    (await Payment.sum('amount', {
      where: { reservationId: reservation.id, status: 'APROBADO' },
      transaction,
    })) || 0;

  const totalPrice = Number(reservation.totalPrice) || 0;
  const depositRequired = Number(reservation.depositRequired) || 0;
  reservation.balanceDue = Math.max(0, Math.round(totalPrice - approvedSum));

  if (
    reservation.status === 'PENDIENTE' &&
    depositRequired > 0 &&
    approvedSum >= depositRequired
  ) {
    // Re-check overlap conflict before auto-promoting an expired hold
    const now = new Date();
    const { parseAssignedPropertyIds } = await import('./dates');
    const targetIds = new Set(parseAssignedPropertyIds(reservation.assignedPropertyIds, reservation.propertyId));
    const conflicting = await Reservation.findAll({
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
      transaction,
    });
    const hasConflict = conflicting.some((other) =>
      parseAssignedPropertyIds(other.assignedPropertyIds, other.propertyId).some((pid) => targetIds.has(pid))
    );
    if (!hasConflict) {
      reservation.status = 'CONFIRMADA';
      reservation.expiresAt = null;
    }
  } else if (CONFIRMED_STATUSES.includes(reservation.status) || reservation.status === 'CANCELADA') {
    reservation.expiresAt = null;
  }

  await reservation.save({ transaction });
  await syncGuestStats(reservation.guestId, transaction);
  return reservation;
}

/**
 * Recomputes Guest.totalStays and Guest.totalSpent from actual confirmed/completed bookings and approved payments.
 */
export async function syncGuestStats(guestId: string, transaction: Transaction): Promise<void> {
  const guest = await Guest.findByPk(guestId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!guest) return;

  const confirmedReservations = await Reservation.findAll({
    where: {
      guestId,
      status: { [Op.in]: CONFIRMED_STATUSES },
    },
    attributes: ['id'],
    transaction,
  });

  const allGuestReservations = await Reservation.findAll({
    where: { guestId },
    attributes: ['id'],
    transaction,
  });

  const resIds = allGuestReservations.map((r) => r.id);
  const totalSpent =
    resIds.length > 0
      ? (await Payment.sum('amount', {
          where: {
            reservationId: { [Op.in]: resIds },
            status: 'APROBADO',
          },
          transaction,
        })) || 0
      : 0;

  guest.totalStays = confirmedReservations.length;
  guest.totalSpent = Math.round(totalSpent);
  await guest.save({ transaction });
}
