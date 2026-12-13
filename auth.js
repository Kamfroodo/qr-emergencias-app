/**
 * auth.js - Autenticación JWT para la plataforma médica QR Emergencias
 * Maneja registro, login, verificación de tokens y gestión de usuarios.
 * Soporta Supabase (tabla `users`) con fallback a memoria local para desarrollo.
 */

const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { createHash, randomBytes } = require('node:crypto');
const { v4: uuidv4 } = require('uuid');
const {
  loginPerAccountLimiter,
  loginPerIpLimiter,
  invitationLimiter,
  passwordResetLimiter,
} = require('./rateLimits');
const { recordAccess } = require('./accessLog');

const router = express.Router();

// ==========================================
// Configuración JWT
// ==========================================
const JWT_SECRET = process.env.JWT_SECRET || 'dev_secret_cambiar_en_produccion';
if (process.env.NODE_ENV === 'production' &&
    (!process.env.JWT_SECRET || Buffer.byteLength(process.env.JWT_SECRET) < 32)) {
  throw new Error('En producción, JWT_SECRET debe tener al menos 32 bytes aleatorios.');
}
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '12h';
const JWT_ALGORITHM = 'HS256';

// ==========================================
// Sesión en cookie httpOnly
// ==========================================
// El navegador guarda el JWT en una cookie que JavaScript no puede leer, así un
// script inyectado no puede robar la sesión. En producción usa el prefijo
// __Host- (exige Secure, Path=/ y sin Domain). Los clientes de API pueden seguir
// usando Authorization: Bearer (piden el token con la cabecera X-Auth-Mode: bearer).
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const SESSION_COOKIE = IS_PRODUCTION ? '__Host-qr_session' : 'qr_session';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// Cabecera que solo puede enviar nuestro propio frontend: un sitio ajeno no puede
// agregarla sin un preflight CORS, y CORS está cerrado. Protege contra CSRF.
const CSRF_HEADER = 'x-requested-with';

function sessionCookieOptions(maxAgeMs) {
  return {
    httpOnly: true,
    secure: IS_PRODUCTION,
    sameSite: 'strict',
    path: '/',
    ...(maxAgeMs === undefined ? {} : { maxAge: maxAgeMs }),
  };
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

// Token de la petición: primero Authorization: Bearer (API), si no la cookie (navegador).
function getRequestToken(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return { token: authHeader.slice(7).trim(), viaCookie: false };
  }
  const cookieToken = readCookie(req, SESSION_COOKIE);
  return cookieToken ? { token: cookieToken, viaCookie: true } : { token: null, viaCookie: false };
}

function hasCsrfHeader(req) {
  return Boolean(req.get(CSRF_HEADER));
}
const BCRYPT_ROUNDS = 12;
// Hash válido de una contraseña al azar: iguala el tiempo de login cuando el correo no existe.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(randomBytes(16).toString('hex'), BCRYPT_ROUNDS);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function databaseUnavailable(action, error) {
  const unavailable = new Error(`Supabase no está disponible para ${action}.`);
  unavailable.code = 'DATABASE_UNAVAILABLE';
  unavailable.cause = error;
  console.error(`[Auth DB] ${action}:`, error.message);
  return unavailable;
}

// ==========================================
// Capa de datos de usuarios
// ==========================================

let { createClient } = require('@supabase/supabase-js');
let supabase = null;

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (supabaseUrl && supabaseKey && !supabaseKey.includes('tu_supabase')) {
  try {
    supabase = createClient(supabaseUrl, supabaseKey);
  } catch (e) {
    console.error('[Auth] Error al conectar Supabase para usuarios:', e.message);
    if (process.env.NODE_ENV === 'production') throw e;
  }
}

// Fallback local para desarrollo sin base de datos
const localUsers = [];
const localInvitations = [];
const localInvitationAccepting = new Set();
const INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const INVITATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function hashInvitationToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

// Planes que el administrador asigna al invitar (después de confirmar el pago).
// El usuario nunca elige ni cambia su propio plan.
const PLAN_TYPES = ['individual', 'familiar', 'institucion', 'ilimitado'];
const PLAN_ALIASES = { institucional: 'institucion', unlimited: 'ilimitado' };

function normalizePlanType(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  const plan = PLAN_ALIASES[normalized] || normalized;
  return PLAN_TYPES.includes(plan) ? plan : null;
}

function publicInvitation(invitation) {
  const now = Date.now();
  const status = invitation.used_at ? 'accepted'
    : invitation.revoked_at ? 'revoked'
      : new Date(invitation.expires_at).getTime() <= now ? 'expired'
        : 'pending';
  return {
    id: invitation.id,
    email: invitation.email,
    fullName: invitation.full_name,
    plan: invitation.plan_type ?? null,
    createdAt: invitation.created_at,
    expiresAt: invitation.expires_at,
    usedAt: invitation.used_at ?? null,
    status,
  };
}

async function listInvitations() {
  if (supabase) {
    const { data, error } = await supabase
      .from('user_invitations')
      .select('id, email, full_name, plan_type, created_at, expires_at, used_at, revoked_at')
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) {
      console.error('[Auth DB] listInvitations:', error.message);
      throw new Error('No se pudieron cargar las invitaciones. Verifica la migración de acceso.');
    }
    return data.map(publicInvitation);
  }
  return localInvitations
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, 100)
    .map(publicInvitation);
}

