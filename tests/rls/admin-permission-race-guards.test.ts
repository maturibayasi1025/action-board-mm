import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import type { Client } from "pg";
import {
  adminClient,
  cleanupTestUser,
  connectLocalDatabase,
  createTestUser,
  deleteTestUserWithHistory,
  getAnonClient,
} from "./utils";

// 管理者権限の再付与と、取り消し中の管理者の削除を排他にする DB 関数とトリガー。
// ロック待ちと、ほかのテストとの並列実行があるので、既定の5秒より長く待つ
jest.setTimeout(60_000);

const TABLE = "admin_permission_revocations";
const MARKER = "app.admin_delete_user_id";
// migration の仮の定義に入れた目印
const STUB = "admin_permission_race_guards: stub";
const DELETION_REFUSED =
  "users with admin permission revocation history must be deleted via public.delete_revoked_admin_user";
const PERMISSION_DENIED = "42501";
const FOREIGN_KEY_VIOLATION = "23503";

const RESTORE = "public.restore_admin_permission(uuid,uuid,uuid)";
const DELETE = "public.delete_revoked_admin_user(uuid,uuid,boolean)";
const DELETION_GUARD = "public.guard_revoked_user_deletion()";
const REVOCATION_GUARD = "public.guard_admin_permission_revocation()";
const TARGET_MISSING =
  "guard_admin_permission_revocation: target user does not exist";

type Account = Awaited<ReturnType<typeof createTestUser>>;

/** 再付与・取り消し・削除の操作者。関連データの持ち主も兼ねる */
let operator: Account;
let db: Client;
let surveyIds: { enps: string; award: string } | undefined;
let userIds: string[] = [];

const idOf = (account: Account) => account.user.userId;

function unwrap<T>(result: { data: T; error: unknown }): NonNullable<T> {
  if (result.error || result.data === null || result.data === undefined) {
    throw result.error ?? new Error("データがありません");
  }
  return result.data;
}

async function newUser(): Promise<Account> {
  const account = await createTestUser();
  userIds.push(idOf(account));
  return account;
}

/** 取り消し中にして、その行の id を返す */
async function revoke(userId: string): Promise<string> {
  return unwrap(
    await adminClient
      .from(TABLE)
      .insert({ user_id: userId, revoked_by: idOf(operator) })
      .select("id")
      .single(),
  ).id;
}

const restore = (
  userId: string,
  revocationId: string,
  restoredBy = idOf(operator),
) =>
  adminClient.rpc("restore_admin_permission", {
    p_user_id: userId,
    p_revocation_id: revocationId,
    p_restored_by: restoredBy,
  });

const deleteUser = (
  userId: string,
  requireRevoked: boolean,
  operatorId = idOf(operator),
) =>
  adminClient.rpc("delete_revoked_admin_user", {
    p_user_id: userId,
    p_operator_id: operatorId,
    p_require_revoked: requireRevoked,
  });

async function revokeAndRestore(userId: string): Promise<string> {
  const id = await revoke(userId);
  expect(unwrap(await restore(userId, id))).toBe("restored");
  return id;
}

/** 取り消しの行を全列で返す */
async function historyOf(userId: string) {
  return unwrap(
    await adminClient
      .from(TABLE)
      .select("*")
      .eq("user_id", userId)
      .order("revoked_at"),
  );
}

async function accountOf(userId: string) {
  const { rows } = await db.query(
    `SELECT
       EXISTS (SELECT 1 FROM auth.users WHERE id = $1) AS auth,
       EXISTS (SELECT 1 FROM public.public_user_profiles WHERE id = $1) AS profile,
       EXISTS (SELECT 1 FROM public.private_users WHERE id = $1) AS private`,
    [userId],
  );
  return rows[0];
}
const PRESENT = { auth: true, profile: true, private: true };
const ABSENT = { auth: false, profile: false, private: false };

/** 削除を外部キーで妨げる4つの関連データを、対象者を参照させて作る */
async function createRelatedData(userId: string) {
  if (!surveyIds) throw new Error("アンケートが準備できていません");
  const mission = unwrap(
    await adminClient
      .from("user_missions")
      .insert({
        created_by: idOf(operator),
        approved_by: userId,
        title: "テスト",
        content: "テスト",
      })
      .select("id")
      .single(),
  );
  const pendingXp = unwrap(
    await adminClient
      .from("external_user_pending_xp")
      .insert({
        claimed_by_user_id: userId,
        external_user_name: "テスト",
        user_mission_id: mission.id,
        xp_amount: 1,
      })
      .select("id")
      .single(),
  );
  const grant = (surveyId: string) => ({
    survey_id: surveyId,
    user_id: idOf(operator),
    created_by_user_id: userId,
    token_hash: randomUUID(),
    expires_at: "2099-01-01T00:00:00Z",
  });
  const enpsGrant = unwrap(
    await adminClient
      .from("enps_late_submission_grants")
      .insert(grant(surveyIds.enps))
      .select("id")
      .single(),
  );
  const awardGrant = unwrap(
    await adminClient
      .from("award_late_submission_grants")
      .insert(grant(surveyIds.award))
      .select("id")
      .single(),
  );
  return [mission.id, pendingXp.id, enpsGrant.id, awardGrant.id];
}

/**
 * 関連データの行が残っているかと、参照している人を分けて返す。
 * 行が消えたときも参照先は null になるので、参照先だけでは、消えた行と null にした行を区別できない。
 */
