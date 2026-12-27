import { Table, Column, Model, DataType, ForeignKey, BelongsTo } from 'sequelize-typescript';
import { Reservation } from './Reservation';

@Table({
  tableName: 'reservation_audit_logs',
  timestamps: true,
  updatedAt: false,
})
export class ReservationAuditLog extends Model {
  @Column({
    type: DataType.UUID,
    defaultValue: DataType.UUIDV4,
    primaryKey: true,
  })
  declare id: string;

  @ForeignKey(() => Reservation)
  @Column({
    type: DataType.UUID,
    allowNull: false,
  })
  declare reservationId: string;

  @BelongsTo(() => Reservation)
  declare reservation: Reservation;

  @Column({
    type: DataType.STRING,
    allowNull: false,
  })
  declare action: string;

  @Column({
    type: DataType.STRING,
    allowNull: true,
  })
  declare fromStatus: string | null;

  @Column({
    type: DataType.STRING,
    allowNull: true,
  })
  declare toStatus: string | null;

  @Column({
    type: DataType.STRING,
    allowNull: false,
    defaultValue: 'SYSTEM',
  })
  declare actor: string;

  @Column({
    type: DataType.TEXT,
    allowNull: true,
  })
  declare metadata: string | null;
}
