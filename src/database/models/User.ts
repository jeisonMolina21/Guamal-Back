import { Table, Column, Model, DataType } from 'sequelize-typescript';

export const ALL_USER_ROLES = ['USUARIO', 'RECEPCIONISTA', 'ADMINISTRADOR', 'SUPERADMIN'] as const;
export type UserRole = (typeof ALL_USER_ROLES)[number];

const ROLE_PRIORITY: Record<UserRole, number> = {
  SUPERADMIN: 4,
  ADMINISTRADOR: 3,
  RECEPCIONISTA: 2,
  USUARIO: 1,
};

export function normalizeRoleList(roles: readonly string[]): UserRole[] {
  const seen = new Set<UserRole>();
  for (const raw of roles) {
    const upper = String(raw).trim().toUpperCase() as UserRole;
    if ((ALL_USER_ROLES as readonly string[]).includes(upper)) {
      seen.add(upper);
    }
  }
  return Array.from(seen).sort((a, b) => ROLE_PRIORITY[b] - ROLE_PRIORITY[a]);
}

export function parseAvailableRoles(user: { role: UserRole; availableRoles?: string | null }): UserRole[] {
  if (user.availableRoles) {
    try {
      const parsed = JSON.parse(user.availableRoles);
      if (Array.isArray(parsed)) {
        const clean = normalizeRoleList(parsed);
        if (clean.length > 0) return clean;
      }
    } catch {
      // Fallback to primary role when column is malformed
    }
  }
  return [user.role];
}

@Table({
  tableName: 'users',
  timestamps: true,
})
export class User extends Model {
  @Column({
    type: DataType.UUID,
    defaultValue: DataType.UUIDV4,
    primaryKey: true,
  })
  declare id: string;

  @Column({
    type: DataType.STRING,
    allowNull: false,
  })
  declare name: string;

  @Column({
    type: DataType.STRING,
    allowNull: false,
    unique: true,
  })
  declare email: string;

  @Column({
    type: DataType.STRING,
    allowNull: false,
  })
  declare passwordHash: string;

  @Column({
    type: DataType.ENUM('USUARIO', 'RECEPCIONISTA', 'ADMINISTRADOR', 'SUPERADMIN'),
    defaultValue: 'USUARIO',
    allowNull: false,
  })
  declare role: UserRole;

  @Column({
    type: DataType.TEXT,
    allowNull: true,
  })
  declare availableRoles: string | null;

  @Column({
    type: DataType.BOOLEAN,
    defaultValue: true,
  })
  declare isActive: boolean;

  @Column({
    type: DataType.DATE,
    allowNull: true,
  })
  declare lastLogin: Date | null;
}
