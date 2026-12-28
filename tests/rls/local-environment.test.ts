import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { Client } from "pg";
import {
  adminClient,
  assertSameEnvironment,
  connectLocalDatabase,
} from "./utils";

// テストデータを書く前の接続先の検査。ローカル以外には、接続も書き込みもしないこと。

const API_REFUSED = "ローカル以外の Supabase API には接続しません";
const DATABASE_REFUSED = "ローカル以外のデータベースには接続しません";

const originalEnv = { ...process.env };
let connect: ReturnType<typeof spyOnConnect>;
let from: ReturnType<typeof spyOnFrom>;
const spyOnConnect = () => jest.spyOn(Client.prototype, "connect");
const spyOnFrom = () => jest.spyOn(adminClient, "from");

function setEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  connect = spyOnConnect();
  from = spyOnFrom();
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const name of ["NEXT_PUBLIC_SUPABASE_URL", "DATABASE_URL", "PGHOST"]) {
    setEnv(name, originalEnv[name]);
  }
});

async function expectRefused(message: string) {
  await expect(connectLocalDatabase()).rejects.toThrow(message);
  expect(connect).not.toHaveBeenCalled();
  expect(from).not.toHaveBeenCalled();
}

describe("Supabase API の接続先", () => {
  it.each([
    ["未設定", undefined],
    ["空", ""],
    ["外部のホスト", "https://remote.example"],
    ["localhost で始まる外部のホスト", "https://localhost.remote.example"],
    [
      "ユーザー名が localhost の外部のホスト",
      "https://localhost@remote.example",
    ],
  ])("%s なら、DB がローカルでも接続せずに止まる", async (_label, url) => {
    setEnv("NEXT_PUBLIC_SUPABASE_URL", url);
    await expectRefused(API_REFUSED);
  });
});

describe("DB の接続先", () => {
  it("未設定なら、接続せずに止まる", async () => {
    setEnv("DATABASE_URL", undefined);
    await expectRefused("DATABASE_URL が必要です");
  });

  it.each([
    [
      "外部のホスト",
      "postgresql://u:p@remote.example:5432/postgres",
      undefined,
    ],
    [
      "クエリの host が外部",
      "postgresql://u:p@localhost:54322/postgres?host=remote.example",
      undefined,
    ],
    [
      "クエリの host が外部のソケット",
      "postgresql://u:p@localhost:54322/postgres?host=/remote/socket",
      undefined,
    ],
    [
      "URL にホストがなく PGHOST が外部",
      "postgresql:///postgres",
      "remote.example",
    ],
  ])("%s なら、接続せずに止まる", async (_label, url, pgHost) => {
    setEnv("DATABASE_URL", url);
    setEnv("PGHOST", pgHost);
    await expectRefused(DATABASE_REFUSED);
  });

  it("URL のホストが優先されるときは、PGHOST が外部でもローカルにつながる", async () => {
    setEnv("PGHOST", "remote.example");
    const client = await connectLocalDatabase();
    try {
      expect(client.host).toBe(
        new URL(originalEnv.DATABASE_URL ?? "").hostname,
      );
    } finally {
      await client.end();
    }
  });
});

describe("API と DB の食い違い", () => {
  it("API のグッジョブが DB になければ、別の環境として止まる", async () => {
    const query = jest.fn(async () => ({ rowCount: 0 }));
    await expect(
      assertSameEnvironment({ query } as unknown as Client),
    ).rejects.toThrow("別の環境を指しています");
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("別の環境だと分かったら、つないだ DB を閉じて止まる", async () => {
    const end = jest.spyOn(Client.prototype, "end");
    jest
      .spyOn(Client.prototype, "query")
      .mockImplementation((async () => ({ rowCount: 0 })) as never);
    await expect(connectLocalDatabase()).rejects.toThrow(
      "別の環境を指しています",
    );
    expect(end).toHaveBeenCalledTimes(1);
  });
});
