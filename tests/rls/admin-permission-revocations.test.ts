import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import {
  adminClient,
  cleanupTestUser,
  connectLocalDatabase,
  createTestUser,
  deleteTestUserWithHistory,
  getAnonClient,
} from "./utils";

const TABLE = "admin_permission_revocations";
// RLS による拒否もコードは同じ 42501 なので、表の権限がないための拒否であることを文言で見分ける
const TABLE_PERMISSION_DENIED = {
  code: "42501",
  message: `permission denied for table ${TABLE}`,
};
const NOT_NULL_VIOLATION = "23502";
const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";

const TABLE_PRIVILEGES = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
];
// 列単位で付与できるのはこの4つだけ
const COLUMN_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "REFERENCES"];

/**
 * ロールがテーブル単位・列単位で持つ権限を、カタログから調べる（PUBLIC や継承による権限も含む）。
 * API の拒否だけでは、UPDATE や DELETE が誤って付与されても、絞り込みに要る SELECT がないための拒否と見分けられない。
 */
async function fetchPrivileges(role: string) {
  const client = await connectLocalDatabase();
  try {
    const { rows } = await client.query<{ table: string[]; column: string[] }>(
      `SELECT
         ARRAY(SELECT p FROM unnest($3::text[]) AS p
               WHERE has_table_privilege($1, $2, p)) AS "table",
         ARRAY(SELECT p FROM unnest($4::text[]) AS p
               WHERE has_any_column_privilege($1, $2, p)) AS "column"`,
      [role, `public.${TABLE}`, TABLE_PRIVILEGES, COLUMN_PRIVILEGES],
    );
    return rows[0];
  } finally {
    await client.end();
  }
}

