-- 付与された管理者の権限取り消しを記録する。
-- restored_at が NULL の行がある user_id は「取り消し中」。再付与では行を消さず restored_at を入れて閉じる。
-- user_id / revoked_by / restored_by に外部キーは付けない。Auth ユーザーを削除しても記録を残すため。
CREATE TABLE public.admin_permission_revocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  email TEXT CHECK (email = lower(email)),
  revoked_by UUID NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  restored_by UUID,
  restored_at TIMESTAMPTZ
);

COMMENT ON TABLE public.admin_permission_revocations IS '付与された管理者の権限取り消し履歴。アプリからの読み書きはサービスロールのみ。BigQuery 連携用の bq_user には、既定の権限による SELECT が残る。';
COMMENT ON COLUMN public.admin_permission_revocations.user_id IS '取り消し対象の Auth ユーザーID。判定はこの列だけで行う';
COMMENT ON COLUMN public.admin_permission_revocations.email IS '取り消し時点のメールアドレス（小文字）。記録用で、判定には使わない';
COMMENT ON COLUMN public.admin_permission_revocations.revoked_by IS '取り消した経営者の Auth ユーザーID';
COMMENT ON COLUMN public.admin_permission_revocations.restored_by IS '再付与した経営者の Auth ユーザーID';
COMMENT ON COLUMN public.admin_permission_revocations.restored_at IS '再付与した日時。NULL の間は取り消し中';

CREATE UNIQUE INDEX admin_permission_revocations_active_user_id_unique
  ON public.admin_permission_revocations (user_id)
  WHERE restored_at IS NULL;

-- ポリシーは置かない（anon / authenticated からは一切触れない）。
ALTER TABLE public.admin_permission_revocations ENABLE ROW LEVEL SECURITY;

-- 既定の権限付与に頼らず、必要な権限だけを明示する。履歴を残すため DELETE は誰にも渡さない。
-- BigQuery 連携用の bq_user に既定で付く SELECT は、ここでは変えない。
REVOKE ALL ON TABLE public.admin_permission_revocations FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.admin_permission_revocations TO service_role;
