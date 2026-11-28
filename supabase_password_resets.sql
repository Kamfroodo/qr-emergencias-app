-- =========================================================================
-- Restablecer contraseña con enlace del administrador — QR Emergencias
--
-- Aplicar UNA vez en Supabase (SQL Editor) ANTES de desplegar la versión que
-- incluye este archivo. Es idempotente: se puede ejecutar de nuevo sin daño.
--
-- IMPORTANTE: la app lee users.password_changed_at al validar CADA sesión.
-- Si se despliega el código sin aplicar este script, nadie podrá iniciar sesión.
--
-- Cambios:
--   1. users.password_changed_at: cuándo cambió la contraseña por última vez.
--      Las sesiones emitidas antes de ese momento dejan de valer.
--   2. password_resets: enlaces de un solo uso (solo el hash SHA-256 del token),
--      vencen en 24 h; generar uno nuevo anula los pendientes de esa cuenta.
--   3. admin_create_password_reset / complete_password_reset: operaciones
--      atómicas, solo ejecutables por el backend (service_role).
--   4. access_logs admite el evento 'admin_password_reset_link'.
--
-- Debe coincidir con createPasswordReset / completePasswordReset en auth.js.
-- =========================================================================

BEGIN;

-- 1. Fecha del último cambio de contraseña.
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

-- 2. Enlaces de restablecimiento.
CREATE TABLE IF NOT EXISTS public.password_resets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    CONSTRAINT password_resets_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS idx_password_resets_user_pending
    ON public.password_resets (user_id)
    WHERE used_at IS NULL AND revoked_at IS NULL;

ALTER TABLE public.password_resets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.password_resets FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.password_resets TO service_role;

-- 3a. Crear un enlace (anula los pendientes de la misma cuenta).
CREATE OR REPLACE FUNCTION public.admin_create_password_reset(
    target_user_id UUID,
    target_token_hash TEXT,
    target_created_by UUID,
    target_expires_at TIMESTAMPTZ
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    reset_id UUID;
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF target_user_id IS NULL
       OR target_token_hash !~ '^[0-9a-f]{64}$'
       OR target_expires_at <= NOW()
       OR target_expires_at > NOW() + INTERVAL '24 hours 1 minute' THEN
        RAISE EXCEPTION 'invalid password reset' USING ERRCODE = '22023';
    END IF;

    PERFORM 1 FROM public.users WHERE id = target_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'account not found' USING ERRCODE = 'P0002';
    END IF;

    UPDATE public.password_resets
    SET revoked_at = NOW()
    WHERE user_id = target_user_id AND used_at IS NULL AND revoked_at IS NULL;

    INSERT INTO public.password_resets (user_id, token_hash, created_by, expires_at)
    VALUES (target_user_id, target_token_hash, target_created_by, target_expires_at)
    RETURNING id INTO reset_id;

    RETURN reset_id;
END;
$$;

-- 3b. Usar un enlace: cambia la contraseña, lo marca usado y cierra sesiones.
CREATE OR REPLACE FUNCTION public.complete_password_reset(
    target_token_hash TEXT,
    target_password_hash TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    reset public.password_resets%ROWTYPE;
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF target_token_hash !~ '^[0-9a-f]{64}$'
       OR target_password_hash IS NULL
       OR target_password_hash !~ '^\$2[aby]\$12\$' THEN
        RAISE EXCEPTION 'invalid password reset' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO reset
    FROM public.password_resets
    WHERE token_hash = target_token_hash
    FOR UPDATE;

    IF NOT FOUND
       OR reset.used_at IS NOT NULL
       OR reset.revoked_at IS NOT NULL
       OR reset.expires_at <= NOW() THEN
        RAISE EXCEPTION 'reset link is invalid' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.users
    SET password_hash = target_password_hash,
        password_changed_at = NOW()
    WHERE id = reset.user_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'reset link is invalid' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.password_resets SET used_at = NOW() WHERE id = reset.id;
    UPDATE public.password_resets
    SET revoked_at = NOW()
    WHERE user_id = reset.user_id AND used_at IS NULL AND revoked_at IS NULL;

    RETURN reset.user_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_create_password_reset(UUID, TEXT, UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.complete_password_reset(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_create_password_reset(UUID, TEXT, UUID, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_password_reset(TEXT, TEXT) TO service_role;

-- 4. Nuevo evento en el registro de accesos.
ALTER TABLE public.access_logs DROP CONSTRAINT IF EXISTS access_logs_event_valid;
ALTER TABLE public.access_logs ADD CONSTRAINT access_logs_event_valid CHECK (event IN (
    'public_scan', 'owner_rotate_qr', 'admin_view_profile', 'admin_view_qr',
    'admin_rotate_qr', 'admin_delete_profile', 'admin_delete_user',
    'admin_password_reset_link'
));

COMMIT;

-- Verificación (debe devolver 1 fila con password_changed_at y 2 funciones):
-- SELECT column_name FROM information_schema.columns
--   WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'password_changed_at';
-- SELECT proname FROM pg_proc
--   WHERE proname IN ('admin_create_password_reset', 'complete_password_reset');
