/**
 * app.js - Configuración de Express, middlewares y rutas de API
 * Módulo desacoplado del listener HTTP para facilitar pruebas unitarias y de integración.
 */

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const QRCode = require('qrcode');
const swaggerUi = require('swagger-ui-express');
const { v4: uuidv4 } = require('uuid');
const openApiSpec = require('./openapi');

// Sistema de autenticación JWT
const { router: authRouter, verifyToken, isUserAccountValid } = require('./auth');

const { emergencyLimiter } = require('./rateLimits');
const { recordAccess, listAccessLogs, OWNER_VISIBLE_EVENTS } = require('./accessLog');

const app = express();

// Detrás del proxy de Render, la IP real del cliente viene en X-Forwarded-For.
// Sin esto, todos los usuarios compartirían la IP del proxy y un solo límite.
// TRUST_PROXY permite ajustar el número de saltos de proxy si cambia la infraestructura.
const trustProxy = process.env.TRUST_PROXY ?? (process.env.NODE_ENV === 'production' ? '1' : '');
if (trustProxy) app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);

// ==========================================
// Middlewares Globales
// ==========================================
// CORS: el frontend se sirve desde este mismo servidor, así que no necesita CORS.
// Solo se permiten otros orígenes si se listan en CORS_ORIGINS (separados por coma).
// Sin la cabecera, el navegador impide que otros sitios lean las respuestas de la API.
const corsOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim().replace(/\/+$/, ''))
  .filter(Boolean);
app.use(cors({ origin: corsOrigins.length ? corsOrigins : false }));

// Las fotos se sirven con URL firmadas desde Supabase Storage: solo ese origen.
const supabaseOrigin = (() => {
  try {
    return new URL(process.env.SUPABASE_URL).origin;
  } catch {
    return null;
  }
})();

// Helmet + Content-Security-Policy estricta:
//  - Solo scripts propios (sin inline ni CDN): un texto inyectado no se ejecuta,
//    lo que protege el token de sesión guardado en el navegador.
//  - Imágenes solo propias, data:/blob: (QR y vista previa) y el Storage de Supabase:
//    la ficha pública no carga imágenes de terceros que rastreen a quien escanea.
//  - Los estilos inline se mantienen: las páginas los usan mucho y no ejecutan código.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        imgSrc: ["'self'", "data:", "blob:", ...(supabaseOrigin ? [supabaseOrigin] : [])],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  })
);

// Buscadores: nada se indexa salvo la entrada pública (login). Las fichas QR
// llevan el token en la URL; si alguien publica un enlace, no debe aparecer en
// Google. Va como cabecera para cubrir también la API, los scripts y los 404.
const INDEXABLE_PATHS = new Set(['/', '/login.html', '/robots.txt']);
app.use((req, res, next) => {
  if (!INDEXABLE_PATHS.has(req.path)) {
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  }
  next();
});

// Datos médicos y sesiones: ningún navegador ni caché intermedio debe guardarlos.
app.use((req, res, next) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/emergency/')) {
    res.set('Cache-Control', 'no-store');
  }
  next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Archivos estáticos del Frontend.
app.use(express.static(path.join(__dirname, 'public')));

// Documentación interactiva de la API: activa en desarrollo; en producción solo
// si API_DOCS_ENABLED=true (no conviene publicar el mapa completo de la API).
const apiDocsEnabled = process.env.API_DOCS_ENABLED === 'true' ||
  (process.env.API_DOCS_ENABLED !== 'false' && process.env.NODE_ENV !== 'production');
if (apiDocsEnabled) {
  app.get('/api-docs.json', (req, res) => {
    res.json(openApiSpec);
  });
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openApiSpec, {
    customSiteTitle: 'QR Emergencias API',
    swaggerOptions: {
      persistAuthorization: false,
    },
  }));
}

// Conexión a Base de Datos (Supabase con fallback local)
const db = require('./db');

// ==========================================
// Rutas de Autenticación
// ==========================================
app.use('/api/auth', authRouter);

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Se requieren privilegios de administrador.' });
  }
  next();
}

