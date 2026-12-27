import crypto from 'crypto';
import { env } from '../../config/env';

export function isWompiConfigured(): boolean {
  return Boolean(
    env.WOMPI_PUBLIC_KEY.trim() &&
      env.WOMPI_INTEGRITY_SECRET.trim() &&
      env.WOMPI_EVENTS_SECRET.trim()
  );
}

/**
 * Generates Wompi Colombia Web Checkout integrity signature:
 * SHA-256(reference + amountInCents + currency + [expirationTime] + integritySecret)
 */
export function buildWompiIntegritySignature(params: {
  reference: string;
  amountInCents: number;
  currency?: string;
  expirationTime?: string;
}): string {
  const currency = params.currency || 'COP';
  const raw =
    params.reference +
    String(params.amountInCents) +
    currency +
    (params.expirationTime || '') +
    env.WOMPI_INTEGRITY_SECRET.trim();

  return crypto.createHash('sha256').update(raw).digest('hex');
}

/**
 * Builds the signed redirect URL for Wompi Web Checkout (supports PSE, Nequi, Bancolombia, Cards).
 */
export function buildWompiCheckoutPayload(params: {
  reference: string;
  amountCop: number;
  reservationCode: string;
  customerEmail?: string;
  customerName?: string;
  customerPhone?: string;
  expirationTime?: string;
}) {
  const amountInCents = Math.round(params.amountCop) * 100;
  const currency = 'COP';
  const signature = buildWompiIntegritySignature({
    reference: params.reference,
    amountInCents,
    currency,
    expirationTime: params.expirationTime,
  });
  const redirectUrl = `${env.PUBLIC_SITE_URL.replace(/\/$/, '')}/reservar/confirmacion?code=${encodeURIComponent(
    params.reservationCode
  )}&ref=${encodeURIComponent(params.reference)}`;

  const query = new URLSearchParams({
    'public-key': env.WOMPI_PUBLIC_KEY.trim(),
    currency,
    'amount-in-cents': String(amountInCents),
    reference: params.reference,
    'signature:integrity': signature,
    'redirect-url': redirectUrl,
  });
  if (params.expirationTime) query.set('expiration-time', params.expirationTime);
  if (params.customerEmail) query.set('customer-data:email', params.customerEmail);
  if (params.customerName) query.set('customer-data:full-name', params.customerName);
  if (params.customerPhone) query.set('customer-data:phone-number', params.customerPhone.replace(/[^\d]/g, ''));

  return {
    checkoutUrl: `https://checkout.wompi.co/p/?${query.toString()}`,
    publicKey: env.WOMPI_PUBLIC_KEY.trim(),
    currency,
    amountInCents,
    reference: params.reference,
    signature,
    redirectUrl,
    expirationTime: params.expirationTime || null,
    wompiEnv: env.WOMPI_ENV,
  };
}

function getNestedValue(obj: any, path: string): string {
  const value = path.split('.').reduce((acc: any, key: string) => (acc != null ? acc[key] : undefined), obj);
  return value == null ? '' : String(value);
}

/**
 * Validates incoming Wompi webhook event checksum dynamically from `signature.properties`
 * using constant-time comparison (`crypto.timingSafeEqual`).
 */
export function verifyWompiWebhookChecksum(body: any, headerChecksum?: string): boolean {
  const secret = env.WOMPI_EVENTS_SECRET.trim();
  if (!secret) return false;

  const incoming = String(headerChecksum || body?.signature?.checksum || '').trim().toLowerCase();
  const properties: unknown = body?.signature?.properties;
  const timestamp = body?.timestamp;

  if (!incoming || !Array.isArray(properties) || properties.length === 0 || timestamp == null) {
    return false;
  }

  let raw = '';
  for (const propPath of properties) {
    if (typeof propPath !== 'string') return false;
    const fromData = getNestedValue(body?.data, propPath);
    raw += fromData !== '' ? fromData : getNestedValue(body, propPath);
  }
  raw += String(timestamp);
  raw += secret;

  const computed = crypto.createHash('sha256').update(raw).digest('hex').toLowerCase();
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(incoming, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function mapWompiTransactionStatus(status: string): 'APROBADO' | 'PENDIENTE' | 'RECHAZADO' {
  switch (String(status).toUpperCase()) {
    case 'APPROVED':
      return 'APROBADO';
    case 'DECLINED':
    case 'ERROR':
    case 'VOIDED':
      return 'RECHAZADO';
    default:
      return 'PENDIENTE';
  }
}

export function mapWompiPaymentMethod(type?: string): string {
  const t = String(type || '').toUpperCase();
  if (t.includes('NEQUI')) return 'WOMPI_NEQUI';
  if (t.includes('PSE')) return 'WOMPI_PSE';
  if (t.includes('BANCOLOMBIA')) return 'WOMPI_BANCOLOMBIA';
  if (t.includes('CARD')) return 'WOMPI_TARJETA';
  return t ? `WOMPI_${t}` : 'WOMPI';
}

export async function fetchWompiTransaction(transactionId: string): Promise<any | null> {
  const baseUrl =
    env.WOMPI_ENV === 'production'
      ? 'https://production.wompi.co/v1'
      : 'https://sandbox.wompi.co/v1';

  const res = await fetch(`${baseUrl}/transactions/${encodeURIComponent(transactionId)}`, {
    headers: env.WOMPI_PRIVATE_KEY.trim()
      ? { Authorization: `Bearer ${env.WOMPI_PRIVATE_KEY.trim()}` }
      : undefined,
  });
  if (!res.ok) return null;
  const json = await res.json();
  return json?.data || null;
}
