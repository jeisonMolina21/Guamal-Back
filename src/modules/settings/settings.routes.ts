import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { SystemSetting } from '../../database/models/SystemSetting';
import { ADMIN_ROLES, requireRole } from '../../middleware/auth';

export const settingsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/public', {
    schema: {
      tags: ['Settings'],
      summary: 'Get public non-sensitive settings',
    },
  }, async (request, reply) => {
    try {
      const settings = await SystemSetting.findAll();
      const dict: Record<string, string> = {};
      settings.forEach((s) => {
        if (s.key.startsWith('wompi_')) return;
        const isPub = (s as any).isPublic;
        if (isPub === true || isPub === 1 || isPub === '1' || isPub === 'true') {
          dict[s.key] = s.value;
        }
      });
      return dict;
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to fetch public settings' });
    }
  });

  app.get('/', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Settings'],
      summary: 'Get all settings (Admin only)',
    },
  }, async (request, reply) => {
    try {
      const rows = await SystemSetting.findAll({ order: [['category', 'ASC']] });
      // Never expose Wompi encrypted keys through the generic settings endpoint
      return rows.filter((r) => !r.key.startsWith('wompi_'));
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to fetch settings' });
    }
  });

  app.put('/:key', {
    preHandler: [requireRole(ADMIN_ROLES)],
    schema: {
      tags: ['Settings'],
      summary: 'Update a setting by key (Admin only)',
      params: z.object({ key: z.string().min(1).max(120) }),
      body: z.object({ value: z.string().max(4000) }),
    },
  }, async (request, reply) => {
    try {
      const { key } = request.params;
      if (key.startsWith('wompi_')) {
        return reply.code(403).send({
          error: 'La pasarela Wompi se administra exclusivamente desde /api/payments/admin/config (Superadmin).',
        });
      }
      const value = request.body.value.trim();

      if (key === 'min_deposit_percentage') {
        const pct = Number(value);
        if (!Number.isInteger(pct) || pct < 0 || pct > 100) {
          return reply.code(400).send({ error: 'El porcentaje de anticipo debe ser un número entero entre 0 y 100.' });
        }
      } else if (key === 'check_in_time' || key === 'check_out_time') {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
          return reply.code(400).send({ error: 'La hora debe tener formato HH:MM (ej. 15:00).' });
        }
      } else if (key === 'whatsapp_number') {
        const digits = value.replace(/\D/g, '');
        if (digits.length < 7 || digits.length > 15) {
          return reply.code(400).send({ error: 'Ingresa un número de WhatsApp válido (7 a 15 dígitos).' });
        }
      } else if (!value) {
        return reply.code(400).send({ error: 'El valor no puede estar vacío.' });
      }

      const setting = await SystemSetting.findOne({ where: { key } });
      if (!setting) {
        return reply.code(404).send({ error: 'Setting not found' });
      }

      setting.value = value;
      await setting.save();
      return { success: true, setting };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to update setting' });
    }
  });
};