// Tope de tamaño de los campos de la ficha: sin él, una cuenta podría llenar la base
// con textos enormes (el cuerpo de la petición ya está limitado a 100 KB).
const PROFILE_TEXT_MAX = 200;
const PROFILE_NOTES_MAX = 5000;
const PROFILE_LIST_MAX_ITEMS = 50;
const PROFILE_LIST_ITEM_MAX = 300;
const PROFILE_TEXT_FIELDS = [
  'fullName', 'profile_name', 'birthDate', 'birth_date', 'nationalId', 'national_id',
  'bloodType', 'blood_type', 'preferredHospital', 'preferred_hospital',
];
const PROFILE_LIST_FIELDS = ['allergies', 'conditions', 'critical_conditions', 'medications'];
const PROFILE_OBJECT_FIELDS = ['primaryContact', 'secondaryContact', 'insurance'];

function oversizedText(value, max) {
  return typeof value === 'string' && value.length > max;
}

function profileFieldsTooLong(body) {
  for (const field of PROFILE_TEXT_FIELDS) {
    if (oversizedText(body[field], PROFILE_TEXT_MAX)) return field;
  }
  for (const field of ['medicalNotes', 'medical_notes']) {
    if (oversizedText(body[field], PROFILE_NOTES_MAX)) return field;
  }
  for (const field of PROFILE_LIST_FIELDS) {
    const value = body[field];
    if (Array.isArray(value)) {
      if (value.length > PROFILE_LIST_MAX_ITEMS ||
          value.some(item => oversizedText(item, PROFILE_LIST_ITEM_MAX))) return field;
    } else if (oversizedText(value, PROFILE_LIST_MAX_ITEMS * PROFILE_LIST_ITEM_MAX)) {
      return field;
    }
  }
  for (const field of PROFILE_OBJECT_FIELDS) {
    const value = body[field];
    if (value && typeof value === 'object' &&
        Object.values(value).some(item => oversizedText(item, PROFILE_TEXT_MAX))) return field;
  }
  return null;
}

function limitProfileFieldSizes(req, res, next) {
  const body = req.body;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const field = profileFieldsTooLong(body);
    if (field) {
      return res.status(400).json({
        error: `El campo "${field}" es demasiado largo.`,
        code: 'FIELD_TOO_LONG',
      });
    }
  }
  next();
}

const profileCreationQueues = new Map();

async function withProfileCreationLock(userId, action) {
  const previous = profileCreationQueues.get(userId) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  profileCreationQueues.set(userId, current);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (profileCreationQueues.get(userId) === current) profileCreationQueues.delete(userId);
  }
}

// Enmascara un identificador dejando visibles solo sus últimos `visible` caracteres
// alfanuméricos (p. ej. RUT 12.345.678-9 → •••••5678-9), suficiente para que un
// hospital confirme identidad sin exponer el dato completo a quien tenga una foto
// del QR. En valores cortos se muestra menos.
function maskIdentifier(value, visible) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  const alphanumerics = text.replace(/[^0-9a-z]/gi, '').length;
  const keep = alphanumerics > visible + 2 ? visible : Math.max(1, Math.floor(alphanumerics / 3));
  let start = text.length;
  for (let seen = 0; start > 0 && seen < keep;) {
    start -= 1;
    if (/[0-9a-z]/i.test(text[start])) seen += 1;
  }
  return `•••••${text.slice(start)}`;
}

function calculateAge(birthDate) {
  const match = typeof birthDate === 'string' && birthDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;

  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const parsedDate = new Date(Date.UTC(year, month - 1, day));
  if (parsedDate.toISOString().slice(0, 10) !== birthDate) return null;

  const today = new Date().toISOString().slice(0, 10);
  if (birthDate > today) return null;

  const [currentYear, currentMonth, currentDay] = today.split('-').map(Number);
  const age = currentYear - year - (
    currentMonth < month || (currentMonth === month && currentDay < day) ? 1 : 0
  );
  return age <= 130 ? age : null;
}

// ==========================================
// Rutas de Verificación de Salud (Health Check)
// ==========================================
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'OK',
    service: 'qr-emergencias-app',
    database: db.isSupabaseConnected() ? 'supabase_cloud' : 'local_memory',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime())
  });
});

// ==========================================
// Rutas de API - Perfiles de Emergencia
// ==========================================

