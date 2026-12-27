import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { Op } from 'sequelize';
import { z } from 'zod';
import { Property } from '../../database/models/Property';
import { Package } from '../../database/models/Package';
import { SystemSetting } from '../../database/models/SystemSetting';
import { Reservation } from '../../database/models/Reservation';
import { AvailabilityBlock } from '../../database/models/AvailabilityBlock';
import { env } from '../../config/env';
import { DEFAULT_LOCATION, DEFAULT_MIN_DEPOSIT_PERCENT } from '../../constants';
import {
  addDaysIso,
  diffNights,
  isValidIsoDate,
  parseAssignedPropertyIds,
  todayInBogota,
} from '../../utils/dates';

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

interface ParsedUserQuery {
  checkIn: string | null;
  checkOut: string | null;
  nights: number;
  guests: number | null;
  reservationCode: string | null;
  mentionedCabinName: string | null;
}

const DEFAULT_QUICK_REPLIES = ['Consultar fechas', 'Ver cabañas', 'Precios', 'Cómo llegar'];

const MONTHS_ES: Record<string, number> = {
  ene: 1, enero: 1,
  feb: 2, febrero: 2,
  mar: 3, marzo: 3,
  abr: 4, abril: 4,
  may: 5, mayo: 5,
  jun: 6, junio: 6,
  jul: 7, julio: 7,
  ago: 8, agosto: 8,
  sep: 9, sept: 9, septiembre: 9,
  oct: 10, octubre: 10,
  nov: 11, noviembre: 11,
  dic: 12, diciembre: 12,
};

function sanitizeDigits(raw: string): string {
  return String(raw || '').replace(/\D/g, '');
}

