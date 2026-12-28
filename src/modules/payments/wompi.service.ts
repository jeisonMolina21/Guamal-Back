import crypto from 'crypto';
import { env } from '../../config/env';
import { SystemSetting } from '../../database/models/SystemSetting';
import { decryptSecret } from '../../utils/secrets';

export const WOMPI_SETTING_KEYS = [
  'wompi_enabled',
  'wompi_env',
  'wompi_public_key',
  'wompi_private_key',
  'wompi_integrity_secret',
  'wompi_events_secret',
] as const;

export interface WompiConfig {
  enabled: boolean;
  wompiEnv: 'sandbox' | 'production';
  publicKey: string;
  privateKey: string;
  integritySecret: string;
  eventsSecret: string;
  isConfigured: boolean;
  isActive: boolean;
  source: 'db' | 'env' | 'none';
}

const CACHE_TTL_MS = 10_000;
let cachedConfig: { value: WompiConfig; expiresAt: number } | null = null;

export function invalidateWompiConfigCache(): void {
  cachedConfig = null;
}

export async function getEffectiveWompiConfig(forceRefresh = false): Promise<WompiConfig> {
  if (!forceRefresh && cachedConfig && cachedConfig.expiresAt > Date.now()) {
    return cachedConfig.value;
  }

  let rows: SystemSetting[] = [];
  try {
    rows = await SystemSetting.findAll({
      where: { key: [...WOMPI_SETTING_KEYS] },
    });
  } catch {
    rows = [];
  }

  const map = new Map(rows.map((r) => [r.key, r.value]));
  const hasDbAny = rows.length > 0;

  const dbPublicKey = (map.get('wompi_public_key') || '').trim();
  const dbPrivateKey = decryptSecret(map.get('wompi_private_key'));
  const dbIntegrity = decryptSecret(map.get('wompi_integrity_secret'));
  const dbEvents = decryptSecret(map.get('wompi_events_secret'));
  const dbEnvRaw = map.get('wompi_env');
  const dbEnabledRaw = map.get('wompi_enabled');

  const publicKey = dbPublicKey || env.WOMPI_PUBLIC_KEY.trim();
  const privateKey = dbPrivateKey || env.WOMPI_PRIVATE_KEY.trim();
  const integritySecret = dbIntegrity || env.WOMPI_INTEGRITY_SECRET.trim();
  const eventsSecret = dbEvents || env.WOMPI_EVENTS_SECRET.trim();
  const wompiEnv: 'sandbox' | 'production' =
    dbEnvRaw === 'production' || dbEnvRaw === 'sandbox' ? dbEnvRaw : env.WOMPI_ENV;

  const isConfigured = Boolean(publicKey && integritySecret && eventsSecret);
  const enabled = dbEnabledRaw !== undefined ? dbEnabledRaw === 'true' || dbEnabledRaw === '1' : isConfigured;
  const source: WompiConfig['source'] = hasDbAny && (dbPublicKey || dbIntegrity || dbEvents || dbEnabledRaw !== undefined)
    ? 'db'
    : env.WOMPI_PUBLIC_KEY.trim() || env.WOMPI_INTEGRITY_SECRET.trim()
      ? 'env'
      : 'none';

  const value: WompiConfig = {
    enabled,
    wompiEnv,
    publicKey,
    privateKey,
    integritySecret,
    eventsSecret,
    isConfigured,
    isActive: enabled && isConfigured,
    source,
  };

  cachedConfig = { value, expiresAt: Date.now() + CACHE_TTL_MS };
  return value;
}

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
export function buildWompiIntegritySignature(
  params: {
    reference: string;
    amountInCents: number;
    currency?: string;
    expirationTime?: string;
  },
  cfg?: Pick<WompiConfig, 'integritySecret'>
): string {
  const currency = params.currency || 'COP';
  const secret = (cfg?.integritySecret ?? env.WOMPI_INTEGRITY_SECRET).trim();
  const raw =
    params.reference +
    String(params.amountInCents) +
    currency +
    (params.expirationTime || '') +
    secret;

  return crypto.createHash('sha256').update(raw).digest('hex');
}

/**
 * Builds the signed redirect URL for Wompi Web Checkout (supports PSE, Nequi, Bancolombia, Cards).
 */