async function relatedDataOf(relatedIds: string[], client: Client = db) {
  const { rows } = await client.query<{ name: string; userId: string | null }>(
    `SELECT 'mission' AS name, approved_by AS "userId" FROM public.user_missions WHERE id = $1
     UNION ALL
     SELECT 'pendingXp', claimed_by_user_id FROM public.external_user_pending_xp WHERE id = $2
     UNION ALL
     SELECT 'enpsGrant', created_by_user_id FROM public.enps_late_submission_grants WHERE id = $3
     UNION ALL
     SELECT 'awardGrant', created_by_user_id FROM public.award_late_submission_grants WHERE id = $4`,
    relatedIds,
  );
  return {
    remaining: rows.map(({ name }) => name).sort(),
    userIds: Object.fromEntries(rows.map(({ name, userId }) => [name, userId])),
  };
}
const ALL_RELATED = ["awardGrant", "enpsGrant", "mission", "pendingXp"];
const relatedTo = (userId: string) => ({
  remaining: ALL_RELATED,
  userIds: {
    mission: userId,
    pendingXp: userId,
    enpsGrant: userId,
    awardGrant: userId,
  },
});
const relatedAfterDeletion = () => ({
  remaining: ALL_RELATED,
  userIds: {
    mission: null,
    pendingXp: null,
    enpsGrant: idOf(operator),
    awardGrant: idOf(operator),
  },
});

/** 別の接続でトランザクションを開き、最後に必ず巻き戻す */
async function inTransaction(
  run: (client: Client) => Promise<void>,
  begin = "BEGIN",
) {
  const client = await connectLocalDatabase();
  try {
    await client.query(begin);
    await run(client);
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
}

beforeAll(async () => {
  // 最初に呼ぶ。API と DB がローカルの同じ環境でなければ、何も書かずに止まる
  db = await connectLocalDatabase();
  operator = await createTestUser();
  const survey = {
    title: "排他のテスト",
    // 重複できない列。ほかのテストの年月とぶつからない値にする
    year_month: `race-${randomUUID()}`,
    start_date: "2099-01-01T00:00:00Z",
    end_date: "2099-01-31T00:00:00Z",
    is_active: false,
  };
  const enps = unwrap(
    await adminClient.from("enps_surveys").insert(survey).select("id").single(),
  );
  const award = unwrap(
    await adminClient
      .from("award_surveys")
      .insert({ ...survey, period_number: 1 })
      .select("id")
      .single(),
  );
  surveyIds = { enps: enps.id, award: award.id };
});

afterEach(async () => {
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM auth.users WHERE id = ANY($1::uuid[])",
    [userIds],
  );
  userIds = [];
  for (const { id } of rows) {
    await deleteTestUserWithHistory(id, idOf(operator));
  }
});

afterAll(async () => {
  // 準備の途中で止まったときは、作ったものだけを片付ける
  if (surveyIds) {
    await adminClient.from("enps_surveys").delete().eq("id", surveyIds.enps);
    await adminClient.from("award_surveys").delete().eq("id", surveyIds.award);
  }
  if (operator) await cleanupTestUser(idOf(operator));
  await db?.end();
});

describe("権限と属性", () => {
  it.each([
    ["anon", () => getAnonClient()],
    ["ログイン済みの利用者", () => operator.client],
  ])(
    "%s は2つの関数を呼べず、service_role は同じ引数で呼べる",
    async (_role, getClient) => {
      const restoreArgs = {
        p_user_id: randomUUID(),
        p_revocation_id: randomUUID(),
        p_restored_by: randomUUID(),
      };
      const deleteArgs = {
        p_user_id: randomUUID(),
        p_operator_id: randomUUID(),
        p_require_revoked: true,
      };
      const client = getClient();
      const results = [
        await client.rpc("restore_admin_permission", restoreArgs),
        await client.rpc("delete_revoked_admin_user", deleteArgs),
      ];
      for (const { data, error } of results) {
        expect(error?.code).toBe(PERMISSION_DENIED);
        expect(data).toBeNull();
      }

      expect(
        unwrap(await adminClient.rpc("restore_admin_permission", restoreArgs)),
      ).toBe("target_missing");
      expect(
        unwrap(await adminClient.rpc("delete_revoked_admin_user", deleteArgs)),
      ).toBe("target_missing");
    },
  );

  it.each([
    [RESTORE, true],
    [DELETE, true],
    [DELETION_GUARD, false],
    [REVOCATION_GUARD, false],
  ])(
    "%s の属性と実行権限の付与先が、意図したとおりである",
    async (signature, allowsServiceRole) => {
      const { rows } = await db.query(
        `SELECT
         p.prosecdef AS "securityDefiner",
         p.proconfig AS config,
         p.provolatile AS volatility,
         strpos(p.prosrc, $2) > 0 AS "isStub",
         pg_get_userbyid(p.proowner)::text AS owner,
         ARRAY(
           SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END
           FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
           WHERE a.privilege_type = 'EXECUTE'
         ) AS grantees
       FROM pg_proc p
       WHERE p.oid = $1::regprocedure`,
        [signature, STUB],
      );
      const [{ owner, grantees, ...attributes }] = rows;
      expect(attributes).toEqual({
        securityDefiner: true,
        config: ['search_path=""'],
        volatility: "v",
        isStub: false,
      });
      expect(grantees.sort()).toEqual(
        (allowsServiceRole ? [owner, "service_role"] : [owner]).sort(),
      );
    },
  );

  it("service_role は取り消しの行を直接 UPDATE できず、値は変わらない", async () => {
    const target = await newUser();
    await revoke(idOf(target));
    const before = await historyOf(idOf(target));

    const { error } = await adminClient
      .from(TABLE)
      .update({
        restored_by: idOf(operator),
        restored_at: new Date().toISOString(),
      })
      .eq("user_id", idOf(target));
    expect(error).toMatchObject({
      code: PERMISSION_DENIED,
      message: `permission denied for table ${TABLE}`,
    });
    expect(await historyOf(idOf(target))).toEqual(before);
  });
});

