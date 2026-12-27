import type { createClient, createServiceClient } from "@/lib/supabase/server";
import { createFakePostgrest } from "../survey/fake-postgrest";

type FakeUser = { id: string; email?: string };
type FakeError = { message: string; code?: string; status?: number };

/** 管理者権限の判定と操作が使う範囲だけの Supabase。値はテストの途中で書き換えてよい */
export type FakeAdminState = {
  /** ログイン中のユーザー */
  currentUser: FakeUser | null;
  /** Auth に登録されているユーザー */
  authUsers: FakeUser[];
  revocations: {
    id?: string;
    user_id: string;
    restored_at: string | null;
    [key: string]: unknown;
  }[];
  profiles: { id: string; name: string }[];
  /** 1回の問い合わせで返る行数の上限 */
  maxRows?: number;
  /** テーブルへの問い合わせをすべて失敗させる */
  dbError: FakeError | null;
  /** Auth 管理 API をすべて失敗させる */
  authError: FakeError | null;
};

export function newFakeAdminState(
  overrides: Partial<FakeAdminState> = {},
): FakeAdminState {
  return {
    currentUser: null,
    authUsers: [],
    revocations: [],
    profiles: [],
    dbError: null,
    authError: null,
    ...overrides,
  };
}

/** どんな問い合わせを組み立てても、最後に error を返す */
function failingQuery(error: FakeError): unknown {
  return new Proxy(
    {},
    {
      get: (_target, key) =>
        key === "then"
          ? (resolve: (value: unknown) => void) =>
              resolve({ data: null, error })
          : () => failingQuery(error),
    },
  );
}

export function fakeSessionClient(state: FakeAdminState) {
  return {
    auth: {
      getUser: async () => ({ data: { user: state.currentUser }, error: null }),
    },
  } as unknown as Awaited<ReturnType<typeof createClient>>;
}

export function fakeServiceClient(state: FakeAdminState) {
  const db = createFakePostgrest(
    {
      admin_permission_revocations: state.revocations,
      public_user_profiles: state.profiles,
    },
    { maxRows: state.maxRows },
  );
  return {
    from: (table: string) =>
      state.dbError ? failingQuery(state.dbError) : db.from(table as never),
    rpc: async (name: string, args: Record<string, unknown>) => {
      // PostgREST は、名前と引数名の組が一致する関数がないと失敗する
      if (
        name !== "get_user_by_email" ||
        Object.keys(args).join() !== "user_email"
      ) {
        return {
          data: null,
          error: {
            code: "PGRST202",
            message: `Could not find the function ${name}`,
          },
        };
      }
      return state.dbError
        ? { data: null, error: state.dbError }
        : {
            data: state.authUsers.filter(
              (user) => user.email === args.user_email,
            ),
            error: null,
          };
    },
    auth: {
      admin: {
        getUserById: async (id: string) => {
          if (state.authError) {
            return { data: { user: null }, error: state.authError };
          }
          // 本物のライブラリも、小文字の uuid でないと問い合わせずに例外を投げる
          if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
            throw new Error("Expected parameter to be UUID but is not");
          }
          const user = state.authUsers.find((candidate) => candidate.id === id);
          return user
            ? { data: { user }, error: null }
            : {
                data: { user: null },
                error: {
                  message: "User not found",
                  code: "user_not_found",
                  status: 404,
                },
              };
        },
      },
    },
  } as unknown as Awaited<ReturnType<typeof createServiceClient>>;
}
