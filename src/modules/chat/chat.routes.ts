import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Property } from '../../database/models/Property';
import { Package } from '../../database/models/Package';
import { SystemSetting } from '../../database/models/SystemSetting';
import { Reservation } from '../../database/models/Reservation';
import { env } from '../../config/env';
import { DEFAULT_LOCATION, DEFAULT_MIN_DEPOSIT_PERCENT } from '../../constants';
import { todayInBogota } from '../../utils/dates';

interface ChatCard {
  type: 'cabin' | 'package' | 'reservation';
  id: string;
  title: string;
  subtitle: string;
  pricePerNight?: number;
  imageUrl?: string;
  ctaLabel?: string;
}

interface ChatAction {
  type: 'OPEN_BOOKING' | 'OPEN_LOOKUP' | 'OPEN_LEAD_FORM';
  payload?: Record<string, any>;
}

interface ChatHandoff {
  channel: 'whatsapp';
  reason: string;
  summary: string;
}

export interface ChatResponsePayload {
  reply: string;
  intent: string;
  source: 'n8n' | 'local';
  quickReplies: string[];
  cards: ChatCard[];
  action: ChatAction | null;
  handoff: ChatHandoff | null;
}

const DEFAULT_QUICK_REPLIES = ['Consultar fechas', 'Ver cabañas', 'Precios', 'Cómo llegar'];

function sanitizeDigits(raw: string): string {
  return String(raw || '').replace(/\D/g, '');
}

async function loadLivePublicContext() {
  const [cabins, packages, settings] = await Promise.all([
    Property.findAll({
      where: { status: 'ACTIVA' },
      attributes: ['id', 'name', 'description', 'capacity', 'pricePerNight', 'imageUrl', 'bedrooms', 'bathrooms'],
      order: [['capacity', 'ASC']],
    }),
    Package.findAll({
      where: { isActive: true },
      attributes: ['id', 'title', 'slug', 'description', 'discountPercentage', 'fixedPrice', 'minNights', 'minGuests'],
      limit: 6,
    }),
    SystemSetting.findAll({
      where: {
        key: [
          'whatsapp_number',
          'hostal_address',
          'check_in_time',
          'check_out_time',
          'min_deposit_percentage',
        ],
      },
    }),
  ]);

  const sMap = new Map(settings.map((s) => [s.key, s.value]));
  return {
    todayBogota: todayInBogota(),
    address: sMap.get('hostal_address') || DEFAULT_LOCATION,
    checkInTime: sMap.get('check_in_time') || '15:00',
    checkOutTime: sMap.get('check_out_time') || '13:00',
    minDepositPercent: Number(sMap.get('min_deposit_percentage') || DEFAULT_MIN_DEPOSIT_PERCENT),
    whatsappDigits: sanitizeDigits(sMap.get('whatsapp_number') || ''),
    cabins: cabins.map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description || '',
      capacity: Number(c.capacity),
      pricePerNight: Number(c.pricePerNight),
      imageUrl: c.imageUrl || '/hero-cabanas.jpg',
      bedrooms: Number(c.bedrooms || 2),
      bathrooms: Number(c.bathrooms || 1),
    })),
    packages: packages.map((p) => ({
      id: p.id,
      title: p.title,
      slug: p.slug,
      description: p.description || '',
      discountPercentage: Number(p.discountPercentage || 0),
      fixedPrice: p.fixedPrice ? Number(p.fixedPrice) : null,
      minNights: Number(p.minNights || 1),
      minGuests: Number(p.minGuests || 1),
    })),
  };
}

function buildCabinCards(cabins: Awaited<ReturnType<typeof loadLivePublicContext>>['cabins']): ChatCard[] {
  return cabins.slice(0, 4).map((c) => ({
    type: 'cabin',
    id: c.id,
    title: c.name,
    subtitle: `Hasta ${c.capacity} personas · ${c.bedrooms} alcobas`,
    pricePerNight: c.pricePerNight,
    imageUrl: c.imageUrl,
    ctaLabel: 'Cotizar',
  }));
}

