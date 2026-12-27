import { env } from '../config/env';

export type N8nEventType =
  | 'reservation.created'
  | 'reservation.cancelled'
  | 'payment.approved';

export function emitN8nEvent(event: N8nEventType, data: Record<string, unknown>): void {
  const url = env.N8N_WEBHOOK_URL.trim();
  if (!url) return;

  const payload = JSON.stringify({
    event,
    timestamp: new Date().toISOString(),
    source: 'villa-mcj-backend',
    data,
  });

  // Non-blocking fire-and-forget: n8n latency or downtime must never block bookings/webhooks
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  timer.unref?.();

  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    signal: controller.signal,
  })
    .catch((err) => {
      console.warn(`⚠️ n8n webhook (${event}) failed:`, err?.message || err);
    })
    .finally(() => {
      clearTimeout(timer);
    });
}