// service_role にも DELETE が無いので、行は後片付けできない。毎回新しい user_id を使う。
describe("admin_permission_revocations の権限と制約", () => {
  let member: Awaited<ReturnType<typeof createTestUser>>;

  beforeAll(async () => {
    // 何かを書く前に、API と DB がローカルの同じ環境であることを確かめる
    await (await connectLocalDatabase()).end();
    member = await createTestUser();
  });

  afterAll(async () => {
    if (member) await cleanupTestUser(member.user.userId);
  });

  describe.each([
    ["anon", () => getAnonClient()],
    ["authenticated", () => member.client],
  ])("%s", (role, getClient) => {
    it("テーブル単位でも列単位でも、権限を1つも持たない", async () => {
      expect(await fetchPrivileges(role)).toEqual({ table: [], column: [] });
    });

    it("読めない", async () => {
      const { data, error } = await getClient().from(TABLE).select("id");
      expect(error).toMatchObject(TABLE_PERMISSION_DENIED);
      expect(data).toBeNull();
    });

    it("追加・更新・削除できない", async () => {
      const target = await createTestUser();
      const { userId } = target.user;
      const seeded = await adminClient
        .from(TABLE)
        .insert({ user_id: userId, revoked_by: randomUUID() });
      expect(seeded.error).toBeNull();

      const client = getClient();
      const inserted = await client
        .from(TABLE)
        .insert({ user_id: randomUUID(), revoked_by: randomUUID() });
      expect(inserted.error).toMatchObject(TABLE_PERMISSION_DENIED);

      const updated = await client
        .from(TABLE)
        .update({ restored_at: new Date().toISOString() })
        .eq("user_id", userId);
      expect(updated.error).toMatchObject(TABLE_PERMISSION_DENIED);

      const deleted = await client.from(TABLE).delete().eq("user_id", userId);
      expect(deleted.error).toMatchObject(TABLE_PERMISSION_DENIED);

      const { data, error } = await adminClient
        .from(TABLE)
        .select("restored_at")
        .eq("user_id", userId);
      expect(error).toBeNull();
      expect(data).toEqual([{ restored_at: null }]);

      await deleteTestUserWithHistory(userId, member.user.userId);
    });
  });

  describe("service_role", () => {
    it("持つ権限は SELECT・INSERT だけ", async () => {
      const granted = ["SELECT", "INSERT"];
      expect(await fetchPrivileges("service_role")).toEqual({
        table: granted,
        column: granted,
      });
    });

    it("追加・参照できるが、直接の更新と削除はできない", async () => {
      const target = await createTestUser();
      const { userId } = target.user;

      const inserted = await adminClient
        .from(TABLE)
        .insert({
          user_id: userId,
          email: "granted-admin@example.com",
          revoked_by: randomUUID(),
        })
        .select()
        .single();
      expect(inserted.error).toBeNull();
      expect(inserted.data?.revoked_at).toBeTruthy();
      expect(inserted.data?.restored_at).toBeNull();

      const updated = await adminClient
        .from(TABLE)
        .update({
          restored_by: randomUUID(),
          restored_at: new Date().toISOString(),
        })
        .eq("user_id", userId);
      expect(updated.error).toMatchObject(TABLE_PERMISSION_DENIED);

      const deleted = await adminClient
        .from(TABLE)
        .delete()
        .eq("user_id", userId);
      expect(deleted.error).toMatchObject(TABLE_PERMISSION_DENIED);

      const { data, error } = await adminClient
        .from(TABLE)
        .select()
        .eq("user_id", userId);
      expect(error).toBeNull();
      expect(data).toEqual([inserted.data]);

      await deleteTestUserWithHistory(userId, member.user.userId);
    });

    it("取り消し中の同じ user_id は重複できず、再付与後はもう一度取り消せる", async () => {
      const target = await createTestUser();
      const row = { user_id: target.user.userId, revoked_by: randomUUID() };

      const first = await adminClient
        .from(TABLE)
        .insert(row)
        .select("id")
        .single();
      if (first.error) throw first.error;

      // 操作者が同じでも違っても、同じ人の取り消し中の行は増やせない
      const sameUserByAnother = { ...row, revoked_by: randomUUID() };
      for (const duplicate of [row, sameUserByAnother]) {
        const { error } = await adminClient.from(TABLE).insert(duplicate);
        expect(error?.code).toBe(UNIQUE_VIOLATION);
      }

      const restored = await adminClient.rpc("restore_admin_permission", {
        p_user_id: row.user_id,
        p_revocation_id: first.data.id,
        p_restored_by: row.revoked_by,
      });
      expect(restored).toMatchObject({ data: "restored", error: null });

      const again = await adminClient.from(TABLE).insert(row);
      expect(again.error).toBeNull();

      const duplicateAgain = await adminClient
        .from(TABLE)
        .insert(sameUserByAnother);
      expect(duplicateAgain.error?.code).toBe(UNIQUE_VIOLATION);

      await deleteTestUserWithHistory(row.user_id, member.user.userId);
    });

    it("user_id が NULL の行は拒否される", async () => {
      const { error } = await adminClient.from(TABLE).insert({
        // 型では NULL を渡せないので、DB の制約を直接確かめるために外す
        user_id: null as unknown as string,
        email: "no-user-id@example.com",
        revoked_by: randomUUID(),
      });
      expect(error).toMatchObject({
        code: NOT_NULL_VIOLATION,
        message: expect.stringContaining('"user_id"'),
      });
    });

    it("大文字を含むメールは拒否される", async () => {
      const { error } = await adminClient.from(TABLE).insert({
        user_id: member.user.userId,
        email: "Granted-Admin@example.com",
        revoked_by: randomUUID(),
      });
      expect(error?.code).toBe(CHECK_VIOLATION);
    });
  });

  it("対象者と操作者の Auth ユーザーを削除しても、行と値が残る", async () => {
    const target = await createTestUser();
    const operator = await createTestUser();
    const row = {
      user_id: target.user.userId,
      email: target.user.email,
      revoked_by: operator.user.userId,
      restored_by: operator.user.userId,
      restored_at: "2026-12-01T00:00:00+00:00",
    };
    const inserted = await adminClient.from(TABLE).insert(row);
    expect(inserted.error).toBeNull();

    // 対象者は履歴を持つので、削除関数で消す。操作者がまだいるうちに消す
    await deleteTestUserWithHistory(target.user.userId, operator.user.userId);
    for (const table of ["public_user_profiles", "private_users"] as const) {
      const removed = await adminClient
        .from(table)
        .delete()
        .eq("id", operator.user.userId);
      expect(removed.error).toBeNull();
    }
    const removedOperator = await adminClient.auth.admin.deleteUser(
      operator.user.userId,
    );
    expect(removedOperator.error).toBeNull();

    for (const { user } of [target, operator]) {
      // 取得に失敗しても user は null になるので、存在しないことをエラーの種類で確かめる
      const deleted = await adminClient.auth.admin.getUserById(user.userId);
      expect(deleted.error?.code).toBe("user_not_found");
    }

    const { data, error } = await adminClient
      .from(TABLE)
      .select("user_id, email, revoked_by, restored_by, restored_at")
      .eq("user_id", row.user_id);
    expect(error).toBeNull();
    expect(data).toEqual([row]);
  });
});
