import fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import { serializerCompiler, validatorCompiler, jsonSchemaTransform } from 'fastify-type-provider-zod';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { env } from './config/env';
import { sequelize } from './database/sequelize';
import { propertiesRoutes } from './modules/properties/properties.routes';
import { reservationsRoutes } from './modules/reservations/reservations.routes';
import { guestsRoutes } from './modules/guests/guests.routes';
import { adminRoutes } from './modules/admin/admin.routes';
import { settingsRoutes } from './modules/settings/settings.routes';
import { inquiriesRoutes } from './modules/inquiries/inquiries.routes';
import { packagesRoutes } from './modules/packages/packages.routes';
import { authRoutes } from './modules/auth/auth.routes';
import { usersRoutes } from './modules/users/users.routes';
import { paymentsRoutes } from './modules/payments/payments.routes';
import { uploadRoutes } from './modules/upload/upload.routes';
import { blocksRoutes } from './modules/blocks/blocks.routes';

export async function buildApp() {
  const isProd = env.NODE_ENV === 'production';

  const app = fastify({
    trustProxy: true,
    bodyLimit: 4 * 1024 * 1024,
    logger:
      env.NODE_ENV === 'development'
        ? {
            transport: {
              target: 'pino-pretty',
              options: {
                translateTime: 'HH:MM:ss Z',
                ignore: 'pid,hostname',
              },
            },
          }
        : true,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Strict CORS allowlist (never origin: '*')
  const allowedOrigins = env.CORS_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes(origin)) {
        cb(null, true);
        return;
      }
      cb(new Error('Origin not allowed by CORS'), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  // Security headers (lightweight Helmet equivalent without extra deps)
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (isProd) {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    return payload;
  });

  await app.register(rateLimit, {
    max: 120,
    timeWindow: '1 minute',
  });

  await app.register(jwt, {
    secret: env.JWT_SECRET,
  });

  // Global error handler — never leaks stack traces in production
  app.setErrorHandler((error: any, request, reply) => {
    request.log.error(error);
    const status = error.statusCode || error.status || 500;
    if (status >= 500 && isProd) {
      return reply.code(500).send({ error: 'Error interno del servidor.' });
    }
    return reply.code(status).send({
      error: error.message || 'Error al procesar la solicitud.',
      ...(error.code ? { code: error.code } : {}),
    });
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ error: 'Ruta no encontrada.' });
  });

  // Swagger exposed only outside production
  if (!isProd) {
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'Villa MCJ API',
          description: 'Backend API for Villa MCJ reservations and administration',
          version: '1.0.0',
        },
        servers: [],
      },
      transform: jsonSchemaTransform,
    });

    await app.register(swaggerUi, {
      routePrefix: '/docs',
    });
  }

  // Real DB health probe
  app.get('/health', async (_request, reply) => {
    try {
      await sequelize.authenticate();
      return { status: 'ok', db: 'up', timestamp: new Date().toISOString() };
    } catch {
      return reply.code(503).send({ status: 'degraded', db: 'down', timestamp: new Date().toISOString() });
    }
  });

  app.register(
    async (api) => {
      await api.register(propertiesRoutes, { prefix: '/properties' });
      await api.register(reservationsRoutes, { prefix: '/reservations' });
      await api.register(guestsRoutes, { prefix: '/guests' });
      await api.register(adminRoutes, { prefix: '/admin' });
      await api.register(settingsRoutes, { prefix: '/settings' });
      await api.register(inquiriesRoutes, { prefix: '/inquiries' });
      await api.register(packagesRoutes, { prefix: '/packages' });
      await api.register(authRoutes, { prefix: '/auth' });
      await api.register(usersRoutes, { prefix: '/users' });
      await api.register(paymentsRoutes, { prefix: '/payments' });
      await api.register(uploadRoutes, { prefix: '/upload' });
      await api.register(blocksRoutes, { prefix: '/blocks' });
    },
    { prefix: '/api' }
  );

  return app;
}
