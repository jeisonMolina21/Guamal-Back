import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Inquiry } from '../../database/models/Inquiry';
import { requireRole, STAFF_ROLES } from '../../middleware/auth';

export const inquiriesRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Inquiries'],
      summary: 'Get all inquiries and prospective leads (Staff only)',
      querystring: z.object({
        status: z.enum(['NUEVO', 'EN_SEGUIMIENTO', 'COTIZADO', 'CONVERTIDO', 'DESCARTADO']).optional(),
        channel: z.string().optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { status, channel } = request.query;
      const where: any = {};
      if (status) where.status = status;
      if (channel) where.channel = channel;

      return await Inquiry.findAll({
        where,
        order: [['createdAt', 'DESC']],
      });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to fetch inquiries' });
    }
  });

  app.post('/', {
    config: {
      rateLimit: {
        max: 15,
        timeWindow: '1 minute',
      },
    },
    schema: {
      tags: ['Inquiries'],
      summary: 'Create a new prospective lead or inquiry (Public)',
      body: z.object({
        fullName: z.string().trim().min(2).max(160),
        phone: z.string().trim().max(40).optional().default(''),
        email: z.string().trim().email().optional().or(z.literal('')),
        channel: z.string().max(60).default('WIDGET_WHATSAPP'),
        datesOfInterest: z.string().max(120).optional(),
        guestsCount: z.number().int().min(1).max(60).optional(),
        message: z.string().max(2000).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { fullName, phone, email, channel, datesOfInterest, guestsCount, message } = request.body;
      const inquiry = await Inquiry.create({
        fullName: fullName.trim(),
        phone: phone.trim(),
        email: email ? email.toLowerCase().trim() : null,
        channel: channel || 'WIDGET_WHATSAPP',
        datesOfInterest: datesOfInterest || null,
        guestsCount: guestsCount || null,
        message: message || null,
        status: 'NUEVO',
      });
      return reply.code(201).send({ success: true, inquiry });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to create inquiry' });
    }
  });

  app.put('/:id', {
    preHandler: [requireRole(STAFF_ROLES)],
    schema: {
      tags: ['Inquiries'],
      summary: 'Update status or notes for an inquiry (Staff only)',
      params: z.object({ id: z.string().min(1) }),
      body: z.object({
        status: z.enum(['NUEVO', 'EN_SEGUIMIENTO', 'COTIZADO', 'CONVERTIDO', 'DESCARTADO']).optional(),
        notes: z.string().max(2000).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const inquiry = await Inquiry.findByPk(request.params.id);
      if (!inquiry) return reply.code(404).send({ error: 'Inquiry not found' });

      if (request.body.status) inquiry.status = request.body.status;
      if (request.body.notes !== undefined) inquiry.notes = request.body.notes;
      await inquiry.save();
      return { success: true, inquiry };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to update inquiry' });
    }
  });
};