export function buildWompiCheckoutPayload(
  params: {
    reference: string;
    amountCop: number;
    reservationCode: string;
    customerEmail?: string;
    customerName?: string;
    customerPhone?: string;
    expirationTime?: string;
  },
  cfg?: Pick<WompiConfig, 'publicKey' | 'integritySecret' | 'wompiEnv'>
) {
  const publicKey = (cfg?.publicKey ?? env.WOMPI_PUBLIC_KEY).trim();
  const integritySecret = (cfg?.integritySecret ?? env.WOMPI_INTEGRITY_SECRET).trim();
  const wompiEnv = cfg?.wompiEnv ?? env.WOMPI_ENV;

  const amountInCents = Math.round(params.amountCop) * 100;
  const currency = 'COP';
  const signature = buildWompiIntegritySignature(
    {
      reference: params.reference,
      amountInCents,
      currency,
      expirationTime: params.expirationTime,
    },
    { integritySecret }
  );
  const redirectUrl = `${env.PUBLIC_SITE_URL.replace(/\/$/, '')}/reservar/confirmacion?code=${encodeURIComponent(
    params.reservationCode
  )}&ref=${encodeURIComponent(params.reference)}`;

  const query = new URLSearchParams({
    'public-key': publicKey,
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
    publicKey,
    currency,
    amountInCents,
    reference: params.reference,
    signature,
    redirectUrl,
    expirationTime: params.expirationTime || null,
    wompiEnv,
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
export function verifyWompiWebhookChecksum(
  body: any,
  headerChecksum?: string,
  cfg?: Pick<WompiConfig, 'eventsSecret'>
): boolean {
  const secret = (cfg?.eventsSecret ?? env.WOMPI_EVENTS_SECRET).trim();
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

export async function fetchWompiTransaction(
  transactionId: string,
  cfg?: Pick<WompiConfig, 'wompiEnv' | 'privateKey'>
): Promise<any | null> {
  const wompiEnv = cfg?.wompiEnv ?? env.WOMPI_ENV;
  const privateKey = (cfg?.privateKey ?? env.WOMPI_PRIVATE_KEY).trim();
  const baseUrl =
    wompiEnv === 'production'
      ? 'https://production.wompi.co/v1'
      : 'https://sandbox.wompi.co/v1';

  const res = await fetch(`${baseUrl}/transactions/${encodeURIComponent(transactionId)}`, {
    headers: privateKey ? { Authorization: `Bearer ${privateKey}` } : undefined,
  });
  if (!res.ok) return null;
  const json = await res.json();
  return json?.data || null;
}

/**
 * Safely checks connectivity against Wompi's merchant public endpoint (no charges, no secret exposure).
 */
export async function testWompiConnection(cfg: Pick<WompiConfig, 'wompiEnv' | 'publicKey'>): Promise<{
  ok: boolean;
  merchantName?: string;
  acceptedPaymentMethods?: string[];
  wompiEnv: 'sandbox' | 'production';
  error?: string;
}> {
  if (!cfg.publicKey.trim()) {
    return { ok: false, wompiEnv: cfg.wompiEnv, error: 'Ingresa primero la Public Key de Wompi.' };
  }
  const baseUrl =
    cfg.wompiEnv === 'production'
      ? 'https://production.wompi.co/v1'
      : 'https://sandbox.wompi.co/v1';
  try {
    const res = await fetch(`${baseUrl}/merchants/${encodeURIComponent(cfg.publicKey.trim())}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return {
        ok: false,
        wompiEnv: cfg.wompiEnv,
        error: `Wompi respondió HTTP ${res.status}. Verifica que la Public Key corresponda al entorno ${cfg.wompiEnv}.`,
      };
    }
    const json = await res.json();
    const data = json?.data || {};
    return {
      ok: true,
      wompiEnv: cfg.wompiEnv,
      merchantName: data.name || data.legal_name || 'Comercio Wompi verificado',
      acceptedPaymentMethods: Array.isArray(data.accepted_payment_methods)
        ? data.accepted_payment_methods
        : [],
    };
  } catch (err: any) {
    return {
      ok: false,
      wompiEnv: cfg.wompiEnv,
      error: err?.message || 'No fue posible conectar con Wompi.',
    };
  }
}
