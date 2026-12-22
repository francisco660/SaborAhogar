// npm run respaldo            → respalda la base de RESPALDO_DATABASE_URL (o DATABASE_URL)
// npm run respaldo -- "postgres://..."   → respalda esa base
//
// Guarda una copia completa del esquema `pos` (todos los restaurantes) en
// /respaldos/respaldo_AAAA-MM-DD_HHMM.dump. Necesita pg_dump (viene con PostgreSQL).
//
// Restaurar (¡reemplaza los datos actuales de esa base!):
//   pg_restore --clean --if-exists --no-owner -d "postgres://..." respaldos/respaldo_....dump
import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const url = process.argv[2] || process.env.RESPALDO_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error('Falta la conexión: ponga RESPALDO_DATABASE_URL en server/.env o pásela como argumento.');
  process.exit(1);
}

// pg_dump: el del PATH, el de PG_DUMP o el de una instalación normal de PostgreSQL en Windows
function buscarPgDump() {
  if (process.env.PG_DUMP) return process.env.PG_DUMP;
  if (spawnSync('pg_dump', ['--version']).status === 0) return 'pg_dump';
  for (const v of [18, 17, 16, 15]) {
    const p = `C:\\Program Files\\PostgreSQL\\${v}\\bin\\pg_dump.exe`;
    if (fs.existsSync(p)) return p;
  }
  return null;
}
const pgDump = buscarPgDump();
if (!pgDump) {
  console.error('No se encontró pg_dump. Instale PostgreSQL o indique la ruta en PG_DUMP (server/.env).');
  process.exit(1);
}

const carpeta = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../respaldos');
fs.mkdirSync(carpeta, { recursive: true });
const ahora = new Date().toLocaleString('sv-SE', { timeZone: 'America/Bogota' }).slice(0, 16).replace(' ', '_').replace(':', '');
const archivo = path.join(carpeta, `respaldo_${ahora}.dump`);

// Solo el host para el mensaje: la URL lleva la clave
const host = (() => { try { return new URL(url).host; } catch { return '(URL)'; } })();
console.log(`Respaldando ${host} ...`);

const r = spawnSync(pgDump, ['--dbname', url, '--schema', 'pos', '--format', 'custom', '--file', archivo], { stdio: ['ignore', 'inherit', 'inherit'] });
if (r.status !== 0) {
  fs.rmSync(archivo, { force: true });
  console.error('\n✗ El respaldo falló (vea el mensaje de arriba).');
  console.error('  Si es Supabase, use la conexión "Session pooler" (botón Connect del proyecto).');
  console.error('  Si dice "server version mismatch", actualice PostgreSQL de su computador.');
  process.exit(1);
}
const mb = (fs.statSync(archivo).size / 1024 / 1024).toFixed(2);
console.log(`✓ Respaldo listo: ${archivo} (${mb} MB)`);
console.log('  Guarde una copia fuera del computador (Google Drive, USB…).');