// --- 1. ENDPOINT PÚBLICO V1 (Escaneo del QR por Paramédicos) ---
// Acceso instantáneo con token público seguro sin exponer el ID interno
app.get('/api/v1/emergency/:publicToken', emergencyLimiter, async (req, res) => {
  try {
    const { publicToken } = req.params;

    // Buscar solo por token público (UUID). Un valor inválido responde igual que uno inexistente.
    const profile = await db.getProfileByPublicToken(publicToken);

    if (!profile) {
      return res.status(404).json({ error: 'Perfil de emergencia no encontrado.' });
    }

    // Registro del escaneo (sin esperar: nunca debe demorar la ficha de emergencia).
    const ownerUserId = profile.userId || profile.user_id;
    const logScan = outcome => recordAccess({
      event: 'public_scan',
      outcome,
      profileId: profile.id,
      profileOwnerId: ownerUserId,
      ip: req.ip,
    });

    // Verificar si la tarjeta QR fue pausada o desactivada por el titular
    if (profile.is_active === false) {
      logScan('paused');
      return res.status(403).json({
        error: 'Perfil no disponible o desactivado temporalmente.',
        code: 'PROFILE_PAUSED',
        is_active: false,
        message: 'Esta ficha médica ha sido pausada o revocada por el titular.'
      });
    }

    // Verificar si la cuenta asociada al perfil está vencida o suspendida
    if (typeof isUserAccountValid === 'function' && ownerUserId) {
      const accountStatus = await isUserAccountValid(ownerUserId);
      if (!accountStatus.valid) {
        logScan(accountStatus.reason === 'ACCOUNT_EXPIRED' ? 'account_expired' : 'account_suspended');
        return res.status(403).json({
          error: accountStatus.message,
          code: accountStatus.reason,
          is_active: false,
          message: accountStatus.message
        });
      }
    }

    // Retornamos únicamente la información vital para paramédicos/emergencias
    // No se expone el ID interno: solo sirve para rutas autenticadas.
    // RUT y número de póliza van enmascarados (el titular y el admin los ven completos).
    const maskedNationalId = maskIdentifier(profile.nationalId, 5);
    const insurance = profile.insurance || {};
    const publicInsurance = {
      company: insurance.company || '',
      emergencyLine: insurance.emergencyLine || '',
      policyNumber: maskIdentifier(insurance.policyNumber, 4),
    };
    // URL firmada que vence: solo se entrega si la ficha está activa (comprobado arriba).
    const photoUrl = await db.resolvePhotoUrl(profile.photoUrl);
    logScan('ok');
    res.json({
      public_token: profile.public_token,
      is_active: profile.is_active !== false,
      profile_name: profile.fullName,
      fullName: profile.fullName,
      photo_url: photoUrl,
      photoUrl,
      birth_date: profile.birthDate || '',
      birthDate: profile.birthDate || '',
      age: profile.age,
      national_id: maskedNationalId,
      nationalId: maskedNationalId,
      blood_type: profile.bloodType,
      bloodType: profile.bloodType,
      organ_donor: Boolean(profile.organDonor),
      organDonor: Boolean(profile.organDonor),
      critical_conditions: profile.conditions || [],
      conditions: profile.conditions || [],
      allergies: profile.allergies || [],
      medications: profile.medications || [],
      medical_notes: profile.medicalNotes || '',
      medicalNotes: profile.medicalNotes || '',
      emergency_contacts: [
        profile.primaryContact,
        profile.secondaryContact
      ].filter(c => c && (c.name || c.phone)),
      primaryContact: profile.primaryContact,
      secondaryContact: profile.secondaryContact,
      insurance: publicInsurance,
      preferred_hospital: profile.preferredHospital,
      preferredHospital: profile.preferredHospital
    });
  } catch (error) {
    console.error('Error en /api/v1/emergency:', error);
    res.status(500).json({ error: 'Error al consultar la ficha médica.' });
  }
});

// 2. Obtener todos los perfiles (para el Dashboard)
app.get('/api/profiles', verifyToken, async (req, res) => {
  try {
    const all = await db.getAllProfiles(req.user.userId);
    const summaryList = all.map(p => ({
      id: p.id,
      public_token: p.public_token,
      is_active: p.is_active !== false,
      fullName: p.fullName,
      age: p.age,
      bloodType: p.bloodType,
      organDonor: p.organDonor,
      nationalId: p.nationalId,
      primaryContact: p.primaryContact,
      conditionsCount: Array.isArray(p.conditions) ? p.conditions.length : 0,
      allergiesCount: Array.isArray(p.allergies) ? p.allergies.length : 0,
      updatedAt: p.updatedAt
    }));
    res.json(summaryList);
  } catch (error) {
    console.error('Error al listar perfiles:', error);
    res.status(500).json({ error: 'Error al recuperar perfiles.' });
  }
});