describe("再付与の関数", () => {
  it("3つの条件に合う1行だけを閉じる", async () => {
    const target = await newUser();
    const other = await newUser();
    await revokeAndRestore(idOf(target));
    const revocationId = await revoke(idOf(target));
    await revoke(idOf(other));
    const [closed, active] = await historyOf(idOf(target));
    const othersBefore = await historyOf(idOf(other));

    expect(unwrap(await restore(idOf(target), revocationId))).toBe("restored");

    expect(await historyOf(idOf(target))).toEqual([
      closed,
      {
        ...active,
        restored_by: idOf(operator),
        restored_at: expect.any(String),
      },
    ]);
    expect(await historyOf(idOf(other))).toEqual(othersBefore);
    expect(await accountOf(idOf(target))).toEqual(PRESENT);
  });

  it("古い id、別の user_id、すでに閉じた行では stale を返し、何も変えない", async () => {
    const target = await newUser();
    const other = await newUser();
    const oldId = await revokeAndRestore(idOf(target));
    const activeId = await revoke(idOf(target));
    const closedId = await revokeAndRestore(idOf(other));
    const before = [
      await historyOf(idOf(target)),
      await historyOf(idOf(other)),
    ];

    for (const [userId, revocationId] of [
      [idOf(target), oldId],
      [idOf(target), randomUUID()],
      [idOf(other), activeId],
      [idOf(other), closedId],
    ]) {
      expect(unwrap(await restore(userId, revocationId))).toBe("stale");
    }
    expect([
      await historyOf(idOf(target)),
      await historyOf(idOf(other)),
    ]).toEqual(before);
  });

  it("存在しない対象と削除済みの対象では target_missing を返し、行を閉じない", async () => {
    // 本番適用後の確認と同じく、3つの引数すべてに存在しない UUID を渡す
    expect(
      unwrap(await restore(randomUUID(), randomUUID(), randomUUID())),
    ).toBe("target_missing");

    const target = await newUser();
    const revocationId = await revoke(idOf(target));
    expect(unwrap(await deleteUser(idOf(target), true))).toBe("deleted");
    const before = await historyOf(idOf(target));
    expect(unwrap(await restore(idOf(target), revocationId))).toBe(
      "target_missing",
    );
    expect(await historyOf(idOf(target))).toEqual(before);
  });

  it("引数のどれかが NULL ならエラーになり、何も変えない", async () => {
    const target = await newUser();
    const revocationId = await revoke(idOf(target));
    const before = await historyOf(idOf(target));
    const args = [idOf(target), revocationId, idOf(operator)];
    for (const index of args.keys()) {
      const withNull = args.map((value, i) => (i === index ? null : value));
      await expect(
        db.query(
          "SELECT public.restore_admin_permission($1, $2, $3)",
          withNull,
        ),
      ).rejects.toThrow("arguments must not be null");
    }
    expect(await historyOf(idOf(target))).toEqual(before);
  });

  it("自分自身への再付与は self を返し、行を閉じない", async () => {
    const target = await newUser();
    const revocationId = await revoke(idOf(target));
    const before = await historyOf(idOf(target));
    expect(
      unwrap(await restore(idOf(target), revocationId, idOf(target))),
    ).toBe("self");
    expect(await historyOf(idOf(target))).toEqual(before);
  });
});

