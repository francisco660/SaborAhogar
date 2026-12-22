// Login con JWT. El token lleva { id, rol, nombre, restaurante_id, superadmin }.
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { pool } from './db.js';
import { ah } from './util.js';

const router = Router();

// ─── Límite de intentos de login ────────────────────────────────────────────
// 5 claves fallidas seguidas para un correo bloquean ese correo 15 minutos.
// Por IP el límite es mayor (30), porque todo un negocio sale con la misma IP.
// Vive en memoria: se reinicia si el servidor se reinicia, y basta para frenar
// a quien prueba claves una tras otra.
const MAX_FALLOS = { email: 5, ip: 30 };
const BLOQUEO_MS = 15 * 60 * 1000;
const fallos = new Map(); // clave → { n, hasta }

const bloqueado = (k) => {
  const f = fallos.get(k);
  if (!f) return 0;
  if (f.hasta && f.hasta > Date.now()) return f.hasta - Date.now();
  if (f.hasta) fallos.delete(k); // ya pasó el bloqueo
  return 0;
};
const anotarFallo = (k) => {
  const f = fallos.get(k) || { n: 0, hasta: 0 };
  f.n += 1;
  if (f.n >= MAX_FALLOS[k.split(':')[0]]) f.hasta = Date.now() + BLOQUEO_MS;
  fallos.set(k, f);
};
// Limpieza para que el mapa no crezca sin fin
setInterval(() => {
  const ahora = Date.now();
  for (const [k, f] of fallos) if (!f.hasta || f.hasta < ahora) fallos.delete(k);
}, 60 * 60 * 1000).unref();

router.post('/login', ah(async (req, res) => {
  const { email, clave } = req.body ?? {};
  if (!email || !clave) return res.status(400).json({ error: 'Escriba el correo y la clave' });

  const llaves = [`email:${String(email).toLowerCase().trim()}`, `ip:${req.ip}`];
  const espera = Math.max(...llaves.map(bloqueado));
  if (espera) {
    return res.status(429).json({ error: `Demasiados intentos fallidos. Intente de nuevo en ${Math.ceil(espera / 60000)} minuto(s).` });
  }

  // El correo es único en todo el sistema e indica a qué restaurante entra
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.nombre, u.password_hash, u.rol, u.superadmin,
            u.restaurante_id, r.nombre AS restaurante, r.activo AS restaurante_activo
       FROM usuario u JOIN restaurante r ON r.id = u.restaurante_id
      WHERE u.email = $1 AND u.activo`,
    [String(email).toLowerCase().trim()]
  );
  const u = rows[0];
  if (!u || !(await bcrypt.compare(String(clave), u.password_hash))) {
    llaves.forEach(anotarFallo);
    return res.status(401).json({ error: 'Correo o clave incorrectos' });
  }
  llaves.forEach((k) => fallos.delete(k));
  if (!u.restaurante_activo && !u.superadmin) {
    return res.status(403).json({ error: 'Este restaurante está desactivado. Comuníquese con el administrador del sistema.' });
  }
  res.json(sesion(u, { id: u.restaurante_id, nombre: u.restaurante }));
}));

// Datos de sesión y token de un usuario dentro de un restaurante
export function sesion(u, restaurante) {
  const datos = { id: u.id, rol: u.rol, nombre: u.nombre, superadmin: !!u.superadmin, restaurante_id: restaurante.id };
  const token = jwt.sign(datos, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRA || '12h' });
  return { token, ...datos, restaurante: restaurante.nombre };
}

// ¿Sigue activo el usuario (y su restaurante)? Se consulta en cada petición para
// que desactivar a alguien lo saque de inmediato y no cuando venza su sesión.
// Se recuerda 30 s para no ir a la base en cada clic.
const ACTIVO_MS = 30 * 1000;
const activos = new Map(); // `${usuario}:${restaurante}` → { ok, hasta }

async function sigueActivo(u) {
  const k = `${u.id}:${u.restaurante_id}`;
  const c = activos.get(k);
  if (c && c.hasta > Date.now()) return c.ok;
  const { rows: [f] } = await pool.query(
    `SELECT u.activo AS usuario, r.activo AS restaurante
       FROM usuario u, restaurante r WHERE u.id = $1 AND r.id = $2`,
    [u.id, u.restaurante_id]);
  // El superadministrador puede entrar a un restaurante desactivado (para soporte)
  const ok = !!f && f.usuario && (f.restaurante || !!u.superadmin);
  if (activos.size > 5000) activos.clear();
  activos.set(k, { ok, hasta: Date.now() + ACTIVO_MS });
  return ok;
}

// Acepta el token en Authorization o en ?token= (necesario para EventSource)
export async function requiereAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : (req.query.token || '');
  try {
    req.usuario = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ error: 'Sesión inválida o expirada. Inicie sesión de nuevo.' });
  }
  try {
    if (!(await sigueActivo(req.usuario))) {
      return res.status(401).json({ error: 'Su usuario o su negocio fue desactivado. Comuníquese con el administrador.' });
    }
  } catch (e) {
    return next(e);
  }
  next();
}

// Solo el superadministrador (administra restaurantes)
export const soloSuperadmin = (req, res, next) =>
  req.usuario.superadmin ? next() : res.status(403).json({ error: 'Solo el superadministrador puede hacer esto' });

// El admin siempre pasa
export const permite = (...roles) => (req, res, next) =>
  req.usuario.rol === 'admin' || roles.includes(req.usuario.rol)
    ? next()
    : res.status(403).json({ error: 'Su rol no tiene permiso para esta acción' });

export default router;