async function createInvitation({ email, fullName, planType, tokenHash, createdBy }) {
  const createdAt = new Date();
  const invitation = {
    id: uuidv4(),
    email,
    full_name: fullName,
    plan_type: planType,
    token_hash: tokenHash,
    created_by: createdBy,
    created_at: createdAt.toISOString(),
    expires_at: new Date(createdAt.getTime() + INVITATION_LIFETIME_MS).toISOString(),
    used_at: null,
    revoked_at: null,
  };

  if (supabase) {
    const { data, error } = await supabase.rpc('admin_create_user_invitation', {
      target_email: email,
      target_full_name: fullName,
      target_plan_type: planType,
      target_token_hash: tokenHash,
      target_created_by: createdBy,
      target_expires_at: invitation.expires_at,
    });
    if (error) {
      console.error('[Auth DB] createInvitation:', error.message);
      if (error.code === 'P0001') throw new Error('Ese correo ya tiene una cuenta activa. Puedes reactivarla desde la administración.');
      throw new Error('No se pudo crear la invitación. Verifica que aplicaste supabase_invitation_plans.sql.');
    }
    return publicInvitation({ ...invitation, id: data });
  }

  if (localUsers.some(user => user.email === email)) {
    throw new Error('Ese correo ya tiene una cuenta activa. Puedes reactivarla desde la administración.');
  }
  for (const previous of localInvitations) {
    if (previous.email === email && !previous.used_at && !previous.revoked_at) {
      previous.revoked_at = createdAt.toISOString();
    }
  }
  localInvitations.push(invitation);
  return publicInvitation(invitation);
}

async function findValidInvitation(tokenHash) {
  if (supabase) {
    const { data, error } = await supabase
      .from('user_invitations')
      .select('id, email, full_name, plan_type, expires_at')
      .eq('token_hash', tokenHash)
      .is('used_at', null)
      .is('revoked_at', null)
      .gt('expires_at', new Date().toISOString())
      .maybeSingle();
    if (error) throw databaseUnavailable('validar la invitación', error);
    return data;
  }
  return localInvitations.find(invitation =>
    invitation.token_hash === tokenHash &&
    !invitation.used_at &&
    !invitation.revoked_at &&
    new Date(invitation.expires_at).getTime() > Date.now()
  ) || null;
}

// Debe coincidir con accept_user_invitation en supabase_invitation_plans.sql.
// Solo se usa en modo local; en Supabase los límites se fijan dentro de la transacción SQL.
function getLimitsForPlan(planType) {
  const normalized = normalizePlanType(planType);
  const targetDate = new Date();
  if (normalized === 'individual') {
    targetDate.setFullYear(targetDate.getFullYear() + 1);
    return {
      maxProfiles: 1,
      accountExpiresAt: targetDate.toISOString(),
    };
  }
  if (normalized === 'familiar') {
    targetDate.setFullYear(targetDate.getFullYear() + 1);
    return {
      maxProfiles: 5,
      accountExpiresAt: targetDate.toISOString(),
    };
  }
  if (normalized === 'institucion') {
    targetDate.setMonth(targetDate.getMonth() + 6);
    return {
      maxProfiles: 100,
      accountExpiresAt: targetDate.toISOString(),
    };
  }
  return { maxProfiles: null, accountExpiresAt: null };
}

async function acceptInvitation(tokenHash, passwordHash) {
  if (supabase) {
    // El plan y sus límites salen de la invitación, dentro de la misma transacción SQL.
    const { data, error } = await supabase.rpc('accept_user_invitation', {
      target_token_hash: tokenHash,
      target_password_hash: passwordHash,
    });
    if (error) {
      console.error('[Auth DB] acceptInvitation:', error.message);
      if (error.code === 'P0001' && error.message.includes('account already exists')) {
        throw new Error('Ese correo ya tiene una cuenta. Solicita ayuda al administrador.');
      }
      if (error.code === 'P0001') throw new Error('La invitación expiró, ya se usó o fue revocada.');
      throw new Error('No se pudo completar la invitación. Verifica que aplicaste supabase_invitation_plans.sql.');
    }
    return findUserById(data);
  }

  if (localInvitationAccepting.has(tokenHash)) {
    throw new Error('La invitación expiró, ya se usó o fue revocada.');
  }
  localInvitationAccepting.add(tokenHash);
  try {
    const invitation = await findValidInvitation(tokenHash);
    if (!invitation) throw new Error('La invitación expiró, ya se usó o fue revocada.');
    if (localUsers.some(user => user.email === invitation.email)) {
      throw new Error('Ese correo ya tiene una cuenta. Solicita ayuda al administrador.');
    }
    const planLimits = getLimitsForPlan(invitation.plan_type);
    const user = {
      id: uuidv4(),
      email: invitation.email,
      password_hash: passwordHash,
      full_name: invitation.full_name,
      role: 'user',
      is_active: true,
      max_profiles: planLimits.maxProfiles,
      account_expires_at: planLimits.accountExpiresAt,
      created_at: new Date().toISOString(),
    };
    localUsers.push(user);
    invitation.used_at = new Date().toISOString();
    return user;
  } finally {
    localInvitationAccepting.delete(tokenHash);
  }
}

async function revokeInvitation(id) {
  if (supabase) {
    const { data, error } = await supabase
      .from('user_invitations')
      .update({ revoked_at: new Date().toISOString() })
      .eq('id', id)
      .is('used_at', null)
      .is('revoked_at', null)
      .select('id')
      .maybeSingle();
    if (error) {
      console.error('[Auth DB] revokeInvitation:', error.message);
      throw new Error('No se pudo revocar la invitación.');
    }
    return Boolean(data);
  }
  const invitation = localInvitations.find(item => item.id === id && !item.used_at && !item.revoked_at);
  if (!invitation) return false;
  invitation.revoked_at = new Date().toISOString();
  return true;
}

async function deleteInvitation(id) {
  if (supabase) {
    const { data, error } = await supabase
      .from('user_invitations')
      .delete()
      .eq('id', id)
      .select('id')
      .maybeSingle();
    if (error) {
      console.error('[Auth DB] deleteInvitation:', error.message);
      throw new Error('No se pudo eliminar el registro de invitación. Verifica los permisos de Supabase.');
    }
    return Boolean(data);
  }

  const index = localInvitations.findIndex(invitation => invitation.id === id);
  if (index === -1) return false;
  localInvitations.splice(index, 1);
  return true;
}

