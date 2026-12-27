import bcrypt from 'bcryptjs';
import { UniqueConstraintError } from 'sequelize';
import { env } from '../config/env';
import { User, normalizeRoleList, type UserRole } from './models/User';

export interface BootstrapOptions {
  email?: string;
  password?: string;
  name?: string;
  rolesRaw?: string;
}

export interface BootstrapResult {
  status: 'created' | 'exists' | 'skipped_unconfigured' | 'skipped_invalid';
  userId?: string;
  roles?: UserRole[];
}

export async function ensureBootstrapAdmin(options: BootstrapOptions = {}): Promise<BootstrapResult> {
  const rawEmail = (options.email ?? env.BOOTSTRAP_ADMIN_EMAIL).trim().toLowerCase();
  const password = options.password ?? env.BOOTSTRAP_ADMIN_PASSWORD;
  const name = (options.name ?? env.BOOTSTRAP_ADMIN_NAME).trim() || 'Administrador Principal';
  const rolesRaw = options.rolesRaw ?? env.BOOTSTRAP_ADMIN_ROLES;

  if (!rawEmail || !password) {
    return { status: 'skipped_unconfigured' };
  }

  if (!rawEmail.includes('@') || password.length < 8) {
    console.warn('⚠️ Bootstrap admin omitido: email inválido o contraseña menor a 8 caracteres.');
    return { status: 'skipped_invalid' };
  }

  const parsedRoles = normalizeRoleList(rolesRaw.split(','));
  const roles: UserRole[] =
    parsedRoles.length > 0 ? parsedRoles : ['SUPERADMIN', 'ADMINISTRADOR', 'RECEPCIONISTA'];

  const existing = await User.findOne({ where: { email: rawEmail }, attributes: ['id', 'email'] });
  if (existing) {
    console.log(`ℹ️ Perfil bootstrap (${rawEmail}) ya existe en DB; se omite creación.`);
    return { status: 'exists', userId: existing.id };
  }

  try {
    const passwordHash = await bcrypt.hash(password, 10);
    const created = await User.create({
      name,
      email: rawEmail,
      passwordHash,
      role: roles[0],
      availableRoles: JSON.stringify(roles),
      isActive: true,
    });
    console.log(`✅ Perfil bootstrap creado (${rawEmail}) con roles: ${roles.join(', ')}`);
    return { status: 'created', userId: created.id, roles };
  } catch (err) {
    if (err instanceof UniqueConstraintError) {
      const winner = await User.findOne({ where: { email: rawEmail }, attributes: ['id'] });
      console.log(`ℹ️ Perfil bootstrap (${rawEmail}) creado por otra instancia; se omite.`);
      return { status: 'exists', userId: winner?.id };
    }
    throw err;
  }
}