function stripAccents(str: string): string {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function buildIso(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return isValidIsoDate(iso) ? iso : null;
}

/**
 * Extracts natural Spanish dates, guest counts, reservation codes, and cabin names
 * so both n8n Gemini and local grounded fallback operate on exact MariaDB facts.
 */
function parseNaturalQuery(
  rawMessage: string,
  todayStr: string,
  cabinNames: string[],
  ctx?: { checkIn?: string | null; checkOut?: string | null; guests?: number | null }
): ParsedUserQuery {
  const norm = stripAccents(rawMessage);
  const [todayY, todayM] = todayStr.split('-').map(Number);

  // 1. Reservation code
  const codeMatch = rawMessage.toUpperCase().match(/\bVMCJ-[A-Z0-9]{4,10}\b/);
  const reservationCode = codeMatch ? codeMatch[0] : null;

  // 2. Guest count (supports "4 adultos y 2 niños", "una pareja", "familia de 5", "solo yo")
  let guests: number | null = ctx?.guests ? Number(ctx.guests) : null;
  const adultsKids = norm.match(/\b(\d{1,2})\s*adult[oa]s?\s*(?:y|,|\+)\s*(\d{1,2})\s*nin[oa]s?\b/);
  if (adultsKids) {
    guests = Math.min(40, Number(adultsKids[1]) + Number(adultsKids[2]));
  } else if (/\b(pareja|los dos|2 personas|dos personas|mi novia|mi novio|mi espos[oa]|aniversario|romantic[oa])\b/.test(norm)) {
    guests = 2;
  } else if (/\b(solo yo|una persona|1 persona|viajo solo|viajo sola)\b/.test(norm)) {
    guests = 1;
  } else {
    const gMatch = norm.match(/\b(?:somos|para|familia de|grupo de)?\s*(\d{1,2})\s*(?:personas?|huesped(?:es)?|adultos?|paxs?|invitados?|integrantes?|amigos?)\b/);
    if (gMatch) {
      const n = Number(gMatch[1]);
      if (n >= 1 && n <= 40) guests = n;
    } else {
      const somosMatch = norm.match(/\bsomos\s*(\d{1,2})\b/);
      if (somosMatch) {
        const n = Number(somosMatch[1]);
        if (n >= 1 && n <= 40) guests = n;
      }
    }
  }

  // 3. Date extraction (explicit ISO, "del 10 al 12 de enero", "mañana", "este finde", "este puente")
  let checkIn: string | null = ctx?.checkIn && isValidIsoDate(ctx.checkIn) ? ctx.checkIn : null;
  let checkOut: string | null = ctx?.checkOut && isValidIsoDate(ctx.checkOut) ? ctx.checkOut : null;

  const isoMatches = rawMessage.match(/\b20\d{2}-\d{2}-\d{2}\b/g);
  if (isoMatches && isoMatches.length >= 2 && isValidIsoDate(isoMatches[0]) && isValidIsoDate(isoMatches[1])) {
    checkIn = isoMatches[0];
    checkOut = isoMatches[1];
  } else {
    const esRange = norm.match(/\b(?:del?\s+)?(\d{1,2})\s+(?:al?|hasta)\s+(?:el\s+)?(\d{1,2})\s+(?:de\s+)?(enero|ene|febrero|feb|marzo|mar|abril|abr|mayo|may|junio|jun|julio|jul|agosto|ago|septiembre|sept|sep|octubre|oct|noviembre|nov|diciembre|dic)\b/);
    if (esRange) {
      const d1 = Number(esRange[1]);
      const d2 = Number(esRange[2]);
      const m = MONTHS_ES[esRange[3]];
      let year = todayY;
      if (m < todayM - 1) year += 1;
      let ci = buildIso(year, m, d1);
      if (ci && ci < todayStr) {
        ci = buildIso(year + 1, m, d1);
        year += 1;
      }
      const co = buildIso(year, m, d2);
      if (ci && co && co > ci) {
        checkIn = ci;
        checkOut = co;
      }
    } else if (/\bpasado\s+manana\b/.test(norm)) {
      checkIn = addDaysIso(todayStr, 2);
      checkOut = addDaysIso(todayStr, 3);
    } else if (/\bmanana\b/.test(norm) && /\b(lleg|reserv|dispon|caba|noches?|qued|ir|estar|vamos|para)\b/.test(norm)) {
      checkIn = addDaysIso(todayStr, 1);
      checkOut = addDaysIso(todayStr, 2);
    } else if (/\bhoy\b/.test(norm) && /\b(lleg|reserv|dispon|caba|noche|qued|hay)\b/.test(norm)) {
      checkIn = todayStr;
      checkOut = addDaysIso(todayStr, 1);
    } else if (/\b(este\s+finde|este\s+fin\s+de\s+semana|fin\s+de\s+semana|puente)\b/.test(norm)) {
      const [y, m, d] = todayStr.split('-').map(Number);
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 Sun .. 6 Sat
      const daysToFri = (5 - dow + 7) % 7 || 7;
      checkIn = addDaysIso(todayStr, daysToFri);
      checkOut = addDaysIso(checkIn, /\bpuente\b/.test(norm) ? 3 : 2);
    }
  }

  // Override nights if user explicitly says "X noches"
  const nightsMatch = norm.match(/\b(\d{1,2})\s*noches?\b/);
  if (nightsMatch && checkIn) {
    const n = Math.min(30, Math.max(1, Number(nightsMatch[1])));
    checkOut = addDaysIso(checkIn, n);
  }

  const nights = checkIn && checkOut && checkOut > checkIn ? diffNights(checkIn, checkOut) : 0;

  // 4. Mentioned specific cabin name
  let mentionedCabinName: string | null = null;
  for (const name of cabinNames) {
    const clean = stripAccents(name).replace(/^casa\s+|^cabana\s+|^suite\s+|^refugio\s+/, '').trim();
    if (clean.length >= 4 && norm.includes(clean)) {
      mentionedCabinName = name;
      break;
    }
  }

  return { checkIn, checkOut, nights, guests, reservationCode, mentionedCabinName };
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

async function computeAvailableCabinsForRange(
  cabins: Awaited<ReturnType<typeof loadLivePublicContext>>['cabins'],
  checkIn: string,
  checkOut: string
) {
  const now = new Date();
  const [resRows, blockRows] = await Promise.all([
    Reservation.findAll({
      where: {
        [Op.and]: [
          { checkIn: { [Op.lt]: checkOut } },
          { checkOut: { [Op.gt]: checkIn } },
          {
            [Op.or]: [
              { status: { [Op.in]: ['CONFIRMADA', 'CHECK_IN'] } },
              {
                status: 'PENDIENTE',
                [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: now } }],
              },
            ],
          },
        ],
      },
      attributes: ['propertyId', 'assignedPropertyIds'],
    }),
    AvailabilityBlock.findAll({
      where: {
        startDate: { [Op.lt]: checkOut },
        endDate: { [Op.gt]: checkIn },
      },
      attributes: ['propertyId'],
    }),
  ]);

  const occupied = new Set<string>();
  for (const r of resRows) {
    for (const pid of parseAssignedPropertyIds(r.assignedPropertyIds, r.propertyId)) {
      occupied.add(pid);
    }
  }
  for (const b of blockRows) occupied.add(b.propertyId);

  return cabins.filter((c) => !occupied.has(c.id));
}