// ==========================================
// ENLACES DE RESTABLECIMIENTO DE CONTRASEÑA
// ==========================================
// Igual que las invitaciones: el administrador genera el enlace y lo envía al
// usuario por su cuenta. Solo se guarda el hash del token, vence en 24 h, sirve
// una vez y generar uno nuevo anula el anterior.
const localPasswordResets = [];
const PASSWORD_RESET_LIFETIME_MS = 24 * 60 * 60 * 1000;
const RESET_LINK_INVALID = 'El enlace para restablecer la contraseña expiró, ya se usó o fue reemplazado.';

class PasswordResetError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// Marca de tiempo del último cambio de contraseña; va dentro del token de
// sesión para que un cambio cierre todas las sesiones anteriores.
function passwordChangedMarker(user) {
  return user?.password_changed_at ? new Date(user.password_changed_at).getTime() : 0;
}

// Cierra todas las sesiones de la cuenta: mueve el marcador (password_changed_at)
// que cada token lleva en su claim `pwc`, así que los tokens emitidos antes dejan de
// valer aunque no hayan vencido. Reutiliza la columna existente: no requiere SQL nuevo.
async function revokeUserSessions(userId) {
  const user = await findUserById(userId);
  if (!user) return false;
  const now = new Date(Math.max(Date.now(), passwordChangedMarker(user) + 1)).toISOString();
  if (supabase) {
    const { error } = await supabase.from('users').update({ password_changed_at: now }).eq('id', userId);
    if (error) throw databaseUnavailable('cerrar las sesiones', error);
    return true;
  }
  user.password_changed_at = now;
  return true;
}

async function createPasswordReset({ userId, tokenHash, createdBy }) {
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_LIFETIME_MS).toISOString();
  if (supabase) {
    const { error } = await supabase.rpc('admin_create_password_reset', {
      target_user_id: userId,
      target_token_hash: tokenHash,
      target_created_by: createdBy,
      target_expires_at: expiresAt,
    });
    if (error) {
      if (error.message?.includes('account not found')) throw new PasswordResetError('Usuario no encontrado.', 404);
      throw new Error('No se pudo crear el enlace. Verifica que aplicaste supabase_password_resets.sql.');
    }
    return { expiresAt };
  }
  if (!localUsers.some(user => user.id === userId)) throw new PasswordResetError('Usuario no encontrado.', 404);
  const now = new Date().toISOString();
  for (const reset of localPasswordResets) {
    if (reset.user_id === userId && !reset.used_at && !reset.revoked_at) reset.revoked_at = now;
  }
  localPasswordResets.push({
    id: uuidv4(), user_id: userId, token_hash: tokenHash, created_by: createdBy,
    created_at: now, expires_at: expiresAt, used_at: null, revoked_at: null,
  });
  return { expiresAt };
}

async function findValidPasswordReset(tokenHash) {
  let reset;
  if (supabase) {
    const { data, error } = await supabase
      .from('password_resets')
      .select('user_id, expires_at')
      .eq('token_hash', tokenHash)
      .is('used_at', null)
      .is('revoked_at', null)
      .gt('expires_at', new Date().toISOString())
      .maybeSingle();
    if (error) throw databaseUnavailable('validar el enlace', error);
    reset = data;
  } else {
    reset = localPasswordResets.find(item =>
      item.token_hash === tokenHash && !item.used_at && !item.revoked_at &&
      new Date(item.expires_at).getTime() > Date.now());
  }
  if (!reset) return null;
  const user = await findUserById(reset.user_id);
  return user ? { user, expiresAt: reset.expires_at } : null;
}

async function completePasswordReset(tokenHash, passwordHash) {
  if (supabase) {
    const { data, error } = await supabase.rpc('complete_password_reset', {
      target_token_hash: tokenHash,
      target_password_hash: passwordHash,
    });
    if (error) {
      if (error.message?.includes('reset link is invalid')) throw new PasswordResetError(RESET_LINK_INVALID, 410);
      throw new Error('No se pudo cambiar la contraseña. Verifica que aplicaste supabase_password_resets.sql.');
    }
    return findUserById(data);
  }
  const reset = localPasswordResets.find(item =>
    item.token_hash === tokenHash && !item.used_at && !item.revoked_at &&
    new Date(item.expires_at).getTime() > Date.now());
  const user = reset && localUsers.find(item => item.id === reset.user_id);
  if (!user) throw new PasswordResetError(RESET_LINK_INVALID, 410);
  const now = new Date().toISOString();
  reset.used_at = now;
  for (const other of localPasswordResets) {
    if (other.user_id === user.id && !other.used_at && !other.revoked_at) other.revoked_at = now;
  }
  user.password_hash = passwordHash;
  user.password_changed_at = now;
  return user;
}

async function findUserByEmail(email) {
  if (supabase) {
    const { data, error } = await supabase
      .from('users')
      .select('*')
      .eq('email', email.toLowerCase())
      .limit(1)
      .maybeSingle();
    if (error) {
      throw databaseUnavailable('consultar el usuario', error);
    }
    return data || null;
  }
  return localUsers.find(u => u.email === email.toLowerCase()) || null;
}

async function findUserById(id) {
  if (supabase) {
    const { data, error } = await supabase
      .from('users')
      .select('id, email, full_name, role, is_active, created_at, max_profiles, account_expires_at, password_changed_at')
      .eq('id', id)
      .limit(1)
      .maybeSingle();
    if (error) {
      throw databaseUnavailable('validar la cuenta', error);
    }
    return data || null;
  }
  return localUsers.find(u => u.id === id) || null;
}

