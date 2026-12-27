import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string(),
  JWT_SECRET: z.string().min(10),

  // Public site URL & CORS allowlist
  PUBLIC_SITE_URL: z.string().default('https://villamcj.markivo.site'),
  CORS_ORIGINS: z
    .string()
    .default(
      'https://villamcj.markivo.site,https://api-villamcj.markivo.site,http://localhost:4321,http://127.0.0.1:4321,http://localhost:4329,http://127.0.0.1:4329'
    ),

  // Optional persistent directory for uploaded images (Docker volume)
  UPLOAD_DIR: z.string().optional().default(''),

  // Optional idempotent bootstrap staff profile (auto-created on startup only if email is absent)
  BOOTSTRAP_ADMIN_EMAIL: z.string().optional().default(''),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().optional().default(''),
  BOOTSTRAP_ADMIN_NAME: z.string().optional().default('Administrador Principal'),
  BOOTSTRAP_ADMIN_ROLES: z.string().optional().default('SUPERADMIN,ADMINISTRADOR,RECEPCIONISTA'),

  // Wompi Colombia (optional — runs in manual transfer mode when omitted)
  WOMPI_ENV: z.enum(['sandbox', 'production']).default('sandbox'),
  WOMPI_PUBLIC_KEY: z.string().optional().default(''),
  WOMPI_PRIVATE_KEY: z.string().optional().default(''),
  WOMPI_INTEGRITY_SECRET: z.string().optional().default(''),
  WOMPI_EVENTS_SECRET: z.string().optional().default(''),

  // Optional n8n webhook endpoints (notifications & AI Concierge chatbot)
  N8N_WEBHOOK_URL: z.string().optional().default(''),
  N8N_CHAT_WEBHOOK_URL: z.string().optional().default(''),
  N8N_CHAT_SECRET: z.string().optional().default(''),
});

const _env = envSchema.safeParse(process.env);

if (!_env.success) {
  console.error('❌ Invalid environment variables:', _env.error.format());
  process.exit(1);
}

export const env = _env.data;
