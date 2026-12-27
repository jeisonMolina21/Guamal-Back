import { ModelAttributeColumnOptions } from 'sequelize';
import { DataType } from 'sequelize-typescript';
import { sequelize } from './sequelize';

/**
 * Idempotent schema migration runner (replaces blind sequelize.sync({ alter: true })).
 * Safe to run repeatedly on MariaDB or SQLite.
 */
async function ensureColumn(
  tableName: string,
  columnName: string,
  definition: ModelAttributeColumnOptions
): Promise<boolean> {
  const qi = sequelize.getQueryInterface();
  const cols = await qi.describeTable(tableName);
  if (cols[columnName]) return false;
  await qi.addColumn(tableName, columnName, definition);
  console.log(`✅ Columna ${tableName}.${columnName} agregada`);
  return true;
}

async function ensureIndex(
  tableName: string,
  fields: string[],
  name: string
): Promise<boolean> {
  const qi = sequelize.getQueryInterface();
  const indexes = (await qi.showIndex(tableName)) as Array<{ name?: string }>;
  if (indexes.some((idx) => idx.name === name)) return false;
  await qi.addIndex(tableName, fields, { name });
  console.log(`✅ Índice ${name} creado en ${tableName}`);
  return true;
}

export async function ensureSchemaMigrations(): Promise<number> {
  await sequelize.sync();

  let changes = 0;

  if (await ensureColumn('users', 'availableRoles', { type: DataType.TEXT, allowNull: true })) {
    changes++;
  }
  if (await ensureColumn('users', 'tokenVersion', { type: DataType.INTEGER, allowNull: false, defaultValue: 0 })) {
    changes++;
  }
  if (await ensureColumn('reservations', 'expiresAt', { type: DataType.DATE, allowNull: true })) {
    changes++;
  }
  if (await ensureColumn('reservations', 'assignedPropertyIds', { type: DataType.TEXT, allowNull: true })) {
    changes++;
  }
  if (await ensureColumn('reservations', 'userId', { type: DataType.UUID, allowNull: true })) {
    changes++;
  }

  // Performance indexes for overlap lookups, hold-expiry sweep & client reservation list
  if (await ensureIndex('reservations', ['status', 'checkIn', 'checkOut'], 'idx_res_status_dates')) {
    changes++;
  }
  if (await ensureIndex('reservations', ['status', 'expiresAt'], 'idx_res_status_expires')) {
    changes++;
  }
  if (await ensureIndex('reservations', ['userId'], 'idx_res_user_id')) {
    changes++;
  }
  if (await ensureIndex('availability_blocks', ['propertyId', 'startDate', 'endDate'], 'idx_blocks_prop_dates')) {
    changes++;
  }

  return changes;
}

async function runMigrations() {
  try {
    await sequelize.authenticate();
    const changes = await ensureSchemaMigrations();
    console.log(
      changes > 0
        ? `✅ Migraciones completadas (${changes} cambios aplicados).`
        : 'ℹ️ Esquema al día; no se requirieron migraciones.'
    );
  } catch (err) {
    console.error('❌ Error ejecutando migraciones:', err);
    process.exit(1);
  } finally {
    await sequelize.close();
  }
}

if (require.main === module) {
  runMigrations();
}