async function isUserAccountValid(userId) {
  if (!userId) return { valid: true };
  try {
    const user = await findUserById(userId);
    if (!user) return { valid: true };
    if (user.is_active === false) {
      return {
        valid: false,
        reason: 'ACCOUNT_SUSPENDED',
        message: 'La cuenta asociada a esta ficha médica ha sido suspendida por el administrador.'
      };
    }
    if (user.account_expires_at && new Date(user.account_expires_at).getTime() <= Date.now()) {
      return {
        valid: false,
        reason: 'ACCOUNT_EXPIRED',
        message: 'El plan de suscripción de esta ficha médica ha vencido. Contacte al titular.'
      };
    }
    return { valid: true };
  } catch (error) {
    console.error('[Auth DB] isUserAccountValid:', error.message);
    return { valid: true };
  }
}

async function saveUser(user) {
  if (supabase) {
    const { data, error } = await supabase
      .from('users')
      .insert([{
        id: user.id,
        email: user.email,
        password_hash: user.password_hash,
        full_name: user.full_name,
        role: user.role || 'user',
        is_active: true,
        max_profiles: user.max_profiles ?? null,
        account_expires_at: user.account_expires_at ?? null,
        created_at: user.created_at
      }])
      .select('id, email, full_name, role, is_active, created_at, max_profiles, account_expires_at')
      .single();

    if (error) {
      throw databaseUnavailable('guardar la cuenta', error);
    }
    return data;
  }
  localUsers.push(user);
  return user;
}

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    fullName: user.full_name || user.fullName,
    role: user.role || 'user',
    isActive: user.is_active !== false,
    createdAt: user.created_at || user.createdAt,
    maxProfiles: user.max_profiles ?? null,
    accountExpiresAt: user.account_expires_at ?? null,
  };
}

async function listUsers() {
  if (supabase) {
    const { data, error } = await supabase
      .from('users')
      .select('id, email, full_name, role, is_active, created_at, max_profiles, account_expires_at')
      .order('created_at', { ascending: false });
    if (error) {
      console.error('[Auth DB] listUsers:', error.message);
      throw new Error('No se pudieron cargar los usuarios.');
    }
    return data.map(publicUser);
  }
  return localUsers
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .map(publicUser);
}

async function setUserLimits(id, { maxProfiles, accountExpiresAt }) {
  if (supabase) {
    const { data, error } = await supabase
      .from('users')
      .update({
        max_profiles: maxProfiles,
        account_expires_at: accountExpiresAt,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select('id, email, full_name, role, is_active, created_at, max_profiles, account_expires_at')
      .maybeSingle();
    if (error) {
      console.error('[Auth DB] setUserLimits:', error.message);
      throw new Error('No se pudieron guardar los límites. Verifica que aplicaste supabase_account_limits.sql.');
    }
    return data;
  }

  const user = localUsers.find(entry => entry.id === id);
  if (!user) return null;
  user.max_profiles = maxProfiles;
  user.account_expires_at = accountExpiresAt;
  user.updated_at = new Date().toISOString();
  return user;
}

async function setUserStatus(id, isActive) {
  if (supabase) {
    const { error } = await supabase.rpc('admin_set_user_status', {
      target_user_id: id,
      new_is_active: isActive
    });
    if (error) {
      console.error('[Auth DB] setUserStatus:', error.message);
      if (error.code === 'P0001') throw new Error('No puedes suspender al último administrador activo.');
      throw new Error('No se pudo actualizar el estado de la cuenta.');
    }
    return findUserById(id);
  }

  const user = localUsers.find(entry => entry.id === id);
  if (!user) return null;
  if (!isActive && user.role === 'admin' && user.is_active !== false &&
      localUsers.filter(entry => entry.role === 'admin' && entry.is_active !== false).length <= 1) {
    throw new Error('No puedes suspender al último administrador activo.');
  }
  user.is_active = isActive;
  user.updated_at = new Date().toISOString();
  return user;
}

async function setUserRole(id, role) {
  if (supabase) {
    const { error } = await supabase.rpc('admin_set_user_role', {
      target_user_id: id,
      new_role: role
    });
    if (error) {
      console.error('[Auth DB] setUserRole:', error.message);
      if (error.code === 'P0001') throw new Error('No puedes retirar el rol del último administrador activo.');
      throw new Error('No se pudo actualizar el rol del usuario.');
    }
    return findUserById(id);
  }

  const user = localUsers.find(entry => entry.id === id);
  if (!user) return null;
  if (role !== 'admin' && user.role === 'admin' && user.is_active !== false &&
      localUsers.filter(entry => entry.role === 'admin' && entry.is_active !== false).length <= 1) {
    throw new Error('No puedes retirar el rol del último administrador activo.');
  }
  user.role = role;
  user.updated_at = new Date().toISOString();
  return user;
}

async function deleteUserAccount(id) {
  if (supabase) {
    const db = require('./db');
    // La función SQL borra las fichas, pero no las fotos del Storage: se anotan antes.
    const profileIds = (await db.getAllProfiles(id)).map(profile => profile.id);
    const { data, error } = await supabase.rpc('admin_delete_user', {
      target_user_id: id
    });
    if (error) {
      console.error('[Auth DB] deleteUserAccount:', error.message);
      if (error.code === 'P0001') throw new Error('No puedes eliminar al último administrador activo.');
      throw new Error('No se pudo eliminar la cuenta.');
    }
    if (data === true) await db.removeProfilePhotos(profileIds);
    return data === true;
  }

  const user = localUsers.find(entry => entry.id === id);
  if (!user) return false;
  if (user.role === 'admin' && user.is_active !== false &&
      localUsers.filter(entry => entry.role === 'admin' && entry.is_active !== false).length <= 1) {
    throw new Error('No puedes eliminar al último administrador activo.');
  }
  await require('./db').deleteProfilesForUser(id);
  localUsers.splice(localUsers.indexOf(user), 1);
  return true;
}

// ==========================================
// 🛡️ MIDDLEWARE DE AUTENTICACIÓN JWT
// ==========================================

/**
 * verifyToken - Middleware que protege rutas privadas.
 * Extrae el JWT del header Authorization: Bearer <token>
 * Si es válido, agrega req.user con los datos del usuario.
 */
const verifyToken = async (req, res, next) => {
  const { token, viaCookie } = getRequestToken(req);

  if (!token) {
    return res.status(401).json({
      error: 'Acceso denegado.',
      detail: 'Inicia sesión. Los clientes de API pueden usar el header Authorization: Bearer <token>.'
    });
  }

  // Con cookie, las acciones que modifican datos exigen la cabecera anti-CSRF.
  if (viaCookie && !SAFE_METHODS.has(req.method) && !hasCsrfHeader(req)) {
    return res.status(403).json({
      error: 'Solicitud rechazada por seguridad. Recarga la página e inténtalo de nuevo.',
      code: 'CSRF_HEADER_REQUIRED',
    });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: [JWT_ALGORITHM] });
    const user = await findUserById(decoded.userId);
    if (!user || user.is_active === false) {
      return res.status(401).json({
        error: 'Esta cuenta está suspendida o ya no existe.',
        code: 'ACCOUNT_SUSPENDED'
      });
    }
    if ((decoded.pwc ?? 0) !== passwordChangedMarker(user)) {
      return res.status(401).json({
        error: 'La contraseña de esta cuenta cambió. Inicia sesión nuevamente.',
        code: 'SESSION_REVOKED',
      });
    }
    if (user.account_expires_at && new Date(user.account_expires_at).getTime() <= Date.now()) {
      return res.status(403).json({
        error: 'La cuenta venció. Contacta al administrador para renovarla.',
        code: 'ACCOUNT_EXPIRED',
      });
    }
    req.user = {
      ...decoded,
      email: user.email,
      fullName: user.full_name || user.fullName,
      role: user.role || 'user',
      maxProfiles: user.max_profiles ?? null,
      accountExpiresAt: user.account_expires_at ?? null,
    };
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({
        error: 'Token expirado.',
        detail: 'Tu sesión ha vencido. Inicia sesión nuevamente.',
        code: 'TOKEN_EXPIRED'
      });
    }
    if (error.name === 'JsonWebTokenError' || error.name === 'NotBeforeError') {
      return res.status(403).json({
        error: 'Token inválido.',
        detail: 'El token proporcionado no es válido o fue manipulado.',
        code: 'TOKEN_INVALID'
      });
    }
    console.error('[Auth] Error al validar el usuario autenticado:', error);
    return res.status(503).json({ error: 'No se pudo verificar el estado de la cuenta.' });
  }
};

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Se requieren privilegios de administrador.' });
  }
  next();
}

