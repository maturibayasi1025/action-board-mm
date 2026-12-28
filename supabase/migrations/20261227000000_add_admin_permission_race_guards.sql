-- 管理者権限の取り消し・再付与と、アカウントの削除を排他にする。
-- どれも auth.users の同じ行を先にロックする。再付与と、履歴がある人の削除は関数で行い、
-- 関数を通さない削除と、いない人の取り消しの追加はトリガーで拒否する。
-- このファイルは全体を 1 つのトランザクションで流す（1 文ずつ流さない）。

-- 0. 事前検査。満たさなければ何も作らずに止める。
DO $$
DECLARE
  v_role NAME;
  v_bypass BOOLEAN;
  v_table TEXT;
  v_privileges TEXT[];
  v_privilege TEXT;
  v_passes_rls BOOLEAN;
  v_column TEXT;
  v_existing TEXT;
BEGIN
  IF pg_catalog.to_regclass('public.admin_permission_revocations') IS NULL THEN
    RAISE EXCEPTION 'admin_permission_race_guards: public.admin_permission_revocations does not exist';
  END IF;
  IF pg_catalog.to_regclass('auth.users') IS NULL THEN
    RAISE EXCEPTION 'admin_permission_race_guards: auth.users does not exist';
  END IF;

  FOR v_table, v_column IN
    VALUES
      ('public.user_missions', 'approved_by'),
      ('public.external_user_pending_xp', 'claimed_by_user_id'),
      ('public.enps_late_submission_grants', 'created_by_user_id'),
      ('public.award_late_submission_grants', 'created_by_user_id'),
      ('public.public_user_profiles', 'id'),
      ('public.private_users', 'id'),
      ('public.admin_permission_revocations', 'user_id')
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = pg_catalog.to_regclass(v_table)
        AND a.attname = v_column AND a.attnum > 0 AND NOT a.attisdropped
    ) THEN
      RAISE EXCEPTION 'admin_permission_race_guards: %.% does not exist', v_table, v_column;
    END IF;
  END LOOP;

  -- このロールが関数の所有者になる
  v_role := current_user;
  SELECT r.rolsuper OR r.rolbypassrls INTO STRICT v_bypass FROM pg_catalog.pg_roles r WHERE r.rolname = v_role;
  FOR v_table, v_privileges IN
    VALUES
      ('auth.users', ARRAY['SELECT', 'UPDATE', 'DELETE', 'TRIGGER']),
      ('public.admin_permission_revocations', ARRAY['SELECT', 'UPDATE', 'TRIGGER']),
      ('public.user_missions', ARRAY['SELECT', 'UPDATE']),
      ('public.external_user_pending_xp', ARRAY['SELECT', 'UPDATE']),
      ('public.enps_late_submission_grants', ARRAY['SELECT', 'UPDATE']),
      ('public.award_late_submission_grants', ARRAY['SELECT', 'UPDATE']),
      ('public.public_user_profiles', ARRAY['SELECT', 'DELETE']),
      ('public.private_users', ARRAY['SELECT', 'DELETE'])
  LOOP
    FOREACH v_privilege IN ARRAY v_privileges LOOP
      IF NOT pg_catalog.has_table_privilege(v_role, v_table, v_privilege) THEN
        RAISE EXCEPTION 'admin_permission_race_guards: role % lacks % on %', v_role, v_privilege, v_table;
      END IF;
    END LOOP;
    -- RLS を越えられないと、更新や削除がエラーにならず 0 行になる
    SELECT NOT (c.relrowsecurity OR v_table = 'public.admin_permission_revocations')
        OR v_bypass
        OR (pg_catalog.pg_has_role(v_role, c.relowner, 'USAGE') AND NOT c.relforcerowsecurity)
      INTO STRICT v_passes_rls
      FROM pg_catalog.pg_class c
      WHERE c.oid = pg_catalog.to_regclass(v_table);
    IF NOT v_passes_rls THEN
      RAISE EXCEPTION 'admin_permission_race_guards: role % cannot bypass row level security on %', v_role, v_table;
    END IF;
  END LOOP;

  -- 途中まで適用された状態や、別の手で作られた関数の実行権限を引き継がない
  SELECT pg_catalog.string_agg(p.oid::regprocedure::text, ', ') INTO v_existing
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN (
        'restore_admin_permission',
        'delete_revoked_admin_user',
        'guard_revoked_user_deletion',
        'guard_admin_permission_revocation'
      );
  IF v_existing IS NOT NULL THEN
    RAISE EXCEPTION 'admin_permission_race_guards: function already exists: %', v_existing;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'auth.users'::regclass AND t.tgname = 'guard_revoked_user_deletion_before_delete'
  ) THEN
    RAISE EXCEPTION 'admin_permission_race_guards: trigger already exists on auth.users';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.admin_permission_revocations'::regclass
      AND t.tgname = 'guard_admin_permission_revocation_before_insert'
  ) THEN
    RAISE EXCEPTION 'admin_permission_race_guards: trigger already exists on public.admin_permission_revocations';
  END IF;
