-- =========================================================================
-- Endurecimiento RLS — QR Emergencias
--
-- Aplicar en Supabase (SQL Editor). Es idempotente: se puede ejecutar varias
-- veces sin efectos secundarios.
--
-- El backend usa la clave secreta (service_role), que ignora RLS, así que
-- nada de esto afecta a la app. Lo que hace es cerrar el acceso directo a la
-- base desde la API pública (roles anon/authenticated):
--   1. Activa RLS en TODAS las tablas del esquema public (las actuales y
--      cualquiera creada a mano fuera de los scripts del proyecto).
--   2. Quita los permisos de anon/authenticated sobre tablas, secuencias y
--      funciones de public, también para objetos que se creen en el futuro.
--   3. Hace privado el bucket de fotos (la app solo usa URLs firmadas).
-- Al final hay consultas de verificación.
-- =========================================================================

BEGIN;

-- 1 y 2. RLS + revocar permisos en cada tabla de public.
DO $$
DECLARE
    t RECORD;
BEGIN
    FOR t IN
        SELECT c.relname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p')   -- tablas normales y particionadas
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t.relname);
    END LOOP;
END;
$$;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- El backend (service_role) conserva su acceso. Las tablas no se tocan: cada
-- script ya da a service_role solo lo necesario (access_logs sin UPDATE).
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

-- Supabase concede por defecto permisos a anon/authenticated sobre lo que se
-- cree en public. Se retiran para que una tabla nueva no nazca expuesta.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;

-- 3. Bucket de fotos privado. Si usas otro nombre (SUPABASE_PHOTO_BUCKET),
--    cámbialo aquí.
UPDATE storage.buckets SET public = FALSE WHERE id = 'medical-photos';

COMMIT;

-- =========================================================================
-- Verificación (debe mostrar rls_activo = true en todas las filas)
-- =========================================================================
SELECT c.relname AS tabla,
       c.relrowsecurity AS rls_activo,
       has_table_privilege('anon', c.oid, 'SELECT') AS anon_puede_leer,
       has_table_privilege('authenticated', c.oid, 'SELECT') AS authenticated_puede_leer
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
ORDER BY 1;

-- Debe mostrar public = false.
SELECT id, public FROM storage.buckets WHERE id = 'medical-photos';
