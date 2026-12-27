import { Sequelize, DataType } from 'sequelize-typescript';
import { env } from '../config/env';
import { Property } from './models/Property';
import { Guest } from './models/Guest';
import { Reservation } from './models/Reservation';
import { Payment } from './models/Payment';
import { SystemSetting } from './models/SystemSetting';
import { Package } from './models/Package';
import { Inquiry } from './models/Inquiry';
import { User } from './models/User';
import { AvailabilityBlock } from './models/AvailabilityBlock';
import { ReservationAuditLog } from './models/ReservationAuditLog';

const isSqlite = env.DATABASE_URL.startsWith('sqlite:');

export const sequelize = isSqlite
  ? new Sequelize({
      dialect: 'sqlite',
      storage: env.DATABASE_URL.replace('sqlite:', ''),
      logging: false,
      models: [
        Property,
        Guest,
        Reservation,
        Payment,
        SystemSetting,
        Package,
        Inquiry,
        User,
        AvailabilityBlock,
        ReservationAuditLog
      ],
    })
  : new Sequelize(env.DATABASE_URL, {
      dialect: 'mysql',
      logging: false,
      pool: {
        max: 5,
        min: 0,
        acquire: 30000,
        idle: 10000,
      },
      models: [
        Property,
        Guest,
        Reservation,
        Payment,
        SystemSetting,
        Package,
        Inquiry,
        User,
        AvailabilityBlock,
        ReservationAuditLog
      ],
    });

export const connectDB = async () => {
  try {
    await sequelize.authenticate();
    console.log('✅ Base de datos MariaDB (villa_mcj) conectada exitosamente via Sequelize');
    
    // Sync schemas (without alter for fast startup)
    await sequelize.sync();

    // Safely add nullable availableRoles column on existing deployments lacking it
    const qi = sequelize.getQueryInterface();
    const userColumns = await qi.describeTable('users');
    if (!userColumns.availableRoles) {
      await qi.addColumn('users', 'availableRoles', {
        type: DataType.TEXT,
        allowNull: true,
      });
      console.log('✅ Columna users.availableRoles agregada automáticamente');
    }

    console.log('✅ Modelos de Sequelize sincronizados en villa_mcj');
  } catch (error) {
    console.error('❌ Error conectando a Sequelize:', error);
    process.exit(1);
  }
};
