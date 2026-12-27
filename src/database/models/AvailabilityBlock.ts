import { Table, Column, Model, DataType, ForeignKey, BelongsTo } from 'sequelize-typescript';
import { Property } from './Property';

@Table({
  tableName: 'availability_blocks',
  timestamps: true,
})
export class AvailabilityBlock extends Model {
  @Column({
    type: DataType.UUID,
    defaultValue: DataType.UUIDV4,
    primaryKey: true,
  })
  declare id: string;

  @ForeignKey(() => Property)
  @Column({
    type: DataType.UUID,
    allowNull: false,
  })
  declare propertyId: string;

  @BelongsTo(() => Property)
  declare property: Property;

  @Column({
    type: DataType.DATEONLY,
    allowNull: false,
  })
  declare startDate: string;

  @Column({
    type: DataType.DATEONLY,
    allowNull: false,
  })
  declare endDate: string;

  @Column({
    type: DataType.ENUM('MANTENIMIENTO', 'BLOQUEO_ADMIN', 'EVENTO'),
    defaultValue: 'MANTENIMIENTO',
  })
  declare type: string;

  @Column({
    type: DataType.STRING,
    allowNull: true,
  })
  declare reason: string | null;
}