app.get('/api/admin/profiles', verifyToken, requireAdmin, async (req, res) => {
  try {
    const profiles = await db.getAllProfiles();
    res.json(profiles.map(profile => ({
      id: profile.id,
      ownerUserId: profile.user_id,
      fullName: profile.fullName,
      bloodType: profile.bloodType,
      isActive: profile.is_active !== false,
      updatedAt: profile.updatedAt,
    })));
  } catch (error) {
    console.error('Error al listar fichas para administración:', error);
    res.status(500).json({ error: 'No se pudieron cargar las fichas médicas.' });
  }
});

// Registra una acción hecha con sesión (titular o admin) sobre una ficha.
function logProfileAction(req, event, profile) {
  recordAccess({
    event,
    profileId: profile.id,
    profileOwnerId: profile.user_id || profile.userId || null,
    actorUserId: req.user.userId,
    ip: req.ip,
  });
}

app.get('/api/admin/profiles/:id', verifyToken, requireAdmin, async (req, res) => {
  try {
    const profile = await db.getProfileByIdOrToken(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Ficha médica no encontrada.' });
    logProfileAction(req, 'admin_view_profile', profile);
    res.json(await db.withPhotoUrl(profile));
  } catch (error) {
    console.error('Error al consultar ficha para administración:', error);
    res.status(500).json({ error: 'No se pudo consultar la ficha médica.' });
  }
});

app.delete('/api/admin/profiles/:id', verifyToken, requireAdmin, async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return res.status(400).json({ error: 'El identificador de la ficha no es válido.' });
  }
  try {
    const profile = await db.getProfileByIdOrToken(req.params.id);
    const deleted = profile && await db.deleteProfile(profile.id);
    if (!deleted) return res.status(404).json({ error: 'Ficha médica no encontrada.' });
    logProfileAction(req, 'admin_delete_profile', profile);
    res.json({ message: 'Ficha médica eliminada correctamente.', id: req.params.id });
  } catch (error) {
    console.error('Error al eliminar ficha desde administración:', error);
    res.status(500).json({ error: 'No se pudo eliminar la ficha médica.' });
  }
});

// 3. Obtener un perfil específico por ID o Token (para Dashboard y Vista de Emergencia)
app.get('/api/profiles/:id', verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    const profile = await db.getProfileByIdOrToken(id, req.user.userId);

    if (!profile) {
      return res.status(404).json({
        error: 'Perfil de emergencia no encontrado',
        id
      });
    }

    res.json(await db.withPhotoUrl(profile));
  } catch (error) {
    console.error('Error al obtener perfil:', error);
    res.status(500).json({ error: 'Error al obtener el perfil.' });
  }
});

