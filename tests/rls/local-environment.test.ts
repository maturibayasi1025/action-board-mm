import {
  type AddressInfo,
  type Server,
  connect as connectSocket,
  createServer,
} from "node:net";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { Client } from "pg";
import { adminClient, connectLocalDatabase, readLocalStack } from "./utils";

// テストデータを書く前の接続先の検査。このリポジトリのローカル Supabase 以外には、
// 接続も書き込みもしないこと。

const API_REFUSED = "ローカル以外の Supabase API には接続しません";
const DATABASE_REFUSED = "ローカル以外のデータベースには接続しません";
const API_MISMATCH =
  "Supabase API の接続先が、このリポジトリのローカル Supabase と違います";
const DATABASE_MISMATCH =
  "DATABASE_URL の接続先が、このリポジトリのローカル Supabase と違います";
const UNCONFIRMED = "ローカル Supabase の接続先を確かめられません";

const originalEnv = { ...process.env };
const originalApiUrl = originalEnv.NEXT_PUBLIC_SUPABASE_URL ?? "";
const originalDatabaseUrl = originalEnv.DATABASE_URL ?? "";
const spyOnConnect = () => jest.spyOn(Client.prototype, "connect");
const spyOnFrom = () => jest.spyOn(adminClient, "from");
let connect: ReturnType<typeof spyOnConnect>;
let from: ReturnType<typeof spyOnFrom>;
let proxies: Server[] = [];

function setEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** URL の一部だけを変える */
function withUrl(url: string, change: (parsed: URL) => void): string {
  const parsed = new URL(url);
  change(parsed);
  return parsed.toString();
}

/** 同じ中身を別のポートで見せる。複製した環境の代わりに使う */
async function startProxy(target: string): Promise<string> {
  const { port } = new URL(target);
  const server = createServer((socket) => {
    const upstream = connectSocket(Number(port), "127.0.0.1");
    socket.pipe(upstream).pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  proxies.push(server);
  const { port: proxyPort } = server.address() as AddressInfo;
  return withUrl(target, (parsed) => {
    parsed.hostname = "127.0.0.1";
    parsed.port = String(proxyPort);
  });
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
  for (const proxy of proxies) proxy.close();
  proxies = [];
});

async function expectRefused(
  message: string,
  readStack?: Parameters<typeof connectLocalDatabase>[0],
) {
  await expect(connectLocalDatabase(readStack)).rejects.toThrow(message);
  expect(connect).not.toHaveBeenCalled();
  expect(from).not.toHaveBeenCalled();
}

describe("ローカル以外の Supabase API", () => {
  it.each([
    ["未設定", undefined],
    ["空", ""],
    ["外部のホスト", "https://remote.example"],
    ["外部の IPv6", "http://[2001:db8::1]:54321"],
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

describe("ローカル以外の DB", () => {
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
    ["外部の IPv6", "postgresql://u:p@[2001:db8::1]:54322/postgres", undefined],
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
});

describe("データは同じで、接続先だけが違うローカル環境", () => {
  it("API が違えば、DB につながずに止まる", async () => {
    const proxied = await startProxy(originalApiUrl);
    const readMissions = async (base: string) => {
      const response = await fetch(
        new URL("/rest/v1/missions?select=id,created_at&order=id", base),
        {
          headers: { apikey: originalEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "" },
        },
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await readMissions(proxied)).toEqual(
      await readMissions(originalApiUrl),
    );

    setEnv("NEXT_PUBLIC_SUPABASE_URL", proxied);
    await expectRefused(API_MISMATCH);
  });

  it("DB のポートが違えば、つながずに止まる", async () => {
    const proxied = await startProxy(originalDatabaseUrl);
    const readMissions = async (connectionString: string) => {
      const client = new Client({ connectionString });
      await client.connect();
      try {
        const sql = "SELECT id, created_at FROM public.missions ORDER BY id";
        return (await client.query(sql)).rows;
      } finally {
        await client.end();
      }
    };
    expect(await readMissions(proxied)).toEqual(
      await readMissions(originalDatabaseUrl),
    );
    connect.mockClear();

    setEnv("DATABASE_URL", proxied);
    await expectRefused(DATABASE_MISMATCH);
  });

  it("DB の名前が違えば、つながずに止まる", async () => {
    setEnv(
      "DATABASE_URL",
      withUrl(originalDatabaseUrl, (url) => {
        url.pathname = "/another";
      }),
    );
    await expectRefused(DATABASE_MISMATCH);
  });
});

describe("ローカル Supabase の接続先を確かめられないとき", () => {
  it.each([
    ["supabase コマンドがない", "no-such-supabase-command"],
    ["コマンドの出力から接続先を読めない", "echo"],
  ])("%s なら、つながずに止まる", async (_label, command) => {
    await expectRefused(UNCONFIRMED, () => readLocalStack(command));
  });
});

describe("正しいローカル環境", () => {
  it.each(["localhost", "127.0.0.1"])("%s で実際につながる", async (host) => {
    setEnv(
      "NEXT_PUBLIC_SUPABASE_URL",
      withUrl(originalApiUrl, (url) => {
        url.hostname = host;
      }),
    );
    setEnv(
      "DATABASE_URL",
      withUrl(originalDatabaseUrl, (url) => {
        url.hostname = host;
      }),
    );
    const client = await connectLocalDatabase();
    try {
      expect(client.host).toBe(host);
      const { rows } = await client.query("SELECT 1 AS value");
      expect(rows).toEqual([{ value: 1 }]);
    } finally {
      await client.end();
    }
  });

  // IPv6 のループバックを使えない環境でも走るよう、つなぐ直前までを確かめる
  it.each([
    ["localhost", "localhost", ""],
    ["127.0.0.1", "127.0.0.1", ""],
    ["::1", "[::1]", ""],
    ["::1", "localhost", "?host=::1"],
    ["::1", "localhost", "?host=[::1]"],
  ])(
    "%s につなぐ（URL のホストが %s、クエリが「%s」）",
    async (expected, host, query) => {
      connect.mockImplementation((async () => {}) as never);
      setEnv(
        "NEXT_PUBLIC_SUPABASE_URL",
        withUrl(originalApiUrl, (url) => {
          url.hostname = host;
        }),
      );
      setEnv(
        "DATABASE_URL",
        `${withUrl(originalDatabaseUrl, (url) => {
          url.hostname = host;
        })}${query}`,
      );
      expect((await connectLocalDatabase()).host).toBe(expected);
      expect(connect).toHaveBeenCalledTimes(1);
    },
  );

  it("URL のホストが優先されるときは、PGHOST が外部でもローカルにつながる", async () => {
    setEnv("PGHOST", "remote.example");
    const client = await connectLocalDatabase();
    try {
      expect(["localhost", "127.0.0.1", "::1"]).toContain(client.host);
    } finally {
      await client.end();
    }
  });
});