describe("削除の関数", () => {
  const noHistory = async () => {};

  it.each([
    ["true で取り消し中の人", true, revoke],
    ["false で一般ユーザー", false, noHistory],
    ["false で再付与済みの人", false, revokeAndRestore],
    ["false で取り消し中の人", false, revoke],
  ])(
    "%sは、関連データの更新とアカウントの削除まで行い、取り消しの行は全列そのまま残る",
    async (_label, requireRevoked, prepare) => {
      const target = await newUser();
      await prepare(idOf(target));
      const related = await createRelatedData(idOf(target));
      const before = await historyOf(idOf(target));

      expect(unwrap(await deleteUser(idOf(target), requireRevoked))).toBe(
        "deleted",
      );

      expect(await relatedDataOf(related)).toEqual(relatedAfterDeletion());
      expect(await accountOf(idOf(target))).toEqual(ABSENT);
      expect(await historyOf(idOf(target))).toEqual(before);
    },
  );

  /** 操作しても、アカウント・関連データ・取り消しの行が変わらないことを確かめる */
  async function expectUnchanged(
    target: Account,
    operate: () => Promise<void>,
  ) {
    const related = await createRelatedData(idOf(target));
    const before = await historyOf(idOf(target));
    await operate();
    expect(await relatedDataOf(related)).toEqual(relatedTo(idOf(target)));
    expect(await accountOf(idOf(target))).toEqual(PRESENT);
    expect(await historyOf(idOf(target))).toEqual(before);
  }

  it.each([
    ["取り消し中でない人", noHistory],
    ["再付与済みの人", revokeAndRestore],
  ])(
    "true で%sは not_revoked を返し、何も変えない",
    async (_label, prepare) => {
      const target = await newUser();
      await prepare(idOf(target));
      await expectUnchanged(target, async () => {
        expect(unwrap(await deleteUser(idOf(target), true))).toBe(
          "not_revoked",
        );
      });
    },
  );

  it("自分自身は self を返し、何も変えない", async () => {
    const target = await newUser();
    await revoke(idOf(target));
    await expectUnchanged(target, async () => {
      for (const requireRevoked of [true, false]) {
        expect(
          unwrap(await deleteUser(idOf(target), requireRevoked, idOf(target))),
        ).toBe("self");
      }
    });
  });

  it("引数のどれかが NULL ならエラーになり、何も変えない", async () => {
    const target = await newUser();
    await revoke(idOf(target));
    await expectUnchanged(target, async () => {
      const args = [idOf(target), idOf(operator), true];
      for (const index of args.keys()) {
        const withNull = args.map((value, i) => (i === index ? null : value));
        await expect(
          db.query(
            "SELECT public.delete_revoked_admin_user($1, $2, $3)",
            withNull,
          ),
        ).rejects.toThrow("arguments must not be null");
      }
    });
  });

  it("実在する対象に存在しない操作者を渡すとエラーになり、何も変えない", async () => {
    const target = await newUser();
    await revoke(idOf(target));
    await expectUnchanged(target, async () => {
      for (const requireRevoked of [true, false]) {
        const { data, error } = await deleteUser(
          idOf(target),
          requireRevoked,
          randomUUID(),
        );
        expect(error?.message).toContain("operator does not exist");
        expect(data).toBeNull();
      }
    });
  });

  it("対象の有無と取り消し中かどうかを、操作者の存在より先に判定する", async () => {
    // 本番適用後の確認と同じく、対象と操作者に別々の存在しない UUID を渡す
    for (const requireRevoked of [true, false]) {
      expect(
        unwrap(await deleteUser(randomUUID(), requireRevoked, randomUUID())),
      ).toBe("target_missing");
    }
    const target = await newUser();
    expect(unwrap(await deleteUser(idOf(target), true, randomUUID()))).toBe(
      "not_revoked",
    );
    expect(await accountOf(idOf(target))).toEqual(PRESENT);
  });

  it("途中で失敗したら例外になり、それまでの更新と削除をすべて巻き戻す", async () => {
    const target = await newUser();
    await revoke(idOf(target));
    await expectUnchanged(target, async () => {
      const related = await createRelatedData(idOf(target));
      // private_users への書き込みを止めるので、短く保つ。テスト用の表は確定させない
      await inTransaction(async (client) => {
        await client.query(
          "CREATE TABLE public.race_guard_reference (user_id uuid REFERENCES public.private_users (id))",
        );
        await client.query(
          "INSERT INTO public.race_guard_reference VALUES ($1)",
          [idOf(target)],
        );
        await client.query("SAVEPOINT before_delete");
        await expect(
          client.query(
            "SELECT public.delete_revoked_admin_user($1, $2, true)",
            [idOf(target), idOf(operator)],
          ),
        ).rejects.toMatchObject({
          code: FOREIGN_KEY_VIOLATION,
          table: "race_guard_reference",
        });
        await client.query("ROLLBACK TO before_delete");

        const { rowCount } = await client.query(
          "SELECT 1 FROM auth.users WHERE id = $1",
          [idOf(target)],
        );
        expect(rowCount).toBe(1);
        expect(await relatedDataOf(related, client)).toEqual(
          relatedTo(idOf(target)),
        );
      });
    });
  });

  it("同じトランザクションの中でも、削除のあとに印は残らず、履歴のある別の人は直接消せない", async () => {
    const target = await newUser();
    const other = await newUser();
    await revoke(idOf(target));
    await revoke(idOf(other));
    await inTransaction(async (client) => {
      const deleted = await client.query(
        "SELECT public.delete_revoked_admin_user($1, $2, true) AS result",
        [idOf(target), idOf(operator)],
      );
      expect(deleted.rows).toEqual([{ result: "deleted" }]);
      const marker = await client.query(
        "SELECT current_setting($1, true) AS value",
        [MARKER],
      );
      expect(marker.rows).toEqual([{ value: "" }]);
      await expect(
        client.query("DELETE FROM auth.users WHERE id = $1", [idOf(other)]),
      ).rejects.toThrow(DELETION_REFUSED);
    });
    expect(await accountOf(idOf(other))).toEqual(PRESENT);
  });
});

const STRICTER_ISOLATION_LEVELS = ["REPEATABLE READ", "SERIALIZABLE"];
const ISOLATION_REFUSED = "transaction isolation level must be read committed";

it.each(STRICTER_ISOLATION_LEVELS)(
  "%s では2つの関数ともエラーになり、何も変えない",
  async (level) => {
    const target = await newUser();
    const revocationId = await revoke(idOf(target));
    const related = await createRelatedData(idOf(target));
    const before = await historyOf(idOf(target));
    const calls: [string, unknown[]][] = [
      [
        "SELECT public.restore_admin_permission($1, $2, $3)",
        [idOf(target), revocationId, idOf(operator)],
      ],
      [
        "SELECT public.delete_revoked_admin_user($1, $2, true)",
        [idOf(target), idOf(operator)],
      ],
    ];
    for (const [sql, args] of calls) {
      await inTransaction(async (client) => {
        await expect(client.query(sql, args)).rejects.toThrow(
          ISOLATION_REFUSED,
        );
      }, `BEGIN ISOLATION LEVEL ${level}`);
    }
    expect(await historyOf(idOf(target))).toEqual(before);
    expect(await relatedDataOf(related)).toEqual(relatedTo(idOf(target)));
    expect(await accountOf(idOf(target))).toEqual(PRESENT);
  },
);