async function buildGroundedFallbackReply(
  rawMessage: string,
  live: Awaited<ReturnType<typeof loadLivePublicContext>>
): Promise<ChatResponsePayload> {
  const msg = rawMessage.toLowerCase();

  // Check if user pasted a reservation code (VMCJ-XXXXXX) — strictly redacted (zero PII)
  const codeMatch = rawMessage.toUpperCase().match(/\bVMCJ-[A-Z0-9]{4,10}\b/);
  if (codeMatch) {
    const code = codeMatch[0];
    const res = await Reservation.findOne({
      where: { reservationCode: code },
      attributes: ['id', 'reservationCode', 'status', 'checkIn', 'checkOut', 'totalPrice', 'balanceDue', 'guestsCount'],
    });
    if (res) {
      return {
        reply: `Encontré la reserva ${res.reservationCode} (${res.status}): del ${res.checkIn} al ${res.checkOut} para ${res.guestsCount} personas. Saldo pendiente: $${Number(res.balanceDue || 0).toLocaleString('es-CO')} COP. Para pagar o cancelar, entra a Mi reserva.`,
        intent: 'reservation_lookup',
        source: 'local',
        quickReplies: ['Abrir Mi reserva', 'Hablar por WhatsApp'],
        cards: [
          {
            type: 'reservation',
            id: res.reservationCode,
            title: res.reservationCode,
            subtitle: `${res.status} · ${res.checkIn} → ${res.checkOut}`,
            ctaLabel: 'Gestionar',
          },
        ],
        action: { type: 'OPEN_LOOKUP', payload: { code: res.reservationCode } },
        handoff: null,
      };
    }
    return {
      reply: `No encontré ninguna reserva con el código ${code}. Verifica que esté bien escrito o escríbenos por WhatsApp.`,
      intent: 'reservation_lookup',
      source: 'local',
      quickReplies: ['Consultar fechas', 'Hablar por WhatsApp'],
      cards: [],
      action: null,
      handoff: {
        channel: 'whatsapp',
        reason: 'codigo_no_encontrado',
        summary: `Hola Villa MCJ, no encuentro mi reserva con código ${code}.`,
      },
    };
  }

  if (/\b(hola|buenas|buenos dias|buenas tardes|buenas noches|hey|hello)\b/.test(msg) && msg.length < 35) {
    return {
      reply: `¡Hola! Soy el Concierge de Villa MCJ en ${live.address}. Contamos con ${live.cabins.length} ${live.cabins.length === 1 ? 'cabaña independiente' : 'cabañas independientes'}. ¿Qué te gustaría consultar?`,
      intent: 'greeting',
      source: 'local',
      quickReplies: DEFAULT_QUICK_REPLIES,
      cards: [],
      action: null,
      handoff: null,
    };
  }

  if (/(\bhumano\b|\basesor\b|\bpersona real\b|\bagente humano\b|whatsapp|llamar|queja|reclamo|evento|cumplea|decoraci|pasad)/.test(msg)) {
    return {
      reply: 'Con gusto te paso con un asesor de Villa MCJ por WhatsApp para ayudarte de inmediato con los detalles de tu solicitud.',
      intent: 'handoff',
      source: 'local',
      quickReplies: ['Hablar por WhatsApp', 'Dejar mis datos', 'Consultar fechas'],
      cards: [],
      action: { type: 'OPEN_LEAD_FORM' },
      handoff: {
        channel: 'whatsapp',
        reason: 'solicitud_asesor',
        summary: `Hola Villa MCJ, vengo del chat web y necesito ayuda con: "${rawMessage.slice(0, 180)}"`,
      },
    };
  }

  if (/(cancelar|cancelaci|reembolso|devoluci|politica|política|anticipo|abono|pago|wompi|nequi|bancolombia)/.test(msg)) {
    return {
      reply: `Reservamos con un anticipo del ${live.minDepositPercent}% (el saldo se paga al llegar). Cancelación: ≥72h antes = 100% reembolso, 24–72h = 50%, <24h = 0%. Aceptamos pagos en línea o transferencia verificada.`,
      intent: 'policy',
      source: 'local',
      quickReplies: ['Consultar fechas', 'Precios', 'Hablar por WhatsApp'],
      cards: [],
      action: null,
      handoff: null,
    };
  }

  if (/(ubicaci|direccion|dirección|donde|dónde|como llegar|cómo llegar|mapa|humadea|orotoy|cacao|turismo|río|rio)/.test(msg)) {
    return {
      reply: `Estamos en ${live.address}, con acceso pavimentado desde Villavicencio. Cerca encontrarás el Río Humadea, Balneario Río Orotoy y la Ruta del Cacao. Check-in: ${live.checkInTime} · Check-out: ${live.checkOutTime}.`,
      intent: 'tourism',
      source: 'local',
      quickReplies: ['Consultar fechas', 'Ver cabañas', 'Hablar por WhatsApp'],
      cards: [],
      action: null,
      handoff: null,
    };
  }

  if (/(mascota|perro|gato|piscina|parqueadero|bbq|asado|wifi|niño|horario|check.?in|check.?out)/.test(msg)) {
    return {
      reply: `Tenemos piscina privada, zona de hamacas y espacios campestres. Check-in desde las ${live.checkInTime} y check-out hasta las ${live.checkOutTime}. Para confirmar mascotas o requerimientos especiales, te conecto por WhatsApp.`,
      intent: 'policy',
      source: 'local',
      quickReplies: ['Hablar por WhatsApp', 'Ver cabañas', 'Consultar fechas'],
      cards: [],
      action: null,
      handoff: {
        channel: 'whatsapp',
        reason: 'consulta_servicios',
        summary: `Hola Villa MCJ, quiero confirmar sobre: "${rawMessage.slice(0, 140)}"`,
      },
    };
  }

  if (/(promo|paquete|descuento|oferta|plan)/.test(msg) && live.packages.length > 0) {
    return {
      reply: `Tenemos ${live.packages.length} ${live.packages.length === 1 ? 'paquete activo' : 'paquetes activos'} en este momento. Revisa las opciones y aplica tu promoción al reservar:`,
      intent: 'pricing',
      source: 'local',
      quickReplies: ['Consultar fechas', 'Ver cabañas', 'Hablar por WhatsApp'],
      cards: live.packages.slice(0, 3).map((p) => ({
        type: 'package',
        id: p.slug,
        title: p.title,
        subtitle: p.fixedPrice
          ? `$${p.fixedPrice.toLocaleString('es-CO')}/noche · mín. ${p.minNights} noches`
          : `${p.discountPercentage}% dcto · mín. ${p.minNights} noches`,
        ctaLabel: 'Usar paquete',
      })),
      action: { type: 'OPEN_BOOKING' },
      handoff: null,
    };
  }

  if (/(precio|tarifa|costo|vale|cabañ|casa|habitaci|disponib|fecha|puente|fin de semana|persona|huésped|huesped)/.test(msg)) {
    const numMatch = msg.match(/\b([1-9]|[1-3][0-9])\s*(personas?|huésped|huesped|adultos?|p)?\b/);
    const requestedGuests = numMatch ? Number(numMatch[1]) : 0;
    const minPrice = live.cabins.length > 0 ? Math.min(...live.cabins.map((c) => c.pricePerNight)) : 180000;
    const matching = requestedGuests > 0 ? live.cabins.filter((c) => c.capacity >= requestedGuests) : live.cabins;

    const replyText =
      requestedGuests > 0 && matching.length === 0
        ? `Para ${requestedGuests} personas podemos combinar varias cabañas disponibles automáticamente. Abre el calendario para ver fechas y tarifa exacta.`
        : `Nuestras cabañas empiezan desde $${minPrice.toLocaleString('es-CO')} COP/noche. Elige una opción o abre el calendario para ver disponibilidad real:`;

    return {
      reply: replyText,
      intent: 'availability_check',
      source: 'local',
      quickReplies: ['Abrir calendario', 'Hablar por WhatsApp', 'Dejar mis datos'],
      cards: buildCabinCards(matching.length > 0 ? matching : live.cabins),
      action: {
        type: 'OPEN_BOOKING',
        payload: requestedGuests > 0 ? { guests: requestedGuests } : undefined,
      },
      handoff: null,
    };
  }

  return {
    reply: `Puedo ayudarte con disponibilidad real, precios de nuestras ${live.cabins.length} cabañas, políticas de pago/cancelación, cómo llegar a ${live.address} o pasarte con un asesor por WhatsApp.`,
    intent: 'other',
    source: 'local',
    quickReplies: DEFAULT_QUICK_REPLIES,
    cards: [],
    action: null,
    handoff: {
      channel: 'whatsapp',
      reason: 'consulta_general',
      summary: `Hola Villa MCJ, tengo esta duda: "${rawMessage.slice(0, 160)}"`,
    },
  };
}

