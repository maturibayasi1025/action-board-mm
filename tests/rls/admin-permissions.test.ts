import { randomUUID } from "node:crypto";
import {
  listAdminPermissions,
  restoreAdmin,
  revokeAdmin,
} from "@/app/(protected)/admin/admin-permissions/actions";
import {
  adminDeleteUser,
  adminSuspendUser,
  adminUnsuspendUser,
} from "@/app/(protected)/admin/users-and-companies/actions";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { isOwner, isUserIdOwner, requireOwner } from "@/lib/utils/isOwner";
import {
  adminClient,
  cleanupTestUser,
  createTestUser,
  getAnonClient,
} from "./utils";

// 判定と操作の問い合わせを、実際のローカル DB と Auth に投げて確かめる
jest.mock("@/lib/supabase/server", () => ({
  createClient: jest.fn(),
  createServiceClient: jest.fn(),
}));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));

type Account = Awaited<ReturnType<typeof createTestUser>>;

const originalEnv = process.env;
let owner: Account;
let granted: Account;
let ownerInBoth: Account;
let member: Account;

function signInAs(account: Account) {
  jest.mocked(createClient).mockResolvedValue(account.client as never);
}

async function historyOf(account: Account) {
  const { data, error } = await adminClient
    .from("admin_permission_revocations")
    .select("email, revoked_by, restored_by, restored_at")
    .eq("user_id", account.user.userId)
    .order("revoked_at");
  if (error) throw error;
  return data;
}

/** 画面が受け取るのと同じ、取り消し中の行の id */
async function revocationIdOf(account: Account): Promise<string> {
  const { data, error } = await adminClient
    .from("admin_permission_revocations")
    .select("id")
    .eq("user_id", account.user.userId)
    .is("restored_at", null)
    .single();
  if (error) throw error;
  return data.id;
}

/** 取り消しが実際に行われたことを確かめ、その行の id を返す */
async function revokeAndGetId(account: Account): Promise<string> {
  expect(await revokeAdmin(account.user.userId)).toEqual({ success: true });
  return revocationIdOf(account);
}

async function suspensionOf(account: Account) {
  const { data, error } = await adminClient
    .from("private_users")
    .select("suspended_at")
    .eq("id", account.user.userId)
    .single();
  if (error) throw error;
  const auth = await adminClient.auth.admin.getUserById(account.user.userId);
  if (auth.error) throw auth.error;
  return {
    suspended: data.suspended_at !== null,
    // API は返すが、ライブラリの型には無い
    banned: Boolean((auth.data.user as { banned_until?: string }).banned_until),
  };
}

const STALE = {
  success: false,
  error:
    "取り消しの状態が変わっています。画面を更新して、もう一度確認してください",
};
const NOT_SUSPENDED = { suspended: false, banned: false };
const SUSPENDED = { suspended: true, banned: true };

async function expectProtected(account: Account) {
  const targetId = account.user.userId;
  expect(await adminSuspendUser(targetId)).toEqual({
    success: false,
    error: "経営者アカウントは停止できません",
  });
  expect(await adminDeleteUser(targetId)).toEqual({
    success: false,
    error: "経営者アカウントは削除できません",
  });
  // アカウントが残っていて、停止もされていない
  expect(await suspensionOf(account)).toEqual(NOT_SUSPENDED);
}

beforeEach(async () => {
  jest.mocked(createServiceClient).mockResolvedValue(adminClient);
  [owner, granted, ownerInBoth, member] = await Promise.all([
    createTestUser(),
    createTestUser(),
    createTestUser(),
    createTestUser(),
  ]);
  process.env = {
    ...originalEnv,
    OWNER_EMAILS: `${owner.user.email},${ownerInBoth.user.email}`,
    OWNER_USER_IDS: `${granted.user.userId},${ownerInBoth.user.userId}`,
  };
});

afterEach(async () => {
  process.env = originalEnv;
  const { data, error } = await adminClient
    .from("private_users")
    .select("id")
    .in(
      "id",
      [owner, granted, ownerInBoth, member].map(({ user }) => user.userId),
    );
  if (error) throw error;
  await Promise.all(data.map(({ id }) => cleanupTestUser(id)));
});

