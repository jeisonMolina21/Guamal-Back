import { buildApp } from './app';
import { env } from './config/env';
import { connectDB } from './database/sequelize';
import { ensureSchemaMigrations } from './database/migrate';
import { ensureBootstrapAdmin } from './database/bootstrap';
import { expireStaleReservations } from './utils/reservationLifecycle';

process.on('unhandledRejection', (reason) => {
  console.error('⚠️ Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('💥 Uncaught Exception — exiting cleanly:', err);
  process.exit(1);
});

async function start() {
  try {
    await connectDB();
    await ensureSchemaMigrations();
    await ensureBootstrapAdmin();
    const app = await buildApp();

    const runSweep = async () => {
      try {
        const count = await expireStaleReservations();
        if (count > 0) app.log.info(`Hold expiry worker canceled ${count} expired reservation(s).`);
      } catch (err) {
        app.log.error(err, 'Hold expiry worker failed');
      }
    };
    await runSweep();
    const sweepTimer = setInterval(runSweep, 60_000);
    sweepTimer.unref?.();

    const shutdown = async () => {
      clearInterval(sweepTimer);
      await app.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    await app.listen({ port: env.PORT, host: env.HOST });
    app.log.info(`Server is running at http://${env.HOST}:${env.PORT}`);
    if (env.NODE_ENV !== 'production') {
      app.log.info(`Swagger documentation available at http://${env.HOST}:${env.PORT}/docs`);
    }
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}

start();