function normalizeN8nPayload(raw: any): ChatResponsePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const reply = typeof raw.reply === 'string' && raw.reply.trim() ? raw.reply.trim().slice(0, 1200) : null;
  if (!reply) return null;

  const quickReplies = Array.isArray(raw.quickReplies)
    ? raw.quickReplies.filter((x: any) => typeof x === 'string' && x.trim()).slice(0, 4)
    : [];

  const cards: ChatCard[] = Array.isArray(raw.cards)
    ? raw.cards
        .filter((c: any) => c && typeof c.title === 'string' && typeof c.id === 'string')
        .slice(0, 4)
        .map((c: any) => ({
          type: c.type === 'package' || c.type === 'reservation' ? c.type : 'cabin',
          id: String(c.id),
          title: String(c.title).slice(0, 80),
          subtitle: String(c.subtitle || '').slice(0, 120),
          ...(Number.isFinite(Number(c.pricePerNight)) ? { pricePerNight: Number(c.pricePerNight) } : {}),
          ...(typeof c.imageUrl === 'string' && /^(\/|https:\/\/)/.test(c.imageUrl) ? { imageUrl: c.imageUrl } : {}),
          ...(typeof c.ctaLabel === 'string' ? { ctaLabel: c.ctaLabel.slice(0, 32) } : {}),
        }))
    : [];

  const action: ChatAction | null =
    raw.action &&
    typeof raw.action === 'object' &&
    ['OPEN_BOOKING', 'OPEN_LOOKUP', 'OPEN_LEAD_FORM'].includes(raw.action.type)
      ? { type: raw.action.type, payload: raw.action.payload && typeof raw.action.payload === 'object' ? raw.action.payload : undefined }
      : null;

  const handoff: ChatHandoff | null =
    raw.handoff && typeof raw.handoff === 'object' && typeof raw.handoff.summary === 'string'
      ? {
          channel: 'whatsapp',
          reason: String(raw.handoff.reason || 'asesor').slice(0, 60),
          summary: String(raw.handoff.summary).slice(0, 260),
        }
      : null;

  return {
    reply,
    intent: typeof raw.intent === 'string' ? raw.intent.slice(0, 40) : 'other',
    source: 'n8n',
    quickReplies,
    cards,
    action,
    handoff,
  };
}