describe("管理者権限の取り消しと再付与（ローカル DB）", () => {
  it("取り消すと次の判定から拒否され、再付与で戻り、二重に操作しても履歴が壊れない", async () => {
    const targetId = granted.user.userId;
    signInAs(granted);
    expect(await isOwner()).toBe(true);

    signInAs(owner);
    // 同時に押された場合も、取り消し中の行は1件だけになる
    expect(
      await Promise.all([revokeAdmin(targetId), revokeAdmin(targetId)]),
    ).toEqual([{ success: true }, { success: true }]);
    expect(await revokeAdmin(targetId)).toEqual({ success: true });
    expect(await historyOf(granted)).toEqual([
      {
        email: granted.user.email,
        revoked_by: owner.user.userId,
        restored_by: null,
        restored_at: null,
      },
    ]);

    const revocationId = await revocationIdOf(granted);
    signInAs(granted);
    expect(await isOwner()).toBe(false);
    await expect(requireOwner()).rejects.toThrow("経営者権限が必要です");
    expect((await restoreAdmin(targetId, revocationId)).success).toBe(false);

    signInAs(owner);
    expect(await restoreAdmin(targetId, revocationId)).toEqual({
      success: true,
    });
    const restored = await historyOf(granted);
    expect(restored).toHaveLength(1);
    expect(restored[0].restored_by).toBe(owner.user.userId);
    expect(restored[0].restored_at).not.toBeNull();

    // 2回目の再付与は、最初の記録を書き換えずに失敗する
    signInAs(ownerInBoth);
    expect(await restoreAdmin(targetId, revocationId)).toEqual(STALE);
    expect(await historyOf(granted)).toEqual(restored);

    signInAs(granted);
    expect(await isOwner()).toBe(true);

    signInAs(owner);
    expect(await revokeAdmin(targetId)).toEqual({ success: true });
    const revokedAgain = await historyOf(granted);
    expect(revokedAgain).toHaveLength(2);

    // 古い画面からの再付与は、あとからの取り消しを戻さない
    expect(await restoreAdmin(targetId, revocationId)).toEqual(STALE);
    expect(await historyOf(granted)).toEqual(revokedAgain);
    signInAs(granted);
    expect(await isOwner()).toBe(false);
  });

  it("一覧の区分と状態が、実際のアカウントと取り消しに一致する", async () => {
    signInAs(owner);
    const revocationId = await revokeAndGetId(granted);

    const result = await listAdminPermissions();
    if (!result.success) throw new Error(result.error);
    expect(
      result.admins.map(({ key, kind, status }) => [key, kind, status]),
    ).toEqual([
      [owner.user.userId, "existing_owner", "active"],
      [ownerInBoth.user.userId, "existing_owner", "active"],
      [granted.user.userId, "granted_admin", "revoked"],
    ]);
    expect(result.admins[2].revocationId).toBe(revocationId);
    expect(result.admins[0]).toMatchObject({
      name: "テストユーザー",
      email: owner.user.email,
    });
  });

  it("権限につながっていない設定値も、実際の Auth で確かめて一覧に出す", async () => {
    signInAs(owner);
    const uppercaseId = member.user.userId.toUpperCase();
    const missingId = randomUUID();
    process.env.OWNER_USER_IDS = `${uppercaseId},${missingId}`;

    const result = await listAdminPermissions();
    if (!result.success) throw new Error(result.error);
    expect(
      result.admins.slice(-2).map(({ key, email, status }) => ({
        key,
        email,
        status,
      })),
    ).toEqual([
      { key: uppercaseId, email: member.user.email, status: "id_mismatch" },
      { key: missingId, email: null, status: "not_found" },
    ]);
  });

  it("既存の経営者、自分自身、OWNER_USER_IDS にいない人は取り消せない", async () => {
    signInAs(owner);
    for (const target of [ownerInBoth, owner, member]) {
      expect((await revokeAdmin(target.user.userId)).success).toBe(false);
      expect(await historyOf(target)).toEqual([]);
    }
  });

  it("付与された管理者は、取り消し中だけ停止・削除できる", async () => {
    signInAs(owner);
    const targetId = granted.user.userId;
    await expectProtected(granted);

    await revokeAndGetId(granted);
    expect(await adminSuspendUser(targetId)).toEqual({ success: true });
    expect(await suspensionOf(granted)).toEqual(SUSPENDED);
    expect(await adminDeleteUser(targetId)).toEqual({ success: true });

    // 取得に失敗しても user は null になるので、存在しないことをエラーの種類で確かめる
    const deleted = await adminClient.auth.admin.getUserById(targetId);
    expect(deleted.error?.code).toBe("user_not_found");
    expect(await isUserIdOwner(targetId)).toBe(false);
    // 削除後も取り消しの記録は残る
    expect(await historyOf(granted)).toHaveLength(1);
  });

  it("既存の経営者は停止・削除できない", async () => {
    signInAs(owner);
    await expectProtected(ownerInBoth);
  });

  it("取り消し中に停止した人は、先に再付与しても再開でき、その後は再び保護される", async () => {
    signInAs(owner);
    const targetId = granted.user.userId;
    const revocationId = await revokeAndGetId(granted);
    expect(await adminSuspendUser(targetId)).toEqual({ success: true });
    expect(await restoreAdmin(targetId, revocationId)).toEqual({
      success: true,
    });
    expect(await suspensionOf(granted)).toEqual(SUSPENDED);

    expect(await adminUnsuspendUser(targetId)).toEqual({ success: true });
    expect(await suspensionOf(granted)).toEqual(NOT_SUSPENDED);
    const { email, password } = granted.user;
    const login = await getAnonClient().auth.signInWithPassword({
      email,
      password,
    });
    expect(login.error).toBeNull();

    await expectProtected(granted);
  });

  it("停止の確認と停止の書き込みの間に再付与されても、再開できる", async () => {
    signInAs(owner);
    const targetId = granted.user.userId;
    const revocationId = await revokeAndGetId(granted);

    // 停止の書き込みの直前に、再付与を割り込ませる
    let interrupted = false;
    const from = adminClient.from.bind(adminClient);
    const spy = jest.spyOn(adminClient, "from").mockImplementation(((
      table: "private_users",
    ) => {
      const query = from(table);
      if (table !== "private_users" || interrupted) return query;
      interrupted = true;
      return {
        update: (values: { suspended_at: string }) => ({
          eq: async (column: "id", id: string) => {
            expect(await restoreAdmin(targetId, revocationId)).toEqual({
              success: true,
            });
            return query.update(values).eq(column, id);
          },
        }),
      };
    }) as never);
    try {
      expect(await adminSuspendUser(targetId)).toEqual({ success: true });
    } finally {
      spy.mockRestore();
    }
    expect(interrupted).toBe(true);
    expect(await isUserIdOwner(targetId)).toBe(true);
    expect(await suspensionOf(granted)).toEqual(SUSPENDED);

    expect(await adminUnsuspendUser(targetId)).toEqual({ success: true });
    expect(await suspensionOf(granted)).toEqual(NOT_SUSPENDED);
  });

  it("再付与の確認と再付与の書き込みの間に停止が完了しても、再開できる", async () => {
    signInAs(owner);
    const targetId = granted.user.userId;
    const revocationId = await revokeAndGetId(granted);

    // 再付与の書き込みの直前に、停止を最後まで実行する
    let interrupted = false;
    const from = adminClient.from.bind(adminClient);
    const spy = jest.spyOn(adminClient, "from").mockImplementation(((
      table: "admin_permission_revocations",
    ) => {
      const query = from(table);
      if (table !== "admin_permission_revocations" || interrupted) return query;
      interrupted = true;
      return {
        update: (values: { restored_at: string }) => ({
          eq: (column: "id", id: string) => ({
            eq: (userColumn: "user_id", userId: string) => ({
              is: (closedColumn: "restored_at", value: null) => ({
                select: async (columns: "id") => {
                  expect(await adminSuspendUser(targetId)).toEqual({
                    success: true,
                  });
                  expect(await suspensionOf(granted)).toEqual(SUSPENDED);
                  return query
                    .update(values)
                    .eq(column, id)
                    .eq(userColumn, userId)
                    .is(closedColumn, value)
                    .select(columns);
                },
              }),
            }),
          }),
        }),
      };
    }) as never);
    try {
      expect(await restoreAdmin(targetId, revocationId)).toEqual({
        success: true,
      });
    } finally {
      spy.mockRestore();
    }
    expect(interrupted).toBe(true);
    expect(await isUserIdOwner(targetId)).toBe(true);
    expect(await suspensionOf(granted)).toEqual(SUSPENDED);

    expect(await adminUnsuspendUser(targetId)).toEqual({ success: true });
    expect(await suspensionOf(granted)).toEqual(NOT_SUSPENDED);
  });

  it("大文字の ID でも、停止と再開はログイン禁止まで揃って切り替わる", async () => {
    signInAs(owner);
    const uppercaseId = member.user.userId.toUpperCase();
    expect(await adminSuspendUser(uppercaseId)).toEqual({ success: true });
    expect(await suspensionOf(member)).toEqual(SUSPENDED);
    expect(await adminUnsuspendUser(uppercaseId)).toEqual({ success: true });
    expect(await suspensionOf(member)).toEqual(NOT_SUSPENDED);
  });

  it("UUID でない ID や括弧付きの ID は、何も書き込まずに拒否する", async () => {
    signInAs(owner);
    const invalid = {
      success: false,
      error: "対象のユーザーが正しくありません",
    };
    const targetId = member.user.userId;
    const invalidIds = [`{${targetId}}`, targetId.replace(/-/g, ""), ""];
    for (const id of invalidIds) {
      expect(await adminSuspendUser(id)).toEqual(invalid);
      expect(await adminDeleteUser(id)).toEqual(invalid);
    }
    expect(await suspensionOf(member)).toEqual(NOT_SUSPENDED);

    expect(await adminSuspendUser(targetId)).toEqual({ success: true });
    for (const id of invalidIds) {
      expect(await adminUnsuspendUser(id)).toEqual(invalid);
    }
    expect(await suspensionOf(member)).toEqual(SUSPENDED);
  });

  it("ログイン禁止の更新に失敗したら成功を返さず、同じ操作の再試行で揃う", async () => {
    signInAs(owner);
    const targetId = member.user.userId;
    const failOnce = () =>
      jest
        .spyOn(adminClient.auth.admin, "updateUserById")
        .mockResolvedValueOnce({
          data: { user: null },
          error: { name: "AuthApiError", message: "timeout" },
        } as never);
    const spies = [failOnce()];
    try {
      expect((await adminSuspendUser(targetId)).success).toBe(false);
      expect(await suspensionOf(member)).toEqual(NOT_SUSPENDED);
      expect(await adminSuspendUser(targetId)).toEqual({ success: true });
      expect(await suspensionOf(member)).toEqual(SUSPENDED);

      spies.push(failOnce());
      expect((await adminUnsuspendUser(targetId)).success).toBe(false);
      expect(await suspensionOf(member)).toEqual(SUSPENDED);
      expect(await adminUnsuspendUser(targetId)).toEqual({ success: true });
      expect(await suspensionOf(member)).toEqual(NOT_SUSPENDED);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("再開も、管理者でない人と、自分自身への操作は拒否される", async () => {
    signInAs(member);
    expect(await adminUnsuspendUser(granted.user.userId)).toEqual({
      success: false,
      error: "経営者権限が必要です",
    });

    signInAs(owner);
    const ownId = owner.user.userId;
    for (const id of [ownId, ownId.toUpperCase()]) {
      expect(await adminUnsuspendUser(id)).toEqual({
        success: false,
        error: "自分自身は停止できません",
      });
      expect(await adminDeleteUser(id)).toEqual({
        success: false,
        error: "自分自身は削除できません",
      });
    }
  });
});
