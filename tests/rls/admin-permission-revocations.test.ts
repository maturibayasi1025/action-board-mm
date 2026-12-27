import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import {
  adminClient,
  cleanupTestUser,
  createTestUser,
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

// service_role にも DELETE が無いので、行は後片付けできない。毎回新しい user_id を使う。
describe("admin_permission_revocations の権限と制約", () => {
  let member: Awaited<ReturnType<typeof createTestUser>>;

  beforeAll(async () => {
    member = await createTestUser();
  });

  afterAll(async () => {
    await cleanupTestUser(member.user.userId);
  });

  describe.each([
    ["anon", () => getAnonClient()],
    ["authenticated", () => member.client],
  ])("%s", (_role, getClient) => {
    it("読めない", async () => {
      const { data, error } = await getClient().from(TABLE).select("id");
      expect(error).toMatchObject(TABLE_PERMISSION_DENIED);
      expect(data).toBeNull();
    });

    it("追加・更新・削除できない", async () => {
      const userId = randomUUID();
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
    });
  });

  describe("service_role", () => {
    it("追加・参照・更新できるが、削除できない", async () => {
      const userId = randomUUID();
      const restoredBy = randomUUID();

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
          restored_by: restoredBy,
          restored_at: new Date().toISOString(),
        })
        .eq("user_id", userId);
      expect(updated.error).toBeNull();

      const deleted = await adminClient
        .from(TABLE)
        .delete()
        .eq("user_id", userId);
      expect(deleted.error).toMatchObject(TABLE_PERMISSION_DENIED);

      const { data, error } = await adminClient
        .from(TABLE)
        .select("restored_by")
        .eq("user_id", userId);
      expect(error).toBeNull();
      expect(data).toEqual([{ restored_by: restoredBy }]);
    });

    it("取り消し中の同じ user_id は重複できず、再付与後はもう一度取り消せる", async () => {
      const row = { user_id: randomUUID(), revoked_by: randomUUID() };

      const first = await adminClient.from(TABLE).insert(row);
      expect(first.error).toBeNull();

      const duplicate = await adminClient.from(TABLE).insert(row);
      expect(duplicate.error?.code).toBe(UNIQUE_VIOLATION);

      const restored = await adminClient
        .from(TABLE)
        .update({
          restored_by: row.revoked_by,
          restored_at: new Date().toISOString(),
        })
        .eq("user_id", row.user_id);
      expect(restored.error).toBeNull();

      const again = await adminClient.from(TABLE).insert(row);
      expect(again.error).toBeNull();
    });

    it("user_id が NULL の行は拒否される", async () => {
      const { error } = await adminClient.from(TABLE).insert({
        // 型では NULL を渡せないので、DB の制約を直接確かめるために外す
        user_id: null as unknown as string,
        email: "no-user-id@example.com",
        revoked_by: randomUUID(),
      });
      expect(error?.code).toBe(NOT_NULL_VIOLATION);
    });

    it("大文字を含むメールは拒否される", async () => {
      const { error } = await adminClient.from(TABLE).insert({
        user_id: randomUUID(),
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

    for (const { user } of [target, operator]) {
      for (const table of ["public_user_profiles", "private_users"] as const) {
        const removed = await adminClient
          .from(table)
          .delete()
          .eq("id", user.userId);
        expect(removed.error).toBeNull();
      }
      const { error } = await adminClient.auth.admin.deleteUser(user.userId);
      expect(error).toBeNull();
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