export const chatRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/status', {
    schema: {
      tags: ['Chat'],
      summary: 'Check whether the n8n AI Concierge proxy is configured',
    },
  }, async () => {
    return {
      ok: true,
      mode: env.N8N_CHAT_WEBHOOK_URL.trim() ? 'n8n' : 'local',
    };
  });

  app.post('/', {
    config: {
      rateLimit: {
        max: 15,
        timeWindow: '1 minute',
      },
    },
    schema: {
      tags: ['Chat'],
      summary: 'Secure proxy to the Villa MCJ n8n AI Concierge (with grounded DB fallback)',
      body: z.object({
        sessionId: z.string().trim().regex(/^[a-zA-Z0-9_-]{6,80}$/, 'sessionId inválido.'),
        message: z.string().trim().min(1, 'Escribe un mensaje.').max(500, 'Máximo 500 caracteres.'),
        context: z
          .object({
            page: z.string().max(120).optional(),
            checkIn: z.string().max(20).nullable().optional(),
            checkOut: z.string().max(20).nullable().optional(),
            guests: z.coerce.number().int().min(1).max(40).nullable().optional(),
          })
          .optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { sessionId, message, context } = request.body;
      const liveContext = await loadLivePublicContext();
      const webhookUrl = env.N8N_CHAT_WEBHOOK_URL.trim();

      if (webhookUrl) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        try {
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (env.N8N_CHAT_SECRET.trim()) {
            headers['X-Chat-Secret'] = env.N8N_CHAT_SECRET.trim();
          }

          const res = await fetch(webhookUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              sessionId,
              message,
              context: context || {},
              liveContext,
            }),
            signal: controller.signal,
          });

          if (res.ok) {
            const json = await res.json().catch(() => null);
            const normalized = normalizeN8nPayload(json);
            if (normalized) {
              return normalized;
            }
          }
          request.log.warn({ status: res.status }, 'n8n chat webhook returned unusable response; using grounded fallback');
        } catch (err) {
          request.log.warn({ err }, 'n8n chat webhook unavailable/timed out; using grounded fallback');
        } finally {
          clearTimeout(timer);
        }
      }

      return await buildGroundedFallbackReply(message, liveContext);
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Error procesando tu mensaje.' });
    }
  });
};
