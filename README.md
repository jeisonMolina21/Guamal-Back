# Villa MCJ (Guamal, Meta) — Backend API

API RESTful en **TypeScript**, **Fastify 5**, **Zod 4** y **Sequelize-TypeScript** sobre **MariaDB** para el motor de reservas de cabañas campestres, pasarela de pagos **Wompi Colombia** (con fallback manual), panel multi-rol y portal de clientes de **Villa MCJ**.

> Documentación completa del ecosistema: [../DOCUMENTACION_TECNICA.md](../DOCUMENTACION_TECNICA.md)  
> Catálogo exacto de endpoints: [API_ENDPOINTS.txt](API_ENDPOINTS.txt)

## Capacidades Principales
- **Auth & RBAC de 4 roles (`USUARIO`, `RECEPCIONISTA`, `ADMINISTRADOR`, `SUPERADMIN`):** JWT `24h` (`purpose: 'session'`), registro público (`POST /api/auth/register`), edición de perfil (`PATCH /api/auth/me`), revocación instantánea vía `tokenVersion` (`POST /api/auth/logout`), selector multi-rol y **step-up auth** con contraseña al elevar privilegios.
- **Motor transaccional anti-overbooking:** `READ_COMMITTED` + `FOR UPDATE`, expiración automática de holds `PENDIENTE` (30 min) mediante worker cada `60 s`, asignación automática o multi-cabaña y paquetes promocionales.
- **Pagos Wompi Colombia + transferencia manual:** firmas de integridad SHA-256, webhook idempotente validado con `timingSafeEqual` y monto exacto en centavos, control de reembolsos y libro mayor sincronizado.
- **Configuración centralizada y archivos:** `system_settings` (`/api/settings/public`), carga de imágenes con verificación de magic bytes (`POST /api/upload`) y servido seguro (`GET /uploads/:filename`).
- **Automatización:** emisión no bloqueante de eventos (`reservation.created`, `reservation.cancelled`, `payment.approved`) hacia `n8n`.

## Módulos (`src/modules/`)
`admin` · `auth` · `blocks` · `guests` · `inquiries` · `packages` · `payments` (`wompi.service.ts`) · `properties` · `reservations` · `settings` · `upload` · `users`

## Variables de Entorno Clave
Ver `src/config/env.ts` y `.env.example` (nunca subir secretos reales):
- Obligatorias: `DATABASE_URL`, `JWT_SECRET`
- Opcionales: `NODE_ENV`, `PORT`, `HOST`, `PUBLIC_SITE_URL`, `CORS_ORIGINS`, `UPLOAD_DIR`, `BOOTSTRAP_ADMIN_*`, `WOMPI_*`, `N8N_WEBHOOK_URL`

## Scripts
| Comando | Descripción |
|---|---|
| `npm run dev` | Desarrollo con recarga en caliente (`tsx watch src/server.ts`). |
| `npm run build` | Compila TypeScript a `dist/`. |
| `npm run start` | Inicia la API con `tsx src/server.ts`. |
| `npm run migrate` | Ejecuta migraciones e índices idempotentes (`src/database/migrate.ts`). |
| `npm run seed` | Carga datos semilla de ejemplo (solo desarrollo). |

## Salud y Swagger
- Healthcheck: `GET /health` → `{ status: "ok", db: "up" }`
- OpenAPI / Swagger UI (solo `NODE_ENV !== 'production'`): `GET /docs`
