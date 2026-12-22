-- ============================================================================
--  INGRESO CON HUELLA (llaves de acceso / passkeys, estándar WebAuthn)
--  Cada fila es un teléfono o computador donde un usuario activó la huella
--  (o Face ID, Windows Hello, PIN del equipo). Se guarda solo la llave PÚBLICA:
--  la huella nunca sale del dispositivo y esta llave no sirve para entrar.
--
--  Solo la usa el login (conexión del dueño de las tablas). El rol pos_app de
--  los restaurantes no tiene acceso.
--  Idempotente: se puede ejecutar varias veces (Supabase SQL Editor).
-- ============================================================================

SET search_path TO pos, public;

CREATE TABLE IF NOT EXISTS llave_acceso (
  id            text PRIMARY KEY,                 -- id de la credencial (base64url)
  usuario_id    int NOT NULL REFERENCES usuario ON DELETE CASCADE,
  llave_publica bytea NOT NULL,
  contador      bigint NOT NULL DEFAULT 0,        -- protege contra llaves clonadas
  transportes   text[],
  dispositivo   text,                             -- ej. "Android · Chrome"
  creado_en     timestamptz NOT NULL DEFAULT now(),
  usado_en      timestamptz
);
CREATE INDEX IF NOT EXISTS llave_acceso_usuario ON llave_acceso (usuario_id);

-- Cerrada para los restaurantes: RLS sin políticas y sin permisos para pos_app
ALTER TABLE llave_acceso ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON llave_acceso FROM pos_app;

-- Verificación
SELECT to_regclass('pos.llave_acceso') IS NOT NULL AS llave_acceso_ok;