// ==========================================
// RUTAS DE AUTENTICACIÓN (Públicas)
// ==========================================

router.post('/register', (req, res) => {
  res.status(403).json({
    error: 'El registro está cerrado. Solicita una invitación al administrador.',
    code: 'INVITATION_REQUIRED',
  });
});

router.get('/invitation/:token', invitationLimiter, async (req, res) => {
  const { token } = req.params;
  if (!INVITATION_TOKEN_PATTERN.test(token)) {
    return res.status(400).json({ error: 'El enlace de invitación no es válido.' });
  }
  try {
    const invitation = await findValidInvitation(hashInvitationToken(token));
    if (!invitation) {
      return res.status(410).json({ error: 'La invitación expiró, ya se usó o fue revocada.' });
    }
    res.json({
      email: invitation.email,
      fullName: invitation.full_name,
      plan: invitation.plan_type ?? null,
      expiresAt: invitation.expires_at,
    });
  } catch (error) {
    console.error('[Auth] Error al consultar la invitación:', error);
    res.status(503).json({ error: 'No se pudo validar la invitación.' });
  }
});

router.post('/invitation/accept', invitationLimiter, async (req, res) => {
  // Cualquier `plan` enviado por el cliente se ignora: el plan viene de la invitación.
  const { token, password } = req.body || {};
  if (typeof token !== 'string' || !INVITATION_TOKEN_PATTERN.test(token)) {
    return res.status(400).json({ error: 'El enlace de invitación no es válido.' });
  }
  if (typeof password !== 'string' || password.length < 12) {
    return res.status(400).json({ error: 'La contraseña debe tener al menos 12 caracteres.' });
  }
  try {
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const user = await acceptInvitation(hashInvitationToken(token), passwordHash);
    console.log(`[Auth] Invitación aceptada: cuenta ${user.id}`);
    res.status(201).json({
      message: 'Cuenta activada. Ya puedes iniciar sesión.',
      user: publicUser(user),
    });
  } catch (error) {
    if (error.message.includes('invitación')) {
      return res.status(410).json({ error: error.message });
    }
    if (error.message.includes('ya tiene una cuenta')) {
      return res.status(409).json({ error: error.message });
    }
    if (error.code === 'DATABASE_UNAVAILABLE') {
      return res.status(503).json({ error: 'No se pudo conectar con Supabase.' });
    }
    console.error('[Auth] Error al aceptar invitación:', error);
    res.status(503).json({ error: 'No se pudo activar la cuenta. Inténtalo nuevamente en unos minutos.' });
  }
});

// Página del enlace de restablecimiento: a quién pertenece y hasta cuándo vale.
router.get('/password-reset/:token', passwordResetLimiter, async (req, res) => {
  const { token } = req.params;
  if (!INVITATION_TOKEN_PATTERN.test(token)) {
    return res.status(400).json({ error: 'El enlace para restablecer la contraseña no es válido.' });
  }
  try {
    const reset = await findValidPasswordReset(hashInvitationToken(token));
    if (!reset) return res.status(410).json({ error: RESET_LINK_INVALID });
    res.json({ email: reset.user.email, expiresAt: reset.expiresAt });
  } catch (error) {
    console.error('[Auth] Error al consultar el enlace de restablecimiento:', error);
    res.status(503).json({ error: 'No se pudo validar el enlace.' });
  }
});