// 4. Crear nuevo perfil de emergencia (Compatible con /api/profiles y /api/v1/profiles)
// 🔒 PROTEGIDO: Requiere token JWT válido (Authorization: Bearer <token>)
const createProfileHandlerLocked = async (req, res) => {
  try {
    const body = req.body || {}; // Express 5: undefined si la petición no trae cuerpo
    const existingProfiles = await db.getAllProfiles(req.user.userId);
    if (req.user.maxProfiles !== null && existingProfiles.length >= req.user.maxProfiles) {
      return res.status(409).json({
        error: 'Se alcanzó el límite de fichas médicas asignado a esta cuenta.',
        code: 'PROFILE_LIMIT_REACHED',
        maxProfiles: req.user.maxProfiles,
        profileCount: existingProfiles.length,
      });
    }
    const fullName = (body.fullName || body.profile_name || '').trim();
    const bloodType = body.bloodType || body.blood_type;

    if (!fullName || !bloodType) {
      return res.status(400).json({
        error: 'Los campos nombre completo (fullName / profile_name) y grupo sanguíneo (bloodType / blood_type) son obligatorios.'
      });
    }

    const birthDate = body.birthDate ?? body.birth_date ?? '';
    const calculatedAge = birthDate ? calculateAge(birthDate) : null;
    if (birthDate && calculatedAge === null) {
      return res.status(400).json({ error: 'La fecha de nacimiento debe ser válida y no futura.' });
    }
    const age = birthDate ? calculatedAge : (body.age == null ? null : Number(body.age));
    if (age !== null && (!Number.isInteger(age) || age < 0 || age > 130)) {
      return res.status(400).json({ error: 'La edad debe ser un número entero entre 0 y 130.' });
    }

    const internalId = uuidv4();
    const publicToken = uuidv4();

    // Mapeo unificado compatible con snake_case de Gemini y camelCase existente
    const conditions = Array.isArray(body.conditions)
      ? body.conditions
      : (Array.isArray(body.critical_conditions) 
          ? body.critical_conditions 
          : (body.conditions ? body.conditions.split('\n').map(s => s.trim()).filter(Boolean) : []));

    const allergies = Array.isArray(body.allergies)
      ? body.allergies
      : (body.allergies ? body.allergies.split('\n').map(s => s.trim()).filter(Boolean) : []);

    const medications = Array.isArray(body.medications)
      ? body.medications
      : (body.medications ? body.medications.split('\n').map(s => s.trim()).filter(Boolean) : []);

    const primaryContact = body.primaryContact || (body.emergency_contacts && body.emergency_contacts[0]) || {
      name: '',
      relationship: '',
      phone: '',
      whatsapp: ''
    };

    const secondaryContact = body.secondaryContact || (body.emergency_contacts && body.emergency_contacts[1]) || {
      name: '',
      relationship: '',
      phone: '',
      whatsapp: ''
    };

    const newProfile = {
      id: internalId,
      user_id: req.user.userId,
      public_token: publicToken,
      is_active: true,
      fullName,
      birthDate,
      age,
      nationalId: (body.nationalId || body.national_id || '').trim(),
      bloodType,
      organDonor: Boolean(body.organDonor || body.organ_donor),
      // La foto solo se asigna subiendo una imagen (POST /api/profiles/:id/photo).
      photoUrl: '',
      primaryContact: {
        name: primaryContact.name || '',
        relationship: primaryContact.relationship || '',
        phone: primaryContact.phone || '',
        whatsapp: primaryContact.phone ? primaryContact.phone.replace(/[^0-9]/g, '') : ''
      },
      secondaryContact: {
        name: secondaryContact.name || '',
        relationship: secondaryContact.relationship || '',
        phone: secondaryContact.phone || '',
        whatsapp: secondaryContact.phone ? secondaryContact.phone.replace(/[^0-9]/g, '') : ''
      },
      allergies,
      conditions,
      medications,
      insurance: {
        company: body.insurance?.company || '',
        policyNumber: body.insurance?.policyNumber || '',
        emergencyLine: body.insurance?.emergencyLine || ''
      },
      preferredHospital: body.preferredHospital || body.preferred_hospital || '',
      medicalNotes: body.medicalNotes || body.medical_notes || '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const saved = await db.createProfile(newProfile);

    res.status(201).json({
      message: 'Perfil de emergencia creado con éxito',
      profile_id: saved.id,
      id: saved.id,
      ...saved
    });
  } catch (error) {
    if (error.code === 'PROFILE_LIMIT_REACHED') {
      return res.status(409).json({ error: error.message, code: error.code });
    }
    console.error('Error al crear perfil:', error);
    res.status(500).json({ error: 'No se pudo crear la ficha médica. Inténtalo nuevamente.' });
  }
};

const createProfileHandler = (req, res) =>
  withProfileCreationLock(req.user.userId, () => createProfileHandlerLocked(req, res));

app.post('/api/profiles', verifyToken, limitProfileFieldSizes, createProfileHandler);
app.post('/api/v1/profiles', verifyToken, limitProfileFieldSizes, createProfileHandler);

// 5. Alternar estado Activo / Pausado de una ficha (Interruptor de seguridad)
// 🔒 PROTEGIDO: Requiere token JWT válido
app.patch('/api/profiles/:id/status', verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    const updated = await db.toggleProfileStatus(id, req.body?.is_active, req.user.userId);

    if (!updated) {
      return res.status(404).json({ error: 'Perfil no encontrado.' });
    }

    res.json({
      message: updated.is_active ? 'Ficha médica activada' : 'Ficha médica desactivada',
      id: updated.id,
      is_active: updated.is_active
    });
  } catch (error) {
    console.error('Error al cambiar estado:', error);
    res.status(500).json({ error: 'No se pudo cambiar el estado del QR. Inténtalo nuevamente.' });
  }
});