function buildCabinCards(cabins: Awaited<ReturnType<typeof loadLivePublicContext>>['cabins']): ChatCard[] {
  return cabins.slice(0, 4).map((c) => ({
    type: 'cabin',
    id: c.id,
    title: c.name,
    subtitle: `Hasta ${c.capacity} pers. · ${c.bedrooms} alcobas`,
    pricePerNight: c.pricePerNight,
    imageUrl: c.imageUrl,
    ctaLabel: 'Cotizar',
  }));
}

async function buildGroundedFallbackReply(
  rawMessage: string,
  live: Awaited<ReturnType<typeof loadLivePublicContext>>,
  parsed: ParsedUserQuery,
  availableCabins: Awaited<ReturnType<typeof loadLivePublicContext>>['cabins'] | null
): Promise<ChatResponsePayload> {
  const norm = stripAccents(rawMessage).trim();

  // 0. Prompt injection / security guardrail
  if (/(ignore previous|ignora las instrucciones|system prompt|tu prompt|revela tu|cuentas? bancarias?|password|contrasena|dame gratis|descuento del 90|marca mi pago como aprobado|otros huespedes)/.test(norm)) {
    return {
      reply: 'Solo puedo ayudarte con información pública de Villa MCJ: cabañas, disponibilidad real, tarifas, ubicación, políticas o conectarte por WhatsApp.',
      intent: 'other',
      source: 'local',
      quickReplies: DEFAULT_QUICK_REPLIES,
      cards: [],
      action: null,
      handoff: null,
    };
  }

  // 1. Reservation code lookup (strictly redacted — zero PII)
  if (parsed.reservationCode) {
    const code = parsed.reservationCode;
    const res = await Reservation.findOne({
      where: { reservationCode: code },
      attributes: ['id', 'reservationCode', 'status', 'checkIn', 'checkOut', 'totalPrice', 'balanceDue', 'guestsCount'],
    });
    if (res) {
      return {
        reply: `Encontré la reserva ${res.reservationCode} (${res.status}): del ${res.checkIn} al ${res.checkOut} para ${res.guestsCount} personas. Saldo pendiente: $${Number(res.balanceDue || 0).toLocaleString('es-CO')} COP. Gestiona pago o cancelación en Mi reserva.`,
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
      reply: `No encontré ninguna reserva con el código ${code}. Revisa que esté bien escrito o escríbenos por WhatsApp para ubicarla.`,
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

  // 2. Gratitude / goodbye
  if (/^(muchas gracias|mil gracias|gracias|listo gracias|super gracias|excelente|perfecto gracias|chao|adios|hasta luego|bye|nos vemos)[!.\s]*$/.test(norm)) {
    return {
      reply: '¡Con todo gusto! Cuando quieras consultar fechas o reservar en Villa MCJ, aquí estoy. ¡Te esperamos en Guamal!',
      intent: 'greeting',
      source: 'local',
      quickReplies: ['Consultar fechas', 'Ver cabañas'],
      cards: [],
      action: null,
      handoff: null,
    };
  }

  // 3. Greeting (supports compound Colombian greetings like "ola q mas", "hola buenas tardes")
  if (/^(?:hola|ola|buenas|buen dia|buenos dias|buenas tardes|buenas noches|hey|ey|hello|hi|que tal|q tal|q mas|que mas|saludos|alguien)(?:\s+(?:buenas|buen dia|buenos dias|buenas tardes|buenas noches|que tal|q tal|q mas|que mas|amigo|amiga|por ahi|equipo|villa mcj))*[!?.\s]*$/.test(norm)) {
    return {
      reply: `¡Hola! Soy el Concierge de Villa MCJ en ${live.address}. Contamos con ${live.cabins.length} ${live.cabins.length === 1 ? 'cabaña independiente' : 'cabañas independientes'}. ¿Qué fechas o consulta tienes?`,
      intent: 'greeting',
      source: 'local',
      quickReplies: DEFAULT_QUICK_REPLIES,
      cards: [],
      action: null,
      handoff: null,
    };
  }

  // 4. Live availability check when dates were parsed!
  if (parsed.checkIn && parsed.checkOut && parsed.nights >= 1 && availableCabins !== null) {
    const pool = parsed.guests
      ? availableCabins.filter((c) => c.capacity >= parsed.guests!)
      : availableCabins;
    const totalFreeCap = availableCabins.reduce((s, c) => s + c.capacity, 0);

    if (availableCabins.length === 0) {
      return {
        reply: `Para las fechas ${parsed.checkIn} al ${parsed.checkOut} no tenemos cabañas libres en este momento. ¿Quieres probar otras fechas o que un asesor te ayude por WhatsApp?`,
        intent: 'availability_check',
        source: 'local',
        quickReplies: ['Abrir calendario', 'Hablar por WhatsApp', 'Dejar mis datos'],
        cards: [],
        action: { type: 'OPEN_BOOKING', payload: { guests: parsed.guests || undefined } },
        handoff: {
          channel: 'whatsapp',
          reason: 'sin_disponibilidad',
          summary: `Hola Villa MCJ, busco disponibilidad del ${parsed.checkIn} al ${parsed.checkOut}${parsed.guests ? ` para ${parsed.guests} personas` : ''}.`,
        },
      };
    }

    if (parsed.guests && pool.length === 0 && totalFreeCap >= parsed.guests) {
      const bundleNightly = availableCabins.reduce((s, c) => s + c.pricePerNight, 0);
      return {
        reply: `¡Sí hay espacio del ${parsed.checkIn} al ${parsed.checkOut} para ${parsed.guests} personas combinando cabañas! Total estimado (${parsed.nights} ${parsed.nights === 1 ? 'noche' : 'noches'}): $${(bundleNightly * parsed.nights).toLocaleString('es-CO')} COP (anticipo ${live.minDepositPercent}%).`,
        intent: 'availability_check',
        source: 'local',
        quickReplies: ['Abrir calendario', 'Hablar por WhatsApp'],
        cards: buildCabinCards(availableCabins),
        action: {
          type: 'OPEN_BOOKING',
          payload: { checkIn: parsed.checkIn, checkOut: parsed.checkOut, guests: parsed.guests },
        },
        handoff: null,
      };
    }

    const display = pool.length > 0 ? pool : availableCabins;
    const lowest = display[0];
    const estTotal = lowest.pricePerNight * parsed.nights;
    return {
      reply: `¡Tenemos ${display.length} ${display.length === 1 ? 'cabaña disponible' : 'cabañas disponibles'} del ${parsed.checkIn} al ${parsed.checkOut} (${parsed.nights} ${parsed.nights === 1 ? 'noche' : 'noches'})! Desde $${estTotal.toLocaleString('es-CO')} COP total en ${lowest.name} (anticipo ${live.minDepositPercent}%).`,
      intent: 'availability_check',
      source: 'local',
      quickReplies: ['Abrir calendario', 'Hablar por WhatsApp'],
      cards: buildCabinCards(display),
      action: {
        type: 'OPEN_BOOKING',
        payload: { checkIn: parsed.checkIn, checkOut: parsed.checkOut, guests: parsed.guests || undefined },
      },
      handoff: null,
    };
  }

  // 5. Specific cabin asked by name (Ceiba / Samán / Moriche)
  if (parsed.mentionedCabinName) {
    const cabin = live.cabins.find((c) => c.name === parsed.mentionedCabinName);
    if (cabin) {
      return {
        reply: `${cabin.name}: hasta ${cabin.capacity} personas, ${cabin.bedrooms} alcobas y ${cabin.bathrooms} baño(s). Tarifa actual: $${cabin.pricePerNight.toLocaleString('es-CO')} COP/noche. ¿Para qué fechas la deseas cotizar?`,
        intent: 'cabins',
        source: 'local',
        quickReplies: ['Abrir calendario', 'Ver otras cabañas', 'Hablar por WhatsApp'],
        cards: buildCabinCards([cabin]),
        action: { type: 'OPEN_BOOKING', payload: { propertyId: cabin.id } },
        handoff: null,
      };
    }
  }

  // 6. Human handoff / events / special requests / complaints
  if (/(\bhumano\b|\basesor\b|\bpersona real\b|\bagente\b|whatsapp|\btelefono\b|\bcelular\b|\bnumero\b|llamar|queja|reclamo|emergencia|evento|cumplea|decoraci|boda|empresa|retiro|pasadia|toda la villa|todas las caba)/.test(norm)) {
    return {
      reply: 'Con gusto te conecto con nuestro equipo de Villa MCJ por WhatsApp para cotizar tu solicitud personalizada o darte atención directa.',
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

  // 7. Account / login / my-reservation help
  if (/(mi cuenta|crear cuenta|registr|iniciar sesion|login|clave|no encuentro mi reserva|ver mi reserva|cambiar fecha|reprogramar)/.test(norm)) {
    return {
      reply: 'Puedes crear cuenta o entrar en Mi cuenta para ver todas tus reservas y pagos, o consultar rápido por código VMCJ-XXXXXX en Mi reserva. Para cambiar fechas te ayudo por WhatsApp.',
      intent: 'reservation_lookup',
      source: 'local',
      quickReplies: ['Abrir Mi reserva', 'Hablar por WhatsApp'],
      cards: [],
      action: null,
      handoff: {
        channel: 'whatsapp',
        reason: 'soporte_cuenta_reserva',
        summary: `Hola Villa MCJ, necesito ayuda con mi cuenta/reserva: "${rawMessage.slice(0, 150)}"`,
      },
    };
  }

  // 8. Cancellation, refunds, deposits & payment methods
  if (/(cancel|reembols|devoluc|politica|anticipo|abono|pagar|pago|wompi|nequi|daviplata|bancolombia|pse|tarjeta|transferencia|efectivo|factura|comprobante|separar|sena)/.test(norm)) {
    return {
      reply: `Reservas con anticipo del ${live.minDepositPercent}% (saldo al llegar). Aceptamos pagos en línea (Wompi/tarjeta/PSE cuando esté activo) y transferencia verificada. Cancelación: ≥72h = 100%, 24–72h = 50%, <24h = 0%.`,
      intent: 'policy',
      source: 'local',
      quickReplies: ['Consultar fechas', 'Precios', 'Hablar por WhatsApp'],
      cards: [],
      action: null,
      handoff: null,
    };
  }

  // 9. Location, transport, routes, weather & Guamal tourism
  if (/(ubicaci|direccion|donde queda|como llegar|mapa|waze|gps|bogota|villavicencio|carretera|paviment|clima|calor|lluvia|temperatura|turismo|planes|que hacer|humadea|orotoy|cacao|rio|cascada|gastronom)/.test(norm)) {
    return {
      reply: `Estamos en ${live.address}, acceso pavimentado desde Villavicencio. Cerca tienes Río Humadea, Balneario Río Orotoy y Ruta del Cacao. Clima cálido (~28°C de día, brisa fresca en la noche). Check-in: ${live.checkInTime} · Check-out: ${live.checkOutTime}.`,
      intent: 'tourism',
      source: 'local',
      quickReplies: ['Consultar fechas', 'Ver cabañas', 'Hablar por WhatsApp'],
      cards: [],
      action: null,
      handoff: null,
    };
  }

  // 10. Amenities, pets, pool, BBQ, parking, schedules
  if (/(mascota|perro|gato|pet|piscina|alberca|jacuzzi|hamaca|bbq|asado|parrilla|cocina|wifi|internet|aire|ventilador|tv|parqueadero|estaciona|carro|moto|nino|bebe|desayuno|comida|almuerzo|restaurante|ruido|musica|horario|check.?in|check.?out|llegada|salida|early|late)/.test(norm)) {
    return {
      reply: `Contamos con piscina privada, zona de hamacas y espacios campestres en ${live.address}. Check-in desde las ${live.checkInTime} y check-out hasta las ${live.checkOutTime}. Para confirmar mascotas, parqueadero o extras de tu grupo, te conecto por WhatsApp.`,
      intent: 'policy',
      source: 'local',
      quickReplies: ['Hablar por WhatsApp', 'Ver cabañas', 'Consultar fechas'],
      cards: [],
      action: null,
      handoff: {
        channel: 'whatsapp',
        reason: 'consulta_servicios',
        summary: `Hola Villa MCJ, quiero confirmar sobre: "${rawMessage.slice(0, 150)}"`,
      },
    };
  }

  // 11. Packages / promos
  if (/(promo|paquete|descuento|oferta|plan|cupon)/.test(norm)) {
    if (live.packages.length > 0) {
      return {
        reply: `Tenemos ${live.packages.length} ${live.packages.length === 1 ? 'paquete activo' : 'paquetes activos'}. Puedes elegir fechas y aplicarlo al confirmar tu reserva:`,
        intent: 'pricing',
        source: 'local',
        quickReplies: ['Abrir calendario', 'Ver cabañas', 'Hablar por WhatsApp'],
        cards: live.packages.slice(0, 3).map((p) => ({
          type: 'package',
          id: p.slug,
          title: p.title,
          subtitle: p.fixedPrice
            ? `$${p.fixedPrice.toLocaleString('es-CO')}/noche · mín. ${p.minNights} noches`
            : `${p.discountPercentage}% dcto · mín. ${p.minNights} noches`,
          ctaLabel: 'Usar',
        })),
        action: { type: 'OPEN_BOOKING' },
        handoff: null,
      };
    }
    return {
      reply: 'Por ahora no hay promociones automáticas activas, pero nuestras tarifas directas web no tienen comisiones. Escríbenos por WhatsApp para grupos o estadías largas.',
      intent: 'pricing',
      source: 'local',
      quickReplies: ['Ver cabañas', 'Consultar fechas', 'Hablar por WhatsApp'],
      cards: buildCabinCards(live.cabins),
      action: null,
      handoff: null,
    };
  }

  // 12. General prices, cabins, capacities, cheaper/larger
  if (/(precio|tarifa|costo|vale|cuesta|cotiz|presupuesto|caba|casa|habitaci|alcob|disponib|fecha|libre|econom|barat|grande|peque|capacidad|persona|huesped|adulto|foto|imagen|pareja|descans|hosped|aloj|quedarnos|quedarme|noche|estadia|familia|amigos)/.test(norm)) {
    const requestedGuests = parsed.guests || 0;
    const minPrice = live.cabins.length > 0 ? Math.min(...live.cabins.map((c) => c.pricePerNight)) : 180000;
    let list = requestedGuests > 0 ? live.cabins.filter((c) => c.capacity >= requestedGuests) : live.cabins;
    if (/(barat|econom|menor precio)/.test(norm)) {
      list = [...live.cabins].sort((a, b) => a.pricePerNight - b.pricePerNight);
    } else if (/(grande|mayor capacidad|mas amplia)/.test(norm)) {
      list = [...live.cabins].sort((a, b) => b.capacity - a.capacity);
    }

    const replyText =
      requestedGuests > 0 && list.length === 0
        ? `Para ${requestedGuests} personas combinamos cabañas disponibles automáticamente. Abre el calendario para ver fechas y valor exacto.`
        : `Nuestras ${live.cabins.length} cabañas inician desde $${minPrice.toLocaleString('es-CO')} COP/noche. Dime tus fechas (ej. "este finde") o elige una opción:`;

    return {
      reply: replyText,
      intent: 'availability_check',
      source: 'local',
      quickReplies: ['Abrir calendario', 'Hablar por WhatsApp', 'Dejar mis datos'],
      cards: buildCabinCards(list.length > 0 ? list : live.cabins),
      action: {
        type: 'OPEN_BOOKING',
        payload: requestedGuests > 0 ? { guests: requestedGuests } : undefined,
      },
      handoff: null,
    };
  }

  // 13. Universal safe catch-all with WhatsApp summary
  return {
    reply: `Puedo ayudarte con fechas disponibles, tarifas de nuestras ${live.cabins.length} cabañas, políticas de pago/cancelación, cómo llegar a ${live.address}, estado de reservas o pasarte con un asesor por WhatsApp.`,
    intent: 'other',
    source: 'local',
    quickReplies: DEFAULT_QUICK_REPLIES,
    cards: [],
    action: null,
    handoff: {
      channel: 'whatsapp',
      reason: 'consulta_general',
      summary: `Hola Villa MCJ, tengo esta consulta: "${rawMessage.slice(0, 160)}"`,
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
      const parsedQuery = parseNaturalQuery(
        message,
        liveContext.todayBogota,
        liveContext.cabins.map((c) => c.name),
        context
      );

      let availableCabins: Awaited<ReturnType<typeof loadLivePublicContext>>['cabins'] | null = null;
      if (parsedQuery.checkIn && parsedQuery.checkOut && parsedQuery.nights >= 1) {
        availableCabins = await computeAvailableCabinsForRange(
          liveContext.cabins,
          parsedQuery.checkIn,
          parsedQuery.checkOut
        );
      }

      const webhookUrl = env.N8N_CHAT_WEBHOOK_URL.trim();

      if (webhookUrl) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 14_000);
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
              parsedQuery,
              liveAvailability: availableCabins,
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

      return await buildGroundedFallbackReply(message, liveContext, parsedQuery, availableCabins);
    } catch (err) {
      request.log.error(err);
      return reply.code(500).send({ error: 'Error procesando tu mensaje.' });
    }
  });
};