router.post('/password-reset/complete', passwordResetLimiter, async (req, res) => {
  const { token, password } = req.body || {};
  if (typeof token !== 'string' || !INVITATION_TOKEN_PATTERN.test(token)) {
    return res.status(400).json({ error: 'El enlace para restablecer la contraseña no es válido.' });
  }
  if (typeof password !== 'string' || password.length < 12) {
    return res.status(400).json({ error: 'La contraseña debe tener al menos 12 caracteres.' });
  }
  try {
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const user = await completePasswordReset(hashInvitationToken(token), passwordHash);
    console.log(`[Auth] Contraseña restablecida: cuenta ${user.id}`);
    res.json({ message: 'Contraseña actualizada. Ya puedes iniciar sesión.', email: user.email });
  } catch (error) {
    if (error instanceof PasswordResetError) return res.status(error.status).json({ error: error.message });
    console.error('[Auth] Error al restablecer la contraseña:', error);
    res.status(503).json({ error: 'No se pudo cambiar la contraseña. Inténtalo nuevamente en unos minutos.' });
  }
});

// Los planes son pagados: solo el administrador los asigna (al invitar o desde
// PATCH /admin/users/:id/limits). Se mantiene la ruta para responder con un
// mensaje claro a versiones antiguas del panel.
router.post('/select-plan', verifyToken, (req, res) => {
  res.status(403).json({
    error: 'El plan lo asigna el administrador. Contáctalo para contratar, renovar o cambiar tu plan.',
    code: 'PLAN_ASSIGNED_BY_ADMIN',
  });
});

router.get('/admin/invitations', verifyToken, requireAdmin, async (req, res) => {
  try {
    res.json(await listInvitations());
  } catch (error) {
    console.error('[Auth] Error al listar invitaciones:', error);
    res.status(500).json({ error: error.message || 'No se pudieron cargar las invitaciones.' });
  }
});

router.post('/admin/invitations', verifyToken, requireAdmin, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ error: 'Ingresa un correo electrónico válido.' });
  }
  if (!fullName || fullName.length > 160) {
    return res.status(400).json({ error: 'Ingresa un nombre de hasta 160 caracteres.' });
  }
  const planType = normalizePlanType(req.body?.plan);
  if (!planType) {
    return res.status(400).json({ error: 'Elige el plan de la cuenta: individual, familiar, institucion o ilimitado.' });
  }
  try {
    if (await findUserByEmail(email)) {
      return res.status(409).json({ error: 'Ese correo ya tiene una cuenta. Puedes reactivarla desde la administración.' });
    }
    const token = randomBytes(32).toString('base64url');
    const invitation = await createInvitation({
      email,
      fullName,
      planType,
      tokenHash: hashInvitationToken(token),
      createdBy: req.user.userId,
    });
    const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
    const invitationUrl = new URL(`/accept-invitation.html?token=${encodeURIComponent(token)}`, baseUrl).toString();
    res.status(201).json({
      invitation,
      invitationUrl,
      message: 'Enlace generado. Cópialo ahora y envíalo al usuario; no volverá a mostrarse.',
    });
  } catch (error) {
    if (error.message.includes('ya tiene una cuenta')) {
      return res.status(409).json({ error: error.message });
    }
    console.error('[Auth] Error al crear invitación:', error);
    res.status(500).json({ error: error.message || 'No se pudo crear la invitación.' });
  }
});

router.post('/admin/invitations/:id/revoke', verifyToken, requireAdmin, async (req, res) => {
  if (!UUID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ error: 'El identificador de invitación no es válido.' });
  }
  try {
    if (!await revokeInvitation(req.params.id)) {
      return res.status(404).json({ error: 'La invitación no existe o ya fue utilizada/revocada.' });
    }
    res.json({ message: 'Invitación revocada.' });
  } catch (error) {
    console.error('[Auth] Error al revocar invitación:', error);
    res.status(500).json({ error: 'No se pudo revocar la invitación.' });
  }
});

router.delete('/admin/invitations/:id', verifyToken, requireAdmin, async (req, res) => {
  if (!UUID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ error: 'El identificador de invitación no es válido.' });
  }
  try {
    if (!await deleteInvitation(req.params.id)) {
      return res.status(404).json({ error: 'El registro de invitación no existe.' });
    }
    res.json({ message: 'Registro de invitación eliminado. La cuenta, si existe, no fue modificada.' });
  } catch (error) {
    console.error('[Auth] Error al eliminar registro de invitación:', error);
    res.status(500).json({ error: error.message || 'No se pudo eliminar el registro de invitación.' });
  }
});

// El administrador genera un enlace de un solo uso para que el usuario elija una
// nueva contraseña. Se muestra una sola vez y queda en el registro de accesos.
router.post('/admin/users/:id/password-reset', verifyToken, requireAdmin, async (req, res) => {
  if (!UUID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ error: 'El identificador de usuario no es válido.' });
  }
  try {
    const token = randomBytes(32).toString('base64url');
    const { expiresAt } = await createPasswordReset({
      userId: req.params.id,
      tokenHash: hashInvitationToken(token),
      createdBy: req.user.userId,
    });
    recordAccess({
      event: 'admin_password_reset_link',
      profileOwnerId: req.params.id,
      actorUserId: req.user.userId,
      ip: req.ip,
    });
    const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
    const resetUrl = new URL(`/reset-password.html?token=${encodeURIComponent(token)}`, baseUrl).toString();
    res.status(201).json({
      resetUrl,
      expiresAt,
      message: 'Enlace generado. Cópialo ahora y envíalo al usuario; no volverá a mostrarse. Vence en 24 horas.',
    });
  } catch (error) {
    if (error instanceof PasswordResetError) return res.status(error.status).json({ error: error.message });
    console.error('[Auth] Error al crear enlace de restablecimiento:', error);
    res.status(500).json({ error: 'No se pudo crear el enlace.' });
  }
});

/**
 * POST /api/auth/login
 * Iniciar sesión y obtener un token JWT.
 * Body: { email, password }
 */