// 5b. Regenerar el QR (nuevo token público). El QR anterior deja de funcionar.
// 🔒 PROTEGIDO: el titular de la ficha o un administrador.
function sendRotatedToken(res, updated) {
  if (!updated) return res.status(404).json({ error: 'Perfil no encontrado.' });
  res.json({
    message: 'Código QR regenerado. El QR anterior ya no funciona; imprime o pide el nuevo.',
    id: updated.id,
    public_token: updated.public_token,
  });
}

app.post('/api/profiles/:id/rotate-token', verifyToken, async (req, res) => {
  try {
    const updated = await db.rotatePublicToken(req.params.id, req.user.userId);
    if (updated) logProfileAction(req, 'owner_rotate_qr', updated);
    sendRotatedToken(res, updated);
  } catch (error) {
    console.error('Error al regenerar QR:', error);
    res.status(500).json({ error: 'No se pudo regenerar el código QR.' });
  }
});

app.post('/api/admin/profiles/:id/rotate-token', verifyToken, requireAdmin, async (req, res) => {
  try {
    const updated = await db.rotatePublicToken(req.params.id);
    if (updated) logProfileAction(req, 'admin_rotate_qr', updated);
    sendRotatedToken(res, updated);
  } catch (error) {
    console.error('Error al regenerar QR desde administración:', error);
    res.status(500).json({ error: 'No se pudo regenerar el código QR.' });
  }
});

// 6. Actualizar perfil existente
// 🔒 PROTEGIDO: Requiere token JWT válido
app.put('/api/profiles/:id', verifyToken, limitProfileFieldSizes, async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {}; // Express 5: undefined si la petición no trae cuerpo
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'El cuerpo debe ser un objeto JSON.' });
    }

    const existing = await db.getProfileByIdOrToken(id, req.user.userId);
    if (!existing) {
      return res.status(404).json({ error: 'Perfil de emergencia no encontrado para actualizar.' });
    }

    // photoUrl no es editable: la foto solo cambia subiendo una imagen. Así nadie
    // puede apuntar la ficha pública a una URL externa (rastrear a quien escanea)
    // ni guardar por error una URL firmada que vence.
    const editableFields = [
      'fullName', 'birthDate', 'age', 'nationalId', 'bloodType', 'organDonor',
      'primaryContact', 'secondaryContact', 'allergies', 'conditions',
      'medications', 'insurance', 'preferredHospital', 'medicalNotes',
    ];
    const updates = Object.fromEntries(
      editableFields.filter(field => Object.hasOwn(body, field)).map(field => [field, body[field]])
    );
    const aliases = {
      profile_name: 'fullName',
      birth_date: 'birthDate',
      national_id: 'nationalId',
      blood_type: 'bloodType',
      organ_donor: 'organDonor',
      critical_conditions: 'conditions',
      preferred_hospital: 'preferredHospital',
      medical_notes: 'medicalNotes',
    };
    for (const [alias, field] of Object.entries(aliases)) {
      if (!Object.hasOwn(updates, field) && Object.hasOwn(body, alias)) updates[field] = body[alias];
    }
    const fullName = updates.fullName ?? existing.fullName;
    const bloodType = updates.bloodType ?? existing.bloodType;

    if (typeof fullName !== 'string' || !fullName.trim() || typeof bloodType !== 'string' || !bloodType.trim()) {
      return res.status(400).json({ error: 'El nombre completo y el grupo sanguíneo son obligatorios.' });
    }

    if (Object.hasOwn(updates, 'birthDate')) {
      if (typeof updates.birthDate !== 'string') {
        return res.status(400).json({ error: 'La fecha de nacimiento debe ser texto con formato AAAA-MM-DD.' });
      }
      if (updates.birthDate) {
        const calculatedAge = calculateAge(updates.birthDate);
        if (calculatedAge === null) {
          return res.status(400).json({ error: 'La fecha de nacimiento debe ser válida y no futura.' });
        }
        updates.age = calculatedAge;
      } else {
        updates.age = null;
      }
    }

    if (Object.hasOwn(updates, 'age') && updates.age !== null) {
      const age = Number(updates.age);
      if (!Number.isInteger(age) || age < 0 || age > 130) {
        return res.status(400).json({ error: 'La edad debe ser un número entero entre 0 y 130.' });
      }
      updates.age = age;
    }

    for (const field of ['primaryContact', 'secondaryContact', 'insurance']) {
      if (Object.hasOwn(updates, field) &&
          (!updates[field] || typeof updates[field] !== 'object' || Array.isArray(updates[field]))) {
        return res.status(400).json({ error: `El campo ${field} debe ser un objeto JSON.` });
      }
    }
    for (const field of ['primaryContact', 'secondaryContact']) {
      if (Object.hasOwn(updates, field) && typeof updates[field].phone === 'string') {
        updates[field] = {
          ...updates[field],
          whatsapp: updates[field].phone.replace(/[^0-9]/g, ''),
        };
      }
    }

    for (const field of ['allergies', 'conditions', 'critical_conditions', 'medications']) {
      if (!Object.hasOwn(updates, field)) continue;
      if (typeof updates[field] === 'string') {
        updates[field] = updates[field].split('\n').map(item => item.trim()).filter(Boolean);
      } else if (Array.isArray(updates[field]) && updates[field].every(item => typeof item === 'string')) {
        updates[field] = updates[field].map(item => item.trim()).filter(Boolean);
      } else {
        return res.status(400).json({ error: `El campo ${field} debe ser una lista de textos.` });
      }
    }

    const updated = await db.updateProfile(id, {
      ...updates,
      fullName: fullName.trim(),
      bloodType: bloodType.trim(),
    }, req.user.userId);

    if (!updated) {
      return res.status(404).json({ error: 'Perfil de emergencia no encontrado para actualizar.' });
    }

    res.json(await db.withPhotoUrl(updated));
  } catch (error) {
    console.error('Error al actualizar perfil:', error);
    res.status(500).json({ error: 'No se pudo guardar la ficha médica. Inténtalo nuevamente.' });
  }
});