describe("関数を通さない削除を拒否するトリガー", () => {
  it.each([
    ["取り消し中の人", revoke],
    ["再付与済みの人", revokeAndRestore],
  ])(
    "%sは、Auth の管理 API でも直接の SQL でも削除できない",
    async (_label, prepare) => {
      const target = await newUser();
      await prepare(idOf(target));

      const { error } = await adminClient.auth.admin.deleteUser(idOf(target));
      expect(error).toMatchObject({ status: 500, code: "unexpected_failure" });
      await expect(
        db.query("DELETE FROM auth.users WHERE id = $1", [idOf(target)]),
      ).rejects.toThrow(DELETION_REFUSED);
      expect(await accountOf(idOf(target))).toEqual(PRESENT);
    },
  );

  it("別の人の ID を印に置いても拒否される", async () => {
    const target = await newUser();
    await revoke(idOf(target));
    await inTransaction(async (client) => {
      await client.query("SELECT set_config($1, $2, true)", [
        MARKER,
        idOf(operator),
      ]);
      await expect(
        client.query("DELETE FROM auth.users WHERE id = $1", [idOf(target)]),
      ).rejects.toThrow(DELETION_REFUSED);
    });
    expect(await accountOf(idOf(target))).toEqual(PRESENT);
  });

  describe.each(STRICTER_ISOLATION_LEVELS)("%s", (level) => {
    const begin = `BEGIN ISOLATION LEVEL ${level}`;

    it.each([
      ["履歴のない人", async () => {}],
      ["取り消し中の人", revoke],
      ["再付与済みの人", revokeAndRestore],
    ])("%sは、印の有無にかかわらず削除できない", async (_label, prepare) => {
      const target = idOf(await newUser());
      await prepare(target);
      for (const marker of ["", target]) {
        await inTransaction(async (client) => {
          await client.query("SELECT set_config($1, $2, true)", [
            MARKER,
            marker,
          ]);
          await expect(
            client.query("DELETE FROM auth.users WHERE id = $1", [target]),
          ).rejects.toThrow(ISOLATION_REFUSED);
        }, begin);
      }
      expect(await accountOf(target)).toEqual(PRESENT);
    });

    it("履歴が付く前のスナップショットを持つトランザクションからも削除できない", async () => {
      const target = idOf(await newUser());
      const countHistory = async (client: Client) =>
        (
          await client.query(
            "SELECT 1 FROM public.admin_permission_revocations WHERE user_id = $1",
            [target],
          )
        ).rowCount;
      await inTransaction(async (client) => {
        expect(await countHistory(client)).toBe(0);
        await revoke(target);
        // 確定した履歴が、このトランザクションからは見えない
        expect(await countHistory(db)).toBe(1);
        expect(await countHistory(client)).toBe(0);
        await expect(
          client.query("DELETE FROM auth.users WHERE id = $1", [target]),
        ).rejects.toThrow(ISOLATION_REFUSED);
      }, begin);
      expect(await accountOf(target)).toEqual(PRESENT);
    });
  });

  it("read committed では、履歴のない人を直接の SQL で今までどおり削除できる", async () => {
    const target = idOf(await newUser());
    const client = await connectLocalDatabase();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const { rowCount } = await client.query(
        "DELETE FROM auth.users WHERE id = $1",
        [target],
      );
      expect(rowCount).toBe(1);
      await client.query("COMMIT");
    } finally {
      await client.end();
    }
    expect((await accountOf(target)).auth).toBe(false);
    await cleanupTestUser(target);
  });

  it("履歴のない人は、Auth の管理 API で今までどおり削除できる", async () => {
    const target = await newUser();
    const { error } = await adminClient.auth.admin.deleteUser(idOf(target));
    expect(error).toBeNull();
    expect((await accountOf(idOf(target))).auth).toBe(false);
    // Auth の管理 API はプロフィールを消さない
    await cleanupTestUser(idOf(target));
  });

  it("履歴のない人が承認者のときは、今までどおり外部キーで失敗し、関連データは変わらない", async () => {
    const target = await newUser();
    const related = await createRelatedData(idOf(target));
    const { error } = await adminClient.auth.admin.deleteUser(idOf(target));
    expect(error).not.toBeNull();
    await expect(
      db.query("DELETE FROM auth.users WHERE id = $1", [idOf(target)]),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
    expect(await relatedDataOf(related)).toEqual(relatedTo(idOf(target)));
    expect(await accountOf(idOf(target))).toEqual(PRESENT);
  });
});

describe("取り消しの追加を検査するトリガー", () => {
  const insert = (userId: string) =>
    adminClient
      .from(TABLE)
      .insert({ user_id: userId, revoked_by: idOf(operator) });

  it("service_role は、実在する人を取り消せる", async () => {
    const target = idOf(await newUser());
    expect((await insert(target)).error).toBeNull();
    expect(await historyOf(target)).toMatchObject([
      { user_id: target, revoked_by: idOf(operator), restored_at: null },
    ]);
  });

  it("存在しない人の取り消しは拒否する", async () => {
    const missing = randomUUID();
    expect((await insert(missing)).error?.message).toBe(TARGET_MISSING);
    expect(await historyOf(missing)).toEqual([]);
  });

  it("削除済みの人の履歴は残り、新しい取り消しは拒否する", async () => {
    const target = idOf(await newUser());
    await revokeAndRestore(target);
    const before = await historyOf(target);
    expect(unwrap(await deleteUser(target, false))).toBe("deleted");
    expect((await insert(target)).error?.message).toBe(TARGET_MISSING);
    expect(await historyOf(target)).toEqual(before);
    expect(before).toHaveLength(1);
  });

  it.each(STRICTER_ISOLATION_LEVELS)(
    "%s では、実在する人の取り消しも拒否する",
    async (level) => {
      const target = idOf(await newUser());
      await inTransaction(async (client) => {
        await expect(
          client.query(
            "INSERT INTO public.admin_permission_revocations (user_id, revoked_by) VALUES ($1, $2)",
            [target, idOf(operator)],
          ),
        ).rejects.toThrow(ISOLATION_REFUSED);
      }, `BEGIN ISOLATION LEVEL ${level}`);
      expect(await historyOf(target)).toEqual([]);
    },
  );
});