router.post('/login', loginPerIpLimiter, loginPerAccountLimiter, async (req, res) => {
  try {
    // Solo JSON: un formulario de otro sitio no puede enviarlo sin preflight CORS,
    // así nadie puede iniciar sesión en tu navegador con la cuenta de un atacante.
    if (!req.is('application/json')) {
      return res.status(415).json({ error: 'El inicio de sesión debe enviarse como JSON.' });
    }
    const { email, password } = req.body || {};

    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      return res.status(400).json({ error: 'El correo y la contraseña son obligatorios.' });
    }

    // Buscar usuario por correo
    const user = await findUserByEmail(email);

    // Siempre se ejecuta bcrypt (contra un hash falso si la cuenta no existe) para
    // que el tiempo de respuesta no revele qué correos están registrados.
    const passwordField = user?.password_hash || user?.passwordHash;
    const passwordMatches = await bcrypt.compare(password, passwordField || DUMMY_PASSWORD_HASH);
    const isValid = Boolean(user && passwordField && passwordMatches);

    if (!isValid) {
      // Mismo mensaje para no revelar si el email existe o no
      return res.status(401).json({ error: 'Credenciales inválidas. Verifica tu correo y contraseña.' });
    }
    // El estado de la cuenta solo se revela a quien conoce la contraseña.
    if (user.is_active === false) {
      return res.status(403).json({
        error: 'La cuenta está suspendida. Contacta al administrador.',
        code: 'ACCOUNT_SUSPENDED'
      });
    }
    if (user.account_expires_at && new Date(user.account_expires_at).getTime() <= Date.now()) {
      return res.status(403).json({
        error: 'La cuenta venció. Contacta al administrador para renovarla.',
        code: 'ACCOUNT_EXPIRED',
      });
    }

    // Generar JWT firmado
    const token = jwt.sign(
      {
        userId: user.id,
        email: user.email,
        role: user.role || 'user',
        pwc: passwordChangedMarker(user),
      },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN, algorithm: JWT_ALGORITHM }
    );

    const expiresAtMs = jwt.decode(token).exp * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();

    console.log(`[Auth] Login exitoso: cuenta ${user.id}`);

    // El navegador recibe la sesión solo en la cookie httpOnly. El token en el
    // cuerpo se entrega únicamente a clientes de API que lo piden explícitamente.
    res.cookie(SESSION_COOKIE, token, sessionCookieOptions(expiresAtMs - Date.now()));
    const wantsBearer = String(req.get('x-auth-mode') || '').toLowerCase() === 'bearer';

    res.json({
      message: 'Inicio de sesión exitoso.',
      ...(wantsBearer ? { token } : {}),
      expiresAt,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name || user.fullName,
        role: user.role || 'user',
        isActive: user.is_active !== false,
        maxProfiles: user.max_profiles ?? null,
        accountExpiresAt: user.account_expires_at ?? null,
      }
    });
  } catch (error) {
    console.error('[Auth] Error en /login:', error);
    if (error.code === 'DATABASE_UNAVAILABLE') {
      return res.status(503).json({
        error: 'No se pudo conectar con Supabase. Revisa la URL del proyecto y la conexión.'
      });
    }
    res.status(500).json({ error: 'Error interno al procesar el inicio de sesión.' });
  }
});

/**
 * POST /api/auth/logout
 * Borra la cookie de sesión. Exige la cabecera anti-CSRF para que otro sitio
 * no pueda cerrar la sesión del usuario.
 */
router.post('/logout', async (req, res) => {
  if (!hasCsrfHeader(req)) {
    return res.status(403).json({ error: 'Solicitud rechazada por seguridad.', code: 'CSRF_HEADER_REQUIRED' });
  }

  // Con un token válido, además de borrar la cookie se invalida en el servidor:
  // si alguien copió el token, deja de servir. Cierra las sesiones de la cuenta en
  // todos los dispositivos. Un token vencido, falso o ya revocado no revoca nada.
  let sessionsRevoked = false;
  const { token } = getRequestToken(req);
  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: [JWT_ALGORITHM] });
      const user = await findUserById(decoded.userId);
      if (user && (decoded.pwc ?? 0) === passwordChangedMarker(user)) {
        sessionsRevoked = await revokeUserSessions(user.id);
      }
    } catch (error) {
      if (!['TokenExpiredError', 'JsonWebTokenError', 'NotBeforeError'].includes(error.name)) {
        console.error('[Auth] No se pudo invalidar la sesión al cerrarla:', error);
      }
    }
  }

  res.clearCookie(SESSION_COOKIE, sessionCookieOptions());
  res.json({ message: 'Sesión cerrada.', sessionsRevoked });
});

/**
 * GET /api/auth/me
 * Obtener información del usuario autenticado actualmente.
 * Requiere la cookie de sesión o Authorization: Bearer <token>.
 */
router.get('/me', verifyToken, (req, res) => {
  res.json({
    id: req.user.userId,
    email: req.user.email,
    fullName: req.user.fullName,
    role: req.user.role,
    isActive: true,
    maxProfiles: req.user.maxProfiles,
    accountExpiresAt: req.user.accountExpiresAt,
    tokenInfo: {
      issuedAt: new Date(req.user.iat * 1000).toISOString(),
      expiresAt: new Date(req.user.exp * 1000).toISOString()
    }
  });
});

router.get('/admin/users', verifyToken, requireAdmin, async (req, res) => {
  try {
    res.json(await listUsers());
  } catch (error) {
    console.error('[Auth] Error al listar usuarios:', error);
    res.status(500).json({ error: 'No se pudieron cargar los usuarios.' });
  }
});

