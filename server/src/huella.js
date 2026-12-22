// Ingreso con huella (llaves de acceso / passkeys, estándar WebAuthn).
//
// 1. Con la sesión abierta, el usuario "activa la huella" en su teléfono: el
//    teléfono crea un par de llaves, guarda la privada protegida por la huella
//    y nos entrega la pública (tabla llave_acceso).
// 2. En el login, el teléfono firma un reto con la llave privada (pide la huella)
//    y aquí se verifica la firma con la llave pública. La huella nunca sale del
//    teléfono y las llaves solo sirven en este dominio (no caen en páginas falsas).
//
// Todo corre con la conexión del dueño de las tablas (como el login normal).
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse
} from '@simplewebauthn/server';
import { pool } from './db.js';
import { requiereAuth, sesion } from './auth.js';
import { ah, ErrorApp } from './util.js';

const r = Router();

// Dirección de la app. Las llaves quedan ligadas a este dominio: si algún día
// cambia (dominio propio), cada usuario debe activar la huella de nuevo.
// ORIGEN_APP (opcional, ej. https://ventix.co) fija el dominio a mano.
const origen = (req) => (process.env.ORIGEN_APP || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
const dominio = (req) => new URL(origen(req)).hostname;

// Retos de un solo uso, válidos 5 minutos (en memoria)
const RETO_MS = 5 * 60 * 1000;
const retos = new Map(); // id → { reto, hasta }
function guardarReto(id, reto) {
  if (retos.size > 5000) for (const [k, v] of retos) if (v.hasta < Date.now()) retos.delete(k);
  if (retos.size > 5000) retos.clear();
  retos.set(id, { reto, hasta: Date.now() + RETO_MS });
}
function tomarReto(id) {
  const v = retos.get(id);
  retos.delete(id);
  if (!v || v.hasta < Date.now()) throw new ErrorApp('La solicitud venció. Intente de nuevo.', 400);
  return v.reto;
}

// "Android · Chrome", "iPhone · Safari"... para reconocer cada equipo en la lista
function nombreEquipo(ua = '') {
  const so = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Equipo';
  const nav = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /OPR\//.test(ua) ? 'Opera'
    : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
  return nav ? `${so} · ${nav}` : so;
}

// ─── Activar la huella en este equipo (con sesión abierta) ──────────────────
r.post('/huella/opciones-registro', requiereAuth, ah(async (req, res) => {
  const { rows: [u] } = await pool.query(`SELECT id, email, nombre FROM usuario WHERE id = $1`, [req.usuario.id]);
  if (!u) throw new ErrorApp('Usuario no encontrado', 404);
  const { rows: ya } = await pool.query(`SELECT id, transportes FROM llave_acceso WHERE usuario_id = $1`, [u.id]);
  const opciones = await generateRegistrationOptions({
    rpName: 'Ventix',
    rpID: dominio(req),
    userID: new TextEncoder().encode(String(u.id)),
    userName: u.email,
    userDisplayName: u.nombre,
    attestationType: 'none',
    // Un equipo que ya tiene la huella activada no se registra dos veces
    excludeCredentials: ya.map((c) => ({ id: c.id, transports: c.transportes || undefined })),
    authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' }
  });
  guardarReto(`registro:${u.id}`, opciones.challenge);
  res.json(opciones);
}));

r.post('/huella/registrar', requiereAuth, ah(async (req, res) => {
  let v;
  try {
    v = await verifyRegistrationResponse({
      response: req.body?.credencial,
      expectedChallenge: tomarReto(`registro:${req.usuario.id}`),
      expectedOrigin: origen(req),
      expectedRPID: dominio(req),
      requireUserVerification: true
    });
  } catch (e) {
    if (e instanceof ErrorApp) throw e;
    throw new ErrorApp('No se pudo verificar la huella: ' + e.message, 400);
  }
  if (!v.verified) throw new ErrorApp('No se pudo verificar la huella', 400);
  const { credential } = v.registrationInfo;
  await pool.query(
    `INSERT INTO llave_acceso (id, usuario_id, llave_publica, contador, transportes, dispositivo)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
    [credential.id, req.usuario.id, Buffer.from(credential.publicKey), credential.counter,
     credential.transports || null, nombreEquipo(req.get('user-agent'))]);
  res.json({ ok: true });
}));

// Equipos con huella del usuario que tiene la sesión
r.get('/huella', requiereAuth, ah(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, dispositivo, creado_en, usado_en FROM llave_acceso WHERE usuario_id = $1 ORDER BY creado_en DESC`,
    [req.usuario.id]);
  res.json(rows);
}));

r.delete('/huella/:id', requiereAuth, ah(async (req, res) => {
  const { rowCount } = await pool.query(
    `DELETE FROM llave_acceso WHERE id = $1 AND usuario_id = $2`, [req.params.id, req.usuario.id]);
  if (!rowCount) throw new ErrorApp('Ese equipo ya no estaba registrado', 404);
  res.json({ ok: true });
}));

// ─── Entrar con huella (sin sesión) ─────────────────────────────────────────
r.post('/huella/opciones-ingreso', ah(async (req, res) => {
  // Sin lista de llaves: el teléfono ofrece las que tenga guardadas para este dominio
  const opciones = await generateAuthenticationOptions({ rpID: dominio(req), userVerification: 'required' });
  const id = randomUUID();
  guardarReto(`ingreso:${id}`, opciones.challenge);
  res.json({ id, opciones });
}));

r.post('/huella/ingresar', ah(async (req, res) => {
  const { id, credencial } = req.body || {};
  const reto = tomarReto(`ingreso:${id}`);
  const { rows: [f] } = await pool.query(
    `SELECT l.id AS llave_id, l.llave_publica, l.contador, l.transportes,
            u.id, u.email, u.nombre, u.rol, u.superadmin, u.activo,
            u.restaurante_id, r.nombre AS restaurante, r.activo AS restaurante_activo
       FROM llave_acceso l JOIN usuario u ON u.id = l.usuario_id JOIN restaurante r ON r.id = u.restaurante_id
      WHERE l.id = $1`, [String(credencial?.id || '')]);
  if (!f) {
    return res.status(401).json({ error: 'Esta huella no está registrada en Ventix. Entre con su clave y actívela de nuevo.', huellaDesconocida: true });
  }
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response: credencial,
      expectedChallenge: reto,
      expectedOrigin: origen(req),
      expectedRPID: dominio(req),
      credential: { id: f.llave_id, publicKey: new Uint8Array(f.llave_publica), counter: Number(f.contador), transports: f.transportes || undefined },
      requireUserVerification: true
    });
  } catch {
    v = { verified: false };
  }
  if (!v.verified) return res.status(401).json({ error: 'No se pudo verificar la huella. Intente de nuevo o entre con su clave.' });
  if (!f.activo) return res.status(401).json({ error: 'Su usuario fue desactivado. Comuníquese con el administrador.' });
  if (!f.restaurante_activo && !f.superadmin) {
    return res.status(403).json({ error: 'Este restaurante está desactivado. Comuníquese con el administrador del sistema.' });
  }
  await pool.query(`UPDATE llave_acceso SET contador = $2, usado_en = now() WHERE id = $1`,
    [f.llave_id, v.authenticationInfo.newCounter]);
  res.json(sesion(f, { id: f.restaurante_id, nombre: f.restaurante }));
}));

export default r;
