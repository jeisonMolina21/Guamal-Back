export const ALL_USER_ROLES = ['USUARIO', 'RECEPCIONISTA', 'ADMINISTRADOR', 'SUPERADMIN'] as const;
export type UserRole = (typeof ALL_USER_ROLES)[number];

export const STAFF_ROLES = ['SUPERADMIN', 'ADMINISTRADOR', 'RECEPCIONISTA'] as const;
export const ADMIN_ROLES = ['SUPERADMIN', 'ADMINISTRADOR'] as const;

export const ROLE_PRIORITY: Record<UserRole, number> = {
  SUPERADMIN: 4,
  ADMINISTRADOR: 3,
  RECEPCIONISTA: 2,
  USUARIO: 1,
};

export const APP_TIMEZONE = 'America/Bogota';
export const BRAND_NAME = 'Villa MCJ';
export const DEFAULT_LOCATION = 'Vereda Las Violetas, Guamal, Meta, Colombia';
export const DEFAULT_CONTACT_EMAIL = 'reservas@villamcj.com';
export const DEFAULT_MIN_DEPOSIT_PERCENT = 50;
