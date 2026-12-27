import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { env } from '../../config/env';
import { ADMIN_ROLES, requireRole } from '../../middleware/auth';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB decoded max

function detectImageType(buf: Buffer): '.jpg' | '.png' | '.webp' | null {
  if (buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return '.png';
  }
  // WEBP: "RIFF"...."WEBP"
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp';
  }
  return null;
}

export const uploadRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/', {
    preHandler: [requireRole(ADMIN_ROLES)],
    bodyLimit: 4 * 1024 * 1024,
    schema: {
      tags: ['Upload'],
      summary: 'Upload a verified JPEG/PNG/WEBP image (Admin only)',
      body: z.object({
        filename: z.string().min(1).max(160),
        data: z.string().min(16),
        houseName: z.string().max(120).optional(),
      }),
    },
  }, async (request, reply) => {
    try {
      const { data, houseName } = request.body;

      const base64Data = data.includes(';base64,') ? data.split(';base64,')[1] : data;
      const buffer = Buffer.from(base64Data, 'base64');

      if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
        return reply.code(413).send({
          error: 'La imagen debe ser válida y pesar máximo 2 MB.',
        });
      }

      const detectedExt = detectImageType(buffer);
      if (!detectedExt) {
        return reply.code(400).send({
          error: 'Formato de archivo no válido. Solo se permiten imágenes reales JPEG, PNG o WEBP.',
        });
      }

      const rawSlug = (houseName || 'propiedad')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');

      const suffix = crypto.randomBytes(3).toString('hex');
      const finalFileName = `${rawSlug || 'casa'}-${suffix}${detectedExt}`;
      const targetDir = env.UPLOAD_DIR.trim()
        ? path.resolve(env.UPLOAD_DIR.trim())
        : path.resolve(process.cwd(), '../Front/public/uploads');

      await fs.promises.mkdir(targetDir, { recursive: true });
      const resolvedPath = path.resolve(targetDir, finalFileName);
      if (!resolvedPath.startsWith(targetDir + path.sep)) {
        return reply.code(400).send({ error: 'Nombre de archivo inválido.' });
      }

      await fs.promises.writeFile(resolvedPath, buffer);
      return reply.code(201).send({
        success: true,
        url: `/uploads/${finalFileName}`,
        filename: finalFileName,
      });
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Error al guardar la imagen en el servidor' });
    }
  });
};