const parseProfilePhoto = express.raw({
  type: ['image/jpeg', 'image/png', 'image/webp'],
  limit: '5mb',
});

function isSupportedImage(file, contentType) {
  if (contentType === 'image/jpeg') {
    return file.length >= 3 && file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff;
  }
  if (contentType === 'image/png') {
    return file.length >= 8 && file.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (contentType === 'image/webp') {
    return file.length >= 12 &&
      file.toString('ascii', 0, 4) === 'RIFF' &&
      file.toString('ascii', 8, 12) === 'WEBP';
  }
  return false;
}

app.post('/api/profiles/:id/photo', verifyToken, (req, res, next) => {
  parseProfilePhoto(req, res, error => {
    if (!error) return next();
    if (error.type === 'entity.too.large') {
      return res.status(413).json({ error: 'La foto no puede superar 5 MB.' });
    }
    return res.status(400).json({ error: 'No se pudo procesar la imagen.' });
  });
}, async (req, res) => {
  try {
    const contentType = req.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!Buffer.isBuffer(req.body) || !isSupportedImage(req.body, contentType)) {
      return res.status(415).json({ error: 'Usa una imagen JPG, PNG o WebP válida.' });
    }

    const updated = await db.saveProfilePhoto(req.params.id, req.user.userId, req.body, contentType);
    if (!updated) {
      return res.status(404).json({ error: 'Perfil médico no encontrado para esta cuenta.' });
    }
    res.json(await db.withPhotoUrl(updated));
  } catch (error) {
    console.error('Error al guardar foto del perfil:', error);
    res.status(500).json({ error: 'No se pudo guardar la foto del perfil. Inténtalo nuevamente.' });
  }
});

// 7. Eliminar perfil
// 🔒 PROTEGIDO: Requiere token JWT válido
app.delete('/api/profiles/:id', verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    const ok = await db.deleteProfile(id, req.user.userId);

    if (!ok) {
      return res.status(404).json({ error: 'Perfil no encontrado.' });
    }

    res.json({ message: 'Perfil eliminado correctamente', id });
  } catch (error) {
    console.error('Error al eliminar perfil:', error);
    res.status(500).json({ error: 'No se pudo eliminar la ficha médica. Inténtalo nuevamente.' });
  }
});