END;
$$;

-- 1. 例外を出すだけの仮の定義。実行権限を整えるまで、本物の中身を呼べるようにしない。
CREATE FUNCTION public.restore_admin_permission(
  p_user_id UUID,
  p_revocation_id UUID,
  p_restored_by UUID
)
RETURNS TEXT
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'admin_permission_race_guards: stub';
END;
$$;

CREATE FUNCTION public.delete_revoked_admin_user(
  p_user_id UUID,
  p_operator_id UUID,
  p_require_revoked BOOLEAN
)
RETURNS TEXT
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'admin_permission_race_guards: stub';
END;
$$;

CREATE FUNCTION public.guard_admin_permission_revocation()
RETURNS TRIGGER
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'admin_permission_race_guards: stub';
END;
$$;

-- 2. 取り消しの履歴がある人の削除を、削除の関数以外からは拒否するトリガー関数。
CREATE FUNCTION public.guard_revoked_user_deletion()
RETURNS TRIGGER
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- ほかの分離レベルでは、トランザクションの開始後に確定した取り消しの履歴を見落とす
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'guard_revoked_user_deletion: transaction isolation level must be read committed';
  END IF;
  -- 削除の関数が、同じトランザクションの中で対象の ID を置く
  IF pg_catalog.current_setting('app.admin_delete_user_id', true) = OLD.id::text THEN
    RETURN OLD;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.admin_permission_revocations r WHERE r.user_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'users with admin permission revocation history must be deleted via public.delete_revoked_admin_user';
  END IF;
  RETURN OLD;
END;
$$;

COMMENT ON FUNCTION public.guard_revoked_user_deletion() IS '取り消しの履歴がある Auth ユーザーの削除を、delete_revoked_admin_user 以外からは拒否する。read committed 以外の分離レベルでは、履歴がなくても拒否する。auth.users の BEFORE DELETE トリガー用。';

