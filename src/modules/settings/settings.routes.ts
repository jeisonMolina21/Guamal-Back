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
      return await SystemSetting.findAll({ order: [['category', 'ASC']] });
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
      const { value } = request.body;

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