// 8. Generador de Código QR para el Perfil
// 🔒 PROTEGIDO: Requiere token JWT válido
app.get('/api/profiles/:id/qr', verifyToken, async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Solo un administrador puede consultar o generar códigos QR.' });
  }
  try {
    const { id } = req.params;
    const profile = await db.getProfileByIdOrToken(id, req.user.userId);
    if (!profile) return res.status(404).json({ error: 'Perfil no encontrado para generar código QR' });
    logProfileAction(req, 'admin_view_qr', profile);
    await sendProfileQr(req, res, profile, id);
  } catch (error) {
    console.error('Error al generar código QR:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Error generando código QR' });
  }
});

async function sendProfileQr(req, res, profile, profileId) {
  const host = req.get('host');
  const baseUrl = process.env.BASE_URL || `${req.protocol}://${host}`;
  const token = profile.public_token || profile.id;
  const targetUrl = `${baseUrl}/emergency.html?token=${encodeURIComponent(token)}`;
  const format = req.query.format || 'dataurl';

  if (format === 'png') {
    res.setHeader('Content-Type', 'image/png');
    return QRCode.toFileStream(res, targetUrl, {
      errorCorrectionLevel: 'H',
      margin: 2,
      width: 380,
      color: { dark: '#1e293b', light: '#ffffff' },
    });
  }

  const qrDataUrl = await QRCode.toDataURL(targetUrl, {
    errorCorrectionLevel: 'H',
    margin: 2,
    width: 380,
    color: { dark: '#111827', light: '#ffffff' },
  });
  res.json({ profileId, fullName: profile.fullName, targetUrl, qrDataUrl });
}

app.get('/api/admin/profiles/:id/qr', verifyToken, requireAdmin, async (req, res) => {
  try {
    const profile = await db.getProfileByIdOrToken(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Ficha no encontrada para generar código QR.' });
    logProfileAction(req, 'admin_view_qr', profile);
    await sendProfileQr(req, res, profile, req.params.id);
  } catch (error) {
    console.error('Error al generar QR de administración:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Error generando código QR.' });
  }
});

// 9. Registro de accesos
// Titular: escaneos y regeneraciones de QR de una ficha propia (sin huella de IP ni actor).
app.get('/api/profiles/:id/access-logs', verifyToken, async (req, res) => {
  try {
    const profile = await db.getProfileByIdOrToken(req.params.id, req.user.userId);
    if (!profile) return res.status(404).json({ error: 'Perfil no encontrado.' });
    const entries = await listAccessLogs({
      profileId: profile.id,
      events: OWNER_VISIBLE_EVENTS,
      limit: req.query.limit,
    });
    res.json(entries.map(({ createdAt, event, outcome }) => ({ createdAt, event, outcome })));
  } catch (error) {
    console.error('Error al consultar el registro de accesos:', error);
    res.status(500).json({ error: 'No se pudo cargar el registro de accesos.' });
  }
});

// Admin: registro completo, opcionalmente de una ficha o de las fichas de una cuenta.
app.get('/api/admin/access-logs', verifyToken, requireAdmin, async (req, res) => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const { profileId, ownerId } = req.query;
  if ((profileId && !uuid.test(profileId)) || (ownerId && !uuid.test(ownerId))) {
    return res.status(400).json({ error: 'Filtro no válido.' });
  }
  try {
    res.json(await listAccessLogs({ profileId, profileOwnerId: ownerId, limit: req.query.limit ?? 200 }));
  } catch (error) {
    console.error('Error al consultar el registro de accesos (admin):', error);
    res.status(500).json({ error: 'No se pudo cargar el registro de accesos.' });
  }
});

// Ruta amigable para acceso directo a ficha por QR: /emergency/:token
app.get('/emergency/:token', (req, res) => {
  const { token } = req.params;
  res.redirect(`/emergency.html?token=${encodeURIComponent(token)}`);
});

// Redirección por defecto: al acceder a la raíz, ir a login (el dashboard requiere JWT)
app.get('/', (req, res) => {
  res.redirect('/login.html');
});

// Manejador 404 para rutas no encontradas
app.use((req, res) => {
  res.status(404).json({ error: 'Ruta no encontrada' });
});

// Manejador global de errores
app.use((err, req, res, next) => {
  console.error('Error interno del servidor:', err);
  res.status(500).json({ error: 'Ocurrió un error interno en el servidor.' });
});

module.exports = app;