-- 3. 実行権限。既定の権限で anon などにも付くので、明示的に外す。
REVOKE ALL ON FUNCTION public.restore_admin_permission(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_admin_permission(uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.delete_revoked_admin_user(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_revoked_admin_user(uuid, uuid, boolean) TO service_role;
REVOKE ALL ON FUNCTION public.guard_revoked_user_deletion() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_admin_permission_revocation() FROM PUBLIC, anon, authenticated, service_role;

-- 4. 再付与を関数だけに限る。
REVOKE UPDATE ON TABLE public.admin_permission_revocations FROM service_role;

-- 5. 実行権限が整っていなければ、本物の中身を入れずに止める。
DO $$
DECLARE
  v_function REGPROCEDURE;
  v_allows_service_role BOOLEAN;
  v_extra TEXT;
  v_missing TEXT;
  v_client_role TEXT;
BEGIN
  FOR v_function, v_allows_service_role IN
    VALUES
      ('public.restore_admin_permission(uuid, uuid, uuid)'::regprocedure, TRUE),
      ('public.delete_revoked_admin_user(uuid, uuid, boolean)'::regprocedure, TRUE),
      ('public.guard_revoked_user_deletion()'::regprocedure, FALSE),
      ('public.guard_admin_permission_revocation()'::regprocedure, FALSE)
  LOOP
    -- 直接の付与先だけを見る。grantee が 0 の行は PUBLIC
    WITH granted AS (
      SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS name
      FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
      WHERE p.oid = v_function AND a.privilege_type = 'EXECUTE'
    ),
    expected AS (
      SELECT pg_catalog.pg_get_userbyid(p.proowner)::text AS name FROM pg_catalog.pg_proc p WHERE p.oid = v_function
      UNION
      SELECT 'service_role' WHERE v_allows_service_role
    )
    SELECT
      (SELECT pg_catalog.string_agg(d.name, ', ') FROM (SELECT name FROM granted EXCEPT SELECT name FROM expected) d),
      (SELECT pg_catalog.string_agg(d.name, ', ') FROM (SELECT name FROM expected EXCEPT SELECT name FROM granted) d)
      INTO v_extra, v_missing;
    IF v_extra IS NOT NULL OR v_missing IS NOT NULL THEN
      RAISE EXCEPTION 'admin_permission_race_guards: unexpected EXECUTE grants on % (extra: %, missing: %)',
        v_function, COALESCE(v_extra, 'none'), COALESCE(v_missing, 'none');
    END IF;
    -- ロールのメンバー経由の権限も含めて確かめる
    FOREACH v_client_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF pg_catalog.has_function_privilege(v_client_role, v_function, 'EXECUTE') THEN
        RAISE EXCEPTION 'admin_permission_race_guards: % can execute %', v_client_role, v_function;
      END IF;
    END LOOP;
  END LOOP;
END;
$$;

-- 6. 本物の中身に差し替える。所有者と実行権限は引き継がれるが、属性は書かないと既定に戻る。
CREATE OR REPLACE FUNCTION public.restore_admin_permission(
  p_user_id UUID,
  p_revocation_id UUID,
  p_restored_by UUID
)
RETURNS TEXT
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_user_id IS NULL OR p_revocation_id IS NULL OR p_restored_by IS NULL THEN
    RAISE EXCEPTION 'restore_admin_permission: arguments must not be null';
  END IF;
  -- ほかの分離レベルでは、ロックを待ったあとの文が最新の状態を読めない
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'restore_admin_permission: transaction isolation level must be read committed';
  END IF;
  IF p_user_id = p_restored_by THEN
    RETURN 'self';
  END IF;

  -- 削除の関数と同じ行をロックして排他にする
  PERFORM 1 FROM auth.users u WHERE u.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'target_missing';
  END IF;

  UPDATE public.admin_permission_revocations r
    SET restored_by = p_restored_by, restored_at = pg_catalog.now()
    WHERE r.id = p_revocation_id AND r.user_id = p_user_id AND r.restored_at IS NULL;
  IF NOT FOUND THEN
    RETURN 'stale';
  END IF;
  RETURN 'restored';
END;
$$;

COMMENT ON FUNCTION public.restore_admin_permission(uuid, uuid, uuid) IS '指定した取り消しの行だけを閉じて管理者権限を再付与する。戻り値は restored / self / target_missing / stale。呼べるのは service_role だけ。操作者の確認は呼び出し側で行う。';

CREATE OR REPLACE FUNCTION public.delete_revoked_admin_user(
  p_user_id UUID,
  p_operator_id UUID,
  p_require_revoked BOOLEAN
)
RETURNS TEXT
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_deleted BIGINT;
BEGIN
  IF p_user_id IS NULL OR p_operator_id IS NULL OR p_require_revoked IS NULL THEN
    RAISE EXCEPTION 'delete_revoked_admin_user: arguments must not be null';
  END IF;
  -- ほかの分離レベルでは、ロックを待ったあとの文が最新の状態を読めない
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'delete_revoked_admin_user: transaction isolation level must be read committed';
  END IF;
  IF p_user_id = p_operator_id THEN
    RETURN 'self';
  END IF;

  -- 再付与の関数と同じ行をロックして排他にする
  PERFORM 1 FROM auth.users u WHERE u.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'target_missing';
  END IF;

  -- 上のロックを待っている間の再付与を見落とさないよう、必ず別の文で読む
  IF p_require_revoked THEN
    PERFORM 1 FROM public.admin_permission_revocations r
      WHERE r.user_id = p_user_id AND r.restored_at IS NULL
      FOR UPDATE;
    IF NOT FOUND THEN
      RETURN 'not_revoked';
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_operator_id) THEN
    RAISE EXCEPTION 'delete_revoked_admin_user: operator does not exist';
  END IF;

  -- 外部キーで削除を妨げる参照を解消する
  UPDATE public.user_missions SET approved_by = NULL WHERE approved_by = p_user_id;
  UPDATE public.external_user_pending_xp SET claimed_by_user_id = NULL WHERE claimed_by_user_id = p_user_id;
  UPDATE public.enps_late_submission_grants SET created_by_user_id = p_operator_id WHERE created_by_user_id = p_user_id;
  UPDATE public.award_late_submission_grants SET created_by_user_id = p_operator_id WHERE created_by_user_id = p_user_id;

  -- 印は、この DELETE の間だけ置く
  PERFORM pg_catalog.set_config('app.admin_delete_user_id', p_user_id::text, true);
  DELETE FROM auth.users u WHERE u.id = p_user_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  PERFORM pg_catalog.set_config('app.admin_delete_user_id', '', true);
  IF v_deleted <> 1 THEN
    RAISE EXCEPTION 'delete_revoked_admin_user: unexpected number of deleted users: %', v_deleted;
  END IF;

  DELETE FROM public.public_user_profiles WHERE id = p_user_id;
  DELETE FROM public.private_users WHERE id = p_user_id;
  RETURN 'deleted';
END;
$$;

COMMENT ON FUNCTION public.delete_revoked_admin_user(uuid, uuid, boolean) IS 'ユーザーを、関連データの更新からアカウントの削除まで 1 つのトランザクションで削除する。p_require_revoked は、環境変数による区分が付与された管理者なら必ず true にする。DB の読み取り結果で決めない。一般ユーザーの削除にも使う。呼べるのは service_role だけ。既存の経営者の保護と操作者の確認は呼び出し側で行う。戻り値は deleted / self / target_missing / not_revoked。';

CREATE OR REPLACE FUNCTION public.guard_admin_permission_revocation()
RETURNS TRIGGER
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- 列の NOT NULL 制約に任せる
  IF NEW.user_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'guard_admin_permission_revocation: transaction isolation level must be read committed';
  END IF;
  -- 削除・再付与と同じ行を、取り消しの行を書く前にロックして排他にする。
  -- 削除が先なら、確定を待ったあと行が見つからない。取り消しが先なら、削除がこの確定を待って履歴を見る。
  PERFORM 1 FROM auth.users u WHERE u.id = NEW.user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'guard_admin_permission_revocation: target user does not exist';
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.guard_admin_permission_revocation() IS '取り消しの行を追加する前に対象の Auth ユーザーの行をロックし、削除と排他にする。対象がいないときと、read committed 以外の分離レベルでは拒否する。admin_permission_revocations の BEFORE INSERT トリガー用。';

-- 7. 最後の DDL。
CREATE TRIGGER guard_admin_permission_revocation_before_insert
  BEFORE INSERT ON public.admin_permission_revocations
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_admin_permission_revocation();

CREATE TRIGGER guard_revoked_user_deletion_before_delete
  BEFORE DELETE ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_revoked_user_deletion();

-- 8. 自己検査。満たさなければ migration 全体を失敗させる。
DO $$
DECLARE
  v_role NAME;
  v_bypass BOOLEAN;
  v_table TEXT;
  v_privileges TEXT[];
  v_privilege TEXT;
  v_passes_rls BOOLEAN;
  v_function REGPROCEDURE;
  v_allows_service_role BOOLEAN;
  v_extra TEXT;
  v_missing TEXT;
  v_client_role TEXT;
BEGIN
  FOR v_function, v_allows_service_role IN
    VALUES
      ('public.restore_admin_permission(uuid, uuid, uuid)'::regprocedure, TRUE),
      ('public.delete_revoked_admin_user(uuid, uuid, boolean)'::regprocedure, TRUE),
      ('public.guard_revoked_user_deletion()'::regprocedure, FALSE),
      ('public.guard_admin_permission_revocation()'::regprocedure, FALSE)
  LOOP
    -- 直接の付与先だけを見る。grantee が 0 の行は PUBLIC
    WITH granted AS (
      SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS name
      FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
      WHERE p.oid = v_function AND a.privilege_type = 'EXECUTE'
    ),
    expected AS (
      SELECT pg_catalog.pg_get_userbyid(p.proowner)::text AS name FROM pg_catalog.pg_proc p WHERE p.oid = v_function
      UNION
      SELECT 'service_role' WHERE v_allows_service_role
    )
    SELECT
      (SELECT pg_catalog.string_agg(d.name, ', ') FROM (SELECT name FROM granted EXCEPT SELECT name FROM expected) d),
      (SELECT pg_catalog.string_agg(d.name, ', ') FROM (SELECT name FROM expected EXCEPT SELECT name FROM granted) d)
      INTO v_extra, v_missing;
    IF v_extra IS NOT NULL OR v_missing IS NOT NULL THEN
      RAISE EXCEPTION 'admin_permission_race_guards: unexpected EXECUTE grants on % (extra: %, missing: %)',
        v_function, COALESCE(v_extra, 'none'), COALESCE(v_missing, 'none');
    END IF;
    -- ロールのメンバー経由の権限も含めて確かめる
    FOREACH v_client_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF pg_catalog.has_function_privilege(v_client_role, v_function, 'EXECUTE') THEN
        RAISE EXCEPTION 'admin_permission_race_guards: % can execute %', v_client_role, v_function;
      END IF;
    END LOOP;
  END LOOP;

  FOREACH v_function IN ARRAY ARRAY[
    'public.restore_admin_permission(uuid, uuid, uuid)'::regprocedure,
    'public.delete_revoked_admin_user(uuid, uuid, boolean)'::regprocedure,
    'public.guard_revoked_user_deletion()'::regprocedure,
    'public.guard_admin_permission_revocation()'::regprocedure
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
      WHERE p.oid = v_function AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""']
    ) THEN
      RAISE EXCEPTION 'admin_permission_race_guards: % must be SECURITY DEFINER with an empty search_path', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
      WHERE p.oid = v_function AND pg_catalog.strpos(p.prosrc, 'admin_permission_race_guards: stub') > 0
    ) THEN
      RAISE EXCEPTION 'admin_permission_race_guards: % still has the placeholder body', v_function;
    END IF;
  END LOOP;

  IF pg_catalog.has_any_column_privilege('service_role', 'public.admin_permission_revocations', 'UPDATE') THEN
    RAISE EXCEPTION 'admin_permission_race_guards: service_role can still update public.admin_permission_revocations';
  END IF;
  FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT'] LOOP
    IF NOT pg_catalog.has_table_privilege('service_role', 'public.admin_permission_revocations', v_privilege) THEN
      RAISE EXCEPTION 'admin_permission_race_guards: service_role lacks % on public.admin_permission_revocations', v_privilege;
    END IF;
  END LOOP;

  FOR v_role IN
    SELECT DISTINCT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
    WHERE p.oid IN (
      'public.restore_admin_permission(uuid, uuid, uuid)'::regprocedure,
      'public.delete_revoked_admin_user(uuid, uuid, boolean)'::regprocedure,
      'public.guard_revoked_user_deletion()'::regprocedure,
      'public.guard_admin_permission_revocation()'::regprocedure
    )
  LOOP
    SELECT r.rolsuper OR r.rolbypassrls INTO STRICT v_bypass FROM pg_catalog.pg_roles r WHERE r.rolname = v_role;
    FOR v_table, v_privileges IN
      VALUES
        ('auth.users', ARRAY['SELECT', 'UPDATE', 'DELETE', 'TRIGGER']),
        ('public.admin_permission_revocations', ARRAY['SELECT', 'UPDATE', 'TRIGGER']),
        ('public.user_missions', ARRAY['SELECT', 'UPDATE']),
        ('public.external_user_pending_xp', ARRAY['SELECT', 'UPDATE']),
        ('public.enps_late_submission_grants', ARRAY['SELECT', 'UPDATE']),
        ('public.award_late_submission_grants', ARRAY['SELECT', 'UPDATE']),
        ('public.public_user_profiles', ARRAY['SELECT', 'DELETE']),
        ('public.private_users', ARRAY['SELECT', 'DELETE'])
    LOOP
      FOREACH v_privilege IN ARRAY v_privileges LOOP
        IF NOT pg_catalog.has_table_privilege(v_role, v_table, v_privilege) THEN
          RAISE EXCEPTION 'admin_permission_race_guards: role % lacks % on %', v_role, v_privilege, v_table;
        END IF;
      END LOOP;
      -- RLS を越えられないと、更新や削除がエラーにならず 0 行になる
      SELECT NOT (c.relrowsecurity OR v_table = 'public.admin_permission_revocations')
          OR v_bypass
          OR (pg_catalog.pg_has_role(v_role, c.relowner, 'USAGE') AND NOT c.relforcerowsecurity)
        INTO STRICT v_passes_rls
        FROM pg_catalog.pg_class c
        WHERE c.oid = pg_catalog.to_regclass(v_table);
      IF NOT v_passes_rls THEN
        RAISE EXCEPTION 'admin_permission_race_guards: role % cannot bypass row level security on %', v_role, v_table;
      END IF;
    END LOOP;
  END LOOP;

  -- tgtype 11 = 行ごと (1) + BEFORE (2) + DELETE (8)
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'auth.users'::regclass
      AND t.tgname = 'guard_revoked_user_deletion_before_delete'
      AND t.tgfoid = 'public.guard_revoked_user_deletion()'::regprocedure
      AND t.tgtype = 11
      AND t.tgqual IS NULL
      AND t.tgenabled IN ('O', 'A')
  ) THEN
    RAISE EXCEPTION 'admin_permission_race_guards: the BEFORE DELETE trigger on auth.users is missing or disabled';
  END IF;
  -- tgtype 7 = 行ごと (1) + BEFORE (2) + INSERT (4)
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.admin_permission_revocations'::regclass
      AND t.tgname = 'guard_admin_permission_revocation_before_insert'
      AND t.tgfoid = 'public.guard_admin_permission_revocation()'::regprocedure
      AND t.tgtype = 7
      AND t.tgqual IS NULL
      AND t.tgenabled IN ('O', 'A')
  ) THEN
    RAISE EXCEPTION 'admin_permission_race_guards: the BEFORE INSERT trigger on public.admin_permission_revocations is missing or disabled';
  END IF;
END;
$$;
