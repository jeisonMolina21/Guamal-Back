import crypto from 'crypto';
import { Reservation } from '../database/models/Reservation';
import { Transaction } from 'sequelize';
import { APP_TIMEZONE } from '../constants';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates that a string is a real YYYY-MM-DD calendar date (no timestamps, no 2026-02-31).
 */
export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Current calendar date (YYYY-MM-DD) in Colombia time (America/Bogota, UTC-5).
 */
export function todayInBogota(): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: APP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(new Date());
}

/**
 * Adds an integer number of days to a valid YYYY-MM-DD date in UTC.
 */
export function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/**
 * Integer number of nights between two valid YYYY-MM-DD dates.
 */
export function diffNights(checkIn: string, checkOut: string): number {
  const [y1, m1, d1] = checkIn.split('-').map(Number);
  const [y2, m2, d2] = checkOut.split('-').map(Number);
  const utc1 = Date.UTC(y1, m1 - 1, d1);
  const utc2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((utc2 - utc1) / (1000 * 60 * 60 * 24));
}

/**
 * Safely parses JSON array stored in Reservation.assignedPropertyIds.
 */
export function parseAssignedPropertyIds(raw: string | null | undefined, primaryId?: string | null): string[] {
  const ids = new Set<string>();
  if (primaryId) ids.add(primaryId);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) ids.add(item.trim());
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return Array.from(ids);
}

/**
 * Generates a collision-checked reservation code (VMCJ-XXXXXX).
 */
export async function generateUniqueReservationCode(transaction: Transaction): Promise<string> {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (let attempt = 0; attempt < 8; attempt++) {
    const bytes = crypto.randomBytes(6);
    let suffix = '';
    for (let i = 0; i < 6; i++) {
      suffix += alphabet[bytes[i] % alphabet.length];
    }
    const candidate = `VMCJ-${suffix}`;
    const existing = await Reservation.findOne({
      where: { reservationCode: candidate },
      attributes: ['id'],
      transaction,
    });
    if (!existing) return candidate;
  }
  return `VMCJ-${Date.now().toString(36).toUpperCase().slice(-6)}`;
}