describe("競合", () => {
  type Query = [sql: string, args: unknown[]];

  const restoreQuery = (userId: string, revocationId: string): Query => [
    "SELECT public.restore_admin_permission($1, $2, $3) AS result",
    [userId, revocationId, idOf(operator)],
  ];
  const deleteQuery = (userId: string): Query => [
    "SELECT public.delete_revoked_admin_user($1, $2, true) AS result",
    [userId, idOf(operator)],
  ];

  /** 後の操作。待ちの確認を、その操作を実行している接続に限るため、接続の pid も調べられる */
  type Second<T> = {
    findPid: () => Promise<number | undefined>;
    result: Promise<T>;
  };

  /** 後の操作を実行している接続自身が、firstPid の接続のロックを待つまで待つ */
  async function waitUntilBlocked(
    findSecondPid: Second<unknown>["findPid"],
    firstPid: number,
  ) {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const secondPid = await findSecondPid();
      if (secondPid !== undefined) {
        const { rows } = await db.query<{ blocked: boolean }>(
          "SELECT $1 = ANY (pg_blocking_pids($2)) AS blocked",
          [firstPid, secondPid],
        );
        if (rows[0].blocked) return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("後の操作が、先の操作を待っていません");
  }

  /**
   * 先の操作をトランザクションの中で止め、後の操作がそれを待ってから、先の操作を終える。
   * 後の操作の結果を返す。
   */
  async function runWhileBlocked<T>(
    [sql, args]: Query,
    firstResult: string | undefined,
    finish: "COMMIT" | "ROLLBACK",
    startSecond: () => Promise<Second<T>>,
  ): Promise<T> {
    const first = await connectLocalDatabase();
    try {
      const firstPid = await backendPidOf(first);
      await first.query("BEGIN");
      const result = await first.query(sql, args);
      expect(result.rows[0]?.result).toBe(firstResult);
      expect(result.rowCount).toBe(1);

      const second = await startSecond();
      // 待ちの確認で失敗したときに、未処理の拒否として落とさない
      second.result.catch(() => {});
      await waitUntilBlocked(second.findPid, firstPid);
      await first.query(finish);
      return await second.result;
    } finally {
      await first.end();
    }
  }

  async function backendPidOf(client: Client): Promise<number> {
    const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
    return rows[0].pid;
  }

  async function startQuery([sql, args]: Query): Promise<Second<string>> {
    const client = await connectLocalDatabase();
    const pid = await backendPidOf(client);
    return {
      findPid: async () => pid,
      result: client
        .query(sql, args)
        .then(({ rows }) => rows[0].result)
        .finally(() => client.end()),
    };
  }

  /**
   * Auth の管理 API で削除する。Auth の接続の pid は直接は分からないので、
   * 対象者の auth.users の行に行ロックを取りにいっている Auth の接続を探す。
   * 対象者はテストごとに作るので、この行を触る Auth の接続はこの削除だけになる。
   */
  async function startAuthDeletion(userId: string) {
    return {
      findPid: async () => {
        const { rows } = await db.query<{ pid: number }>(
          `SELECT l.pid
           FROM pg_locks l
           JOIN pg_stat_activity a ON a.pid = l.pid AND a.usename = 'supabase_auth_admin'
           JOIN auth.users u ON u.ctid = format('(%s,%s)', l.page, l.tuple)::tid
           WHERE l.locktype = 'tuple' AND l.relation = 'auth.users'::regclass AND u.id = $1`,
          [userId],
        );
        return rows[0]?.pid;
      },
      result: adminClient.auth.admin.deleteUser(userId),
    };
  }

  let target: string;
  let revocationId: string;

  beforeEach(async () => {
    target = idOf(await newUser());
    revocationId = await revoke(target);
  });

  it("再付与が先なら、削除は待ったあと not_revoked になり、アカウントは残る", async () => {
    expect(
      await runWhileBlocked(
        restoreQuery(target, revocationId),
        "restored",
        "COMMIT",
        () => startQuery(deleteQuery(target)),
      ),
    ).toBe("not_revoked");
    expect(await accountOf(target)).toEqual(PRESENT);
  });

  it("削除が先なら、再付与は待ったあと target_missing になり、取り消しの行は閉じない", async () => {
    const before = await historyOf(target);
    expect(
      await runWhileBlocked(deleteQuery(target), "deleted", "COMMIT", () =>
        startQuery(restoreQuery(target, revocationId)),
      ),
    ).toBe("target_missing");
    expect(await historyOf(target)).toEqual(before);
    expect(await accountOf(target)).toEqual(ABSENT);
  });

  it("削除が先なら、あとの削除は待ったあと target_missing になる", async () => {
    expect(
      await runWhileBlocked(deleteQuery(target), "deleted", "COMMIT", () =>
        startQuery(deleteQuery(target)),
      ),
    ).toBe("target_missing");
  });

  it("再付与が先なら、あとの再付与は待ったあと stale になり、先の再付与で閉じたまま変わらない", async () => {
    const another = idOf(await newUser());
    expect(
      await runWhileBlocked(
        restoreQuery(target, revocationId),
        "restored",
        "COMMIT",
        () =>
          startQuery([
            "SELECT public.restore_admin_permission($1, $2, $3) AS result",
            [target, revocationId, another],
          ]),
      ),
    ).toBe("stale");
    expect(await historyOf(target)).toMatchObject([
      { restored_by: idOf(operator), restored_at: expect.any(String) },
    ]);
  });

  it("削除が先で巻き戻したら、再付与は restored になり、アカウントは残る", async () => {
    expect(
      await runWhileBlocked(deleteQuery(target), "deleted", "ROLLBACK", () =>
        startQuery(restoreQuery(target, revocationId)),
      ),
    ).toBe("restored");
    expect(await accountOf(target)).toEqual(PRESENT);
  });

  it("再付与が先なら、Auth の管理 API からの削除は待ったあとエラーになり、アカウントは残る", async () => {
    const { error } = await runWhileBlocked(
      restoreQuery(target, revocationId),
      "restored",
      "COMMIT",
      () => startAuthDeletion(target),
    );
    expect(error).toMatchObject({ status: 500, code: "unexpected_failure" });
    expect(await accountOf(target)).toEqual(PRESENT);
  });

  it("直接の SQL による再付与が先でも、削除は待ったあと not_revoked になり、アカウントは残る", async () => {
    expect(
      await runWhileBlocked(
        [
          "UPDATE public.admin_permission_revocations SET restored_by = $2, restored_at = now() WHERE id = $1",
          [revocationId, idOf(operator)],
        ],
        undefined,
        "COMMIT",
        () => startQuery(deleteQuery(target)),
      ),
    ).toBe("not_revoked");
    expect(await accountOf(target)).toEqual(PRESENT);
  });

  describe("取り消しの追加と削除", () => {
    // 外側の対象者と違い、まだ取り消しの履歴がない
    let fresh: string;
    beforeEach(async () => {
      fresh = idOf(await newUser());
    });

    const revokeQuery = (userId: string): Query => [
      "INSERT INTO public.admin_permission_revocations (user_id, revoked_by) VALUES ($1, $2) RETURNING 'revoked' AS result",
      [userId, idOf(operator)],
    ];
    const directDeleteQuery = (userId: string): Query => [
      "DELETE FROM auth.users WHERE id = $1 RETURNING 'deleted' AS result",
      [userId],
    ];
    const deleteOrdinaryQuery = (userId: string): Query => [
      "SELECT public.delete_revoked_admin_user($1, $2, false) AS result",
      [userId, idOf(operator)],
    ];

    it("取り消しが先なら、直接の SQL の削除は待ったあと拒否され、アカウントは残る", async () => {
      await expect(
        runWhileBlocked(revokeQuery(fresh), "revoked", "COMMIT", () =>
          startQuery(directDeleteQuery(fresh)),
        ),
      ).rejects.toThrow(DELETION_REFUSED);
      expect(await accountOf(fresh)).toEqual(PRESENT);
      expect(await historyOf(fresh)).toHaveLength(1);
    });

    it("取り消しが先なら、Auth の管理 API からの削除は待ったあと拒否され、アカウントは残る", async () => {
      const { error } = await runWhileBlocked(
        revokeQuery(fresh),
        "revoked",
        "COMMIT",
        () => startAuthDeletion(fresh),
      );
      expect(error).toMatchObject({ status: 500, code: "unexpected_failure" });
      expect(await accountOf(fresh)).toEqual(PRESENT);
      expect(await historyOf(fresh)).toHaveLength(1);
    });

    it("取り消しが先なら、削除関数は待ったあと取り消し中の人として削除し、履歴は残る", async () => {
      expect(
        await runWhileBlocked(revokeQuery(fresh), "revoked", "COMMIT", () =>
          startQuery(deleteQuery(fresh)),
        ),
      ).toBe("deleted");
      expect(await accountOf(fresh)).toEqual(ABSENT);
      expect(await historyOf(fresh)).toHaveLength(1);
    });

    it("取り消しが先で巻き戻したら、直接の SQL の削除は待ったあと成功する", async () => {
      expect(
        await runWhileBlocked(revokeQuery(fresh), "revoked", "ROLLBACK", () =>
          startQuery(directDeleteQuery(fresh)),
        ),
      ).toBe("deleted");
      expect((await accountOf(fresh)).auth).toBe(false);
      expect(await historyOf(fresh)).toEqual([]);
      await cleanupTestUser(fresh);
    });

    it.each([
      ["直接の SQL の削除", directDeleteQuery],
      ["削除関数", deleteOrdinaryQuery],
    ])(
      "%sが先なら、取り消しの追加は待ったあと拒否され、履歴は残らない",
      async (_label, queryFor) => {
        await expect(
          runWhileBlocked(queryFor(fresh), "deleted", "COMMIT", () =>
            startQuery(revokeQuery(fresh)),
          ),
        ).rejects.toThrow(TARGET_MISSING);
        expect((await accountOf(fresh)).auth).toBe(false);
        expect(await historyOf(fresh)).toEqual([]);
        await cleanupTestUser(fresh);
      },
    );

    it("削除が先で巻き戻したら、取り消しの追加は待ったあと成功する", async () => {
      expect(
        await runWhileBlocked(
          directDeleteQuery(fresh),
          "deleted",
          "ROLLBACK",
          () => startQuery(revokeQuery(fresh)),
        ),
      ).toBe("revoked");
      expect(await accountOf(fresh)).toEqual(PRESENT);
      expect(await historyOf(fresh)).toHaveLength(1);
    });

    it("取り消しどうしでは、後の追加は待ったあと重複として拒否される", async () => {
      await expect(
        runWhileBlocked(revokeQuery(fresh), "revoked", "COMMIT", () =>
          startQuery(revokeQuery(fresh)),
        ),
      ).rejects.toMatchObject({ code: "23505" });
      expect(await historyOf(fresh)).toHaveLength(1);
    });

    it("再付与が先なら、新しい取り消しの追加は待ったあと成功する", async () => {
      expect(
        await runWhileBlocked(
          restoreQuery(target, revocationId),
          "restored",
          "COMMIT",
          () => startQuery(revokeQuery(target)),
        ),
      ).toBe("revoked");
      expect(await historyOf(target)).toHaveLength(2);
    });
  });
});

describe("Auth の関連行", () => {
  // Auth 自身の操作の記録で、消した方法によって書かれ方が違う
  const EXCLUDED = "auth.audit_log_entries";

  /**
   * auth スキーマのうち、auth.users を外部キーでたどれる表（連鎖を含む）と、user_id 列を持つ表から、
   * 対象者につながる行の数を表ごとに数えるための条件を作る。
   * 参照元の行が消えたあとでも数えられるよう、つながる行の主キーを先に控える。
   */
  async function captureAuthRows(userId: string) {
    const { rows: foreignKeys } = await db.query<{
      child: string;
      child_column: string;
      parent: string;
      parent_column: string;
    }>(
      `SELECT c.conrelid::regclass::text AS child, ca.attname AS child_column,
              c.confrelid::regclass::text AS parent, pa.attname AS parent_column
       FROM pg_constraint c
       JOIN pg_class child ON child.oid = c.conrelid AND child.relnamespace = 'auth'::regnamespace
       JOIN pg_class parent ON parent.oid = c.confrelid AND parent.relnamespace = 'auth'::regnamespace
       JOIN pg_attribute ca ON ca.attrelid = c.conrelid AND ca.attnum = c.conkey[1]
       JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = c.confkey[1]
       WHERE c.contype = 'f' AND cardinality(c.conkey) = 1`,
    );
    const { rows: userIdTables } = await db.query<{ name: string }>(
      `SELECT c.oid::regclass::text AS name
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid AND c.relnamespace = 'auth'::regnamespace AND c.relkind IN ('r', 'p')
       WHERE a.attname = 'user_id' AND NOT a.attisdropped`,
    );

    // 表ごとの、対象者につながる行（全列）
    const linked = new Map<string, Record<string, unknown>[]>();
    const add = async (table: string, column: string, values: unknown[]) => {
      const { rows } = await db.query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(t) AS row FROM ${table} t WHERE t."${column}"::text = ANY ($1::text[])`,
        [values.map(String)],
      );
      const known = linked.get(table) ?? [];
      const keys = new Set(known.map((row) => JSON.stringify(row)));
      const added = rows
        .map(({ row }) => row)
        .filter((row) => !keys.has(JSON.stringify(row)));
      linked.set(table, [...known, ...added]);
      return added.length > 0;
    };
    await add("auth.users", "id", [userId]);
    for (const { name } of userIdTables) await add(name, "user_id", [userId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const key of foreignKeys) {
        const parents = linked.get(key.parent);
        if (!parents) continue;
        const values = parents.map((row) => row[key.parent_column]);
        if (await add(key.child, key.child_column, values)) changed = true;
      }
    }
    linked.delete(EXCLUDED);
    return linked;
  }

  const countRows = (linked: Map<string, unknown[]>) =>
    Object.fromEntries(
      [...linked].map(([table, rows]) => [table, rows.length]).sort(),
    );

  /** 控えた行のうち残っている行と、user_id で今も見つかる行の数 */
  async function countRemaining(
    userId: string,
    before: Map<string, Record<string, unknown>[]>,
  ) {
    const now = countRows(await captureAuthRows(userId));
    const remaining: Record<string, number> = {};
    for (const [table, rows] of before) {
      const { rows: primaryKey } = await db.query<{ attname: string }>(
        `SELECT a.attname FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
         WHERE i.indrelid = $1::regclass AND i.indisprimary`,
        [table],
      );
      expect(primaryKey.length).toBeGreaterThan(0);
      let kept = 0;
      for (const row of rows) {
        const conditions = primaryKey.map(
          ({ attname }, i) => `t."${attname}"::text = $${i + 1}`,
        );
        const { rowCount } = await db.query(
          `SELECT 1 FROM ${table} t WHERE ${conditions.join(" AND ")}`,
          primaryKey.map(({ attname }) => String(row[attname])),
        );
        kept += rowCount ?? 0;
      }
      remaining[table] = Math.max(kept, now[table] ?? 0);
    }
    return remaining;
  }

  it("削除関数で消しても、Auth の管理 API で消したときと同じ行だけが残る", async () => {
    const byApi = await newUser();
    const byFunction = await newUser();
    const apiBefore = await captureAuthRows(idOf(byApi));
    const functionBefore = await captureAuthRows(idOf(byFunction));

    // 2人は同じ状態で、セッションと identity がある
    expect(countRows(functionBefore)).toEqual(countRows(apiBefore));
    expect(countRows(functionBefore)).toMatchObject({
      "auth.users": 1,
      "auth.identities": 1,
      "auth.sessions": 1,
      "auth.refresh_tokens": 1,
    });

    const { error } = await adminClient.auth.admin.deleteUser(idOf(byApi));
    expect(error).toBeNull();
    expect(unwrap(await deleteUser(idOf(byFunction), false))).toBe("deleted");

    const apiRemaining = await countRemaining(idOf(byApi), apiBefore);
    expect(await countRemaining(idOf(byFunction), functionBefore)).toEqual(
      apiRemaining,
    );
    expect(Object.values(apiRemaining).every((count) => count === 0)).toBe(
      true,
    );
    // Auth の管理 API はプロフィールを消さない
    await cleanupTestUser(idOf(byApi));
  });
});