router.patch('/admin/users/:id/status', verifyToken, requireAdmin, async (req, res) => {
  const { isActive } = req.body || {};
  if (!UUID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ error: 'El identificador del usuario no es válido.' });
  }
  if (typeof isActive !== 'boolean') {
    return res.status(400).json({ error: 'isActive debe ser un valor booleano.' });
  }
  if (req.params.id === req.user.userId) {
    return res.status(400).json({ error: 'No puedes cambiar el estado de tu propia cuenta.' });
  }

  try {
    const user = await setUserStatus(req.params.id, isActive);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });
    res.json(publicUser(user));
  } catch (error) {
    if (error.message.includes('último administrador')) {
      return res.status(409).json({ error: error.message });
    }
    console.error('[Auth] Error al cambiar estado de usuario:', error);
    res.status(500).json({ error: 'No se pudo cambiar el estado del usuario.' });
  }
});

router.patch('/admin/users/:id/role', verifyToken, requireAdmin, async (req, res) => {
  const { role } = req.body || {};
  if (!UUID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ error: 'El identificador del usuario no es válido.' });
  }
  if (!['user', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'role debe ser "user" o "admin".' });
  }
  if (req.params.id === req.user.userId) {
    return res.status(400).json({ error: 'No puedes cambiar tu propio rol.' });
  }

  try {
    const user = await setUserRole(req.params.id, role);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });
    res.json(publicUser(user));
  } catch (error) {
    if (error.message.includes('último administrador')) {
      return res.status(409).json({ error: error.message });
    }
    console.error('[Auth] Error al cambiar rol de usuario:', error);
    res.status(500).json({ error: 'No se pudo cambiar el rol del usuario.' });
  }
});

router.patch('/admin/users/:id/limits', verifyToken, requireAdmin, async (req, res) => {
  if (!UUID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ error: 'El identificador del usuario no es válido.' });
  }

  const { maxProfiles, accountExpiresAt } = req.body || {};
  if (!Object.hasOwn(req.body || {}, 'maxProfiles') || !Object.hasOwn(req.body || {}, 'accountExpiresAt')) {
    return res.status(400).json({ error: 'Debes indicar maxProfiles y accountExpiresAt; usa null para ilimitado o sin vencimiento.' });
  }
  if (maxProfiles !== null && (!Number.isInteger(maxProfiles) || maxProfiles < 1 || maxProfiles > 10000)) {
    return res.status(400).json({ error: 'maxProfiles debe ser un entero entre 1 y 10000, o null para ilimitado.' });
  }
  if (accountExpiresAt !== null && (
    typeof accountExpiresAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(accountExpiresAt) ||
    Number.isNaN(Date.parse(`${accountExpiresAt}T00:00:00.000Z`)) ||
    new Date(`${accountExpiresAt}T00:00:00.000Z`).toISOString().slice(0, 10) !== accountExpiresAt
  )) {
    return res.status(400).json({ error: 'accountExpiresAt debe ser una fecha válida YYYY-MM-DD o null para no vencer.' });
  }

  const expiresAt = accountExpiresAt
    ? new Date(`${accountExpiresAt}T23:59:59.999Z`).toISOString()
    : null;
  try {
    const user = await setUserLimits(req.params.id, { maxProfiles, accountExpiresAt: expiresAt });
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });
    res.json(publicUser(user));
  } catch (error) {
    console.error('[Auth] Error al actualizar límites de la cuenta:', error);
    res.status(500).json({ error: error.message || 'No se pudieron actualizar los límites.' });
  }
});

router.delete('/admin/users/:id', verifyToken, requireAdmin, async (req, res) => {
  if (!UUID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ error: 'El identificador del usuario no es válido.' });
  }
  if (req.params.id === req.user.userId) {
    return res.status(400).json({ error: 'No puedes eliminar tu propia cuenta.' });
  }

  try {
    const deleted = await deleteUserAccount(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Usuario no encontrado.' });
    recordAccess({
      event: 'admin_delete_user',
      profileOwnerId: req.params.id,
      actorUserId: req.user.userId,
      ip: req.ip,
    });
    res.json({ message: 'Cuenta y perfiles asociados eliminados.' });
  } catch (error) {
    if (error.message.includes('último administrador')) {
      return res.status(409).json({ error: error.message });
    }
    console.error('[Auth] Error al eliminar cuenta:', error);
    res.status(500).json({ error: 'No se pudo eliminar la cuenta.' });
  }
});

/**
 * POST /api/auth/verify
 * Verificar si un token JWT es válido (útil para el frontend).
 * Body: { token }
 */
router.post('/verify', verifyToken, (req, res) => {
  res.json({
    valid: true,
    user: {
      id: req.user.userId,
      email: req.user.email,
      fullName: req.user.fullName,
      role: req.user.role,
      maxProfiles: req.user.maxProfiles,
      accountExpiresAt: req.user.accountExpiresAt,
    },
    expiresAt: new Date(req.user.exp * 1000).toISOString()
  });
});

const authModule = { router, verifyToken, isUserAccountValid, findUserById, SESSION_COOKIE };
if (process.env.NODE_ENV === 'test') {
  authModule.setLocalUserRoleForTests = (id, role) => {
    const user = localUsers.find(entry => entry.id === id);
    if (!user) throw new Error('Test user not found.');
    user.role = role;
  };
  authModule.expirePasswordResetsForTests = userId => {
    for (const reset of localPasswordResets) {
      if (reset.user_id === userId) reset.expires_at = new Date(Date.now() - 1000).toISOString();
    }
  };
  authModule.createLocalUserForTests = async ({ email, password, fullName, role = 'user', isActive = true }) => {
    if (supabase) throw new Error('Local test users cannot be created while Supabase is configured.');
    const user = await saveUser({
      id: uuidv4(),
      email: email.toLowerCase(),
      password_hash: await bcrypt.hash(password, BCRYPT_ROUNDS),
      full_name: fullName,
      role,
      is_active: isActive,
      max_profiles: null,
      account_expires_at: null,
      created_at: new Date().toISOString(),
    });
    return publicUser(user);
  };
}
module.exports = authModule;
