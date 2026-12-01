/**
 * @jest-environment node
 *
 * Supabase と同じ配置で期限後 RPC を呼ぶ。
 * pgcrypto は extensions のみ。呼び出し側の search_path は public。
 */
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

const ROOT = path.resolve(__dirname, "../..");
const DB_NAME = "survey_late_digest";
const FIX_MIGRATION = "20261201120000_qualify_late_survey_digest.sql";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";
const SURVEY_ID = "33333333-3333-4333-8333-333333333333";
const OPEN_SURVEY_ID = "66666666-6666-4666-8666-666666666666";
const QUESTION_ID = "44444444-4444-4444-8444-444444444444";
const GRANT_ID = "55555555-5555-4555-8555-555555555555";
const TOKEN = "fixture-grant-token";
const ANSWER = "fixture-answer";

const DIGEST_ERROR = "function digest(bytea, unknown) does not exist";

type SurveyKind = "award" | "enps";

const SOURCE: Record<
  SurveyKind,
  { file: string; fn: string; responses: string; grants: string }
> = {
  award: {
    file: "20260521120000_add_award_user_select.sql",
    fn: "replace_award_responses",
    responses: "award_responses",
    grants: "award_late_submission_grants",
  },
  enps: {
    file: "20260407120000_survey_late_submission_grants.sql",
    fn: "replace_enps_responses",
    responses: "enps_responses",
    grants: "enps_late_submission_grants",
  },
};

function adminUrl(): string {
  const url =
    process.env.SURVEY_LATE_TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL または SURVEY_LATE_TEST_DATABASE_URL が必要です。接続先のポートは推測しません。",
    );
  }
  const host = new URL(url).hostname;
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") {
    throw new Error(`refusing non-local database host: ${host}`);
  }
  return url;
}

function databaseUrl(
  database: string,
  user?: string,
  password?: string,
): string {
  const parsed = new URL(adminUrl());
  if (user) {
    parsed.username = user;
  }
  if (password) {
    parsed.password = password;
  }
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`unsafe identifier: ${name}`);
  }
  return name;
}

function splitSql(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let i = 0;
  let dollar: string | null = null;
  while (i < sql.length) {
    if (!dollar && sql.startsWith("--", i)) {
      const newline = sql.indexOf("\n", i);
      i = newline === -1 ? sql.length : newline + 1;
      continue;
    }
    if (sql[i] === "$") {
      const tag = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (tag) {
        if (dollar === null) {
          dollar = tag[0];
        } else if (dollar === tag[0]) {
          dollar = null;
        }
        current += tag[0];
        i += tag[0].length;
        continue;
      }
    }
    if (!dollar && sql[i] === ";") {
      const statement = current.trim();
      if (statement.length > 0) {
        statements.push(statement);
      }
      current = "";
      i += 1;
      continue;
    }
    current += sql[i];
    i += 1;
  }
  const tail = current.trim();
  if (tail.length > 0) {
    statements.push(tail);
  }
  return statements;
}

function extractFunction(fileName: string, functionName: string): string {
  const sql = fs.readFileSync(
    path.join(ROOT, "supabase/migrations", fileName),
    "utf8",
  );
  const marker = `CREATE OR REPLACE FUNCTION public.${functionName}(`;
  const start = sql.indexOf(marker);
  if (start < 0) {
    throw new Error(`missing ${functionName} in ${fileName}`);
  }
  const end = sql.indexOf("\n$$;", start);
  if (end < 0) {
    throw new Error(`missing function terminator for ${functionName}`);
  }
  return sql.slice(start, end + "\n$$;".length);
}

function pgMessage(error: unknown): string | null {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }
  return null;
}

async function applyFixMigration(client: Client): Promise<void> {
  const filePath = path.join(ROOT, "supabase/migrations", FIX_MIGRATION);
  if (!fs.existsSync(filePath)) {
    return;
  }
  const statements = splitSql(fs.readFileSync(filePath, "utf8"));
  for (const statement of statements) {
    await client.query(statement);
  }
}

describe("late survey submit against extensions.pgcrypto", () => {
  let client: Client;
  let caller: Client;

  beforeAll(async () => {
    const maintenance = new Client({ connectionString: adminUrl() });
    await maintenance.connect();
    await maintenance.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [DB_NAME],
    );
    await maintenance.query(`DROP DATABASE IF EXISTS ${ident(DB_NAME)}`);
    await maintenance.query(`CREATE DATABASE ${ident(DB_NAME)}`);
    await maintenance.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'survey_caller') THEN
          CREATE ROLE survey_caller NOINHERIT NOSUPERUSER LOGIN PASSWORD 'survey_caller';
        END IF;
      END
      $$;
    `);
    await maintenance.query(
      `GRANT CONNECT ON DATABASE ${ident(DB_NAME)} TO survey_caller`,
    );
    await maintenance.end();

    client = new Client({ connectionString: databaseUrl(DB_NAME) });
    await client.connect();
    await client.query("GRANT USAGE ON SCHEMA public TO survey_caller");
    await client.query("CREATE SCHEMA extensions");
    await client.query("CREATE EXTENSION pgcrypto SCHEMA extensions");
    await client.query("CREATE SCHEMA auth");
    await client.query(`
      CREATE FUNCTION auth.uid() RETURNS uuid
      LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$
    `);
    await client.query(`
      CREATE TABLE award_surveys (
        id uuid PRIMARY KEY,
        is_active boolean NOT NULL,
        start_date timestamptz NOT NULL,
        end_date timestamptz NOT NULL
      )
    `);
    await client.query(`
      CREATE TABLE award_questions (
        id uuid PRIMARY KEY,
        is_active boolean NOT NULL,
        question_type text NOT NULL
      )
    `);
    await client.query(`
      CREATE TABLE award_responses (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        survey_id uuid NOT NULL,
        user_id uuid NOT NULL,
        question_id uuid NOT NULL,
        text_value text,
        nominee_user_id uuid,
        is_late_submission boolean NOT NULL DEFAULT false
      )
    `);
    await client.query(`
      CREATE TABLE award_late_submission_grants (
        id uuid PRIMARY KEY,
        survey_id uuid NOT NULL,
        user_id uuid NOT NULL,
        token_hash text NOT NULL,
        expires_at timestamptz NOT NULL,
        used_at timestamptz
      )
    `);
    await client.query(`
      CREATE TABLE enps_surveys (
        id uuid PRIMARY KEY,
        is_active boolean NOT NULL,
        start_date timestamptz NOT NULL,
        end_date timestamptz NOT NULL
      )
    `);
    await client.query(`
      CREATE TABLE enps_questions (
        id uuid PRIMARY KEY,
        is_active boolean NOT NULL
      )
    `);
    await client.query(`
      CREATE TABLE enps_responses (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        survey_id uuid NOT NULL,
        user_id uuid NOT NULL,
        question_id uuid NOT NULL,
        score_value integer,
        text_value text,
        is_late_submission boolean NOT NULL DEFAULT false,
        CONSTRAINT enps_responses_score_or_text CHECK (
          (score_value IS NOT NULL AND text_value IS NULL) OR
          (score_value IS NULL AND text_value IS NOT NULL)
        )
      )
    `);
    await client.query(`
      CREATE TABLE enps_late_submission_grants (
        id uuid PRIMARY KEY,
        survey_id uuid NOT NULL,
        user_id uuid NOT NULL,
        token_hash text NOT NULL,
        expires_at timestamptz NOT NULL,
        used_at timestamptz
      )
    `);
    await client.query(
      "INSERT INTO award_surveys (id, is_active, start_date, end_date) VALUES ($1, true, now() - interval '30 days', now() - interval '1 day')",
      [SURVEY_ID],
    );
    await client.query(
      "INSERT INTO enps_surveys (id, is_active, start_date, end_date) VALUES ($1, true, now() - interval '30 days', now() - interval '1 day')",
      [SURVEY_ID],
    );
    await client.query(
      "INSERT INTO award_questions (id, is_active, question_type) VALUES ($1, true, 'text')",
      [QUESTION_ID],
    );
    await client.query(
      "INSERT INTO enps_questions (id, is_active) VALUES ($1, true)",
      [QUESTION_ID],
    );
    await client.query(
      "INSERT INTO award_surveys (id, is_active, start_date, end_date) VALUES ($1, true, now() - interval '2 days', now() + interval '2 days')",
      [OPEN_SURVEY_ID],
    );
    await client.query(
      "INSERT INTO enps_surveys (id, is_active, start_date, end_date) VALUES ($1, true, now() - interval '2 days', now() + interval '2 days')",
      [OPEN_SURVEY_ID],
    );

    const extension = await client.query(
      "SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pgcrypto'",
    );
    expect(extension.rows.map((row) => row.nspname)).toEqual(["extensions"]);
    const publicDigest = await client.query(
      "SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.proname = 'digest' AND n.nspname = 'public'",
    );
    expect(publicDigest.rows[0].n).toBe(0);

    caller = new Client({
      connectionString: databaseUrl(DB_NAME, "survey_caller", "survey_caller"),
    });
    await caller.connect();
    await caller.query("SET search_path TO public");
    const session = await caller.query<{
      user_name: string;
      search_path: string;
      rolsuper: boolean;
    }>(
      "SELECT current_user AS user_name, current_setting('search_path') AS search_path, rolsuper FROM pg_roles WHERE rolname = current_user",
    );
    expect(session.rows[0].user_name).toBe("survey_caller");
    expect(session.rows[0].search_path).toBe("public");
    expect(session.rows[0].rolsuper).toBe(false);
  }, 30000);

  afterAll(async () => {
    await caller?.end();
    if (client) {
      await client.query(`
        DO $$
        BEGIN
          IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'survey_caller') THEN
            DROP OWNED BY survey_caller;
          END IF;
        END
        $$;
      `);
      await client.end();
    }
    const maintenance = new Client({ connectionString: adminUrl() });
    await maintenance.connect();
    await maintenance.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [DB_NAME],
    );
    await maintenance.query(`DROP DATABASE IF EXISTS ${ident(DB_NAME)}`);
    await maintenance.query("DROP ROLE IF EXISTS survey_caller");
    await maintenance.end();
  });

  async function installOld(kind: SurveyKind): Promise<void> {
    const source = SOURCE[kind];
    await client.query(extractFunction(source.file, source.fn));
    await client.query(
      `GRANT EXECUTE ON FUNCTION public.${ident(source.fn)}(uuid, jsonb, uuid, text) TO survey_caller`,
    );
  }

  async function resetRows(): Promise<void> {
    await client.query(
      "TRUNCATE award_responses, award_late_submission_grants, enps_responses, enps_late_submission_grants",
    );
  }

  async function seedGrant(
    kind: SurveyKind,
    options: {
      userId?: string;
      surveyId?: string;
      expiresSql: string;
      usedSql: string;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO ${ident(SOURCE[kind].grants)} (id, survey_id, user_id, token_hash, expires_at, used_at)
       VALUES ($1, $2, $3, encode(extensions.digest(convert_to($4, 'UTF8'), 'sha256'), 'hex'), ${options.expiresSql}, ${options.usedSql})`,
      [
        GRANT_ID,
        options.surveyId ?? SURVEY_ID,
        options.userId ?? USER_ID,
        TOKEN,
      ],
    );
  }

  async function functionShape(kind: SurveyKind): Promise<{
    prosecdef: boolean;
    proconfig: string[] | null;
    proacl: string | null;
  }> {
    const result = await client.query(
      `SELECT p.prosecdef, p.proconfig, p.proacl::text AS proacl
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = $1 AND p.pronargs = 4`,
      [SOURCE[kind].fn],
    );
    expect(result.rows).toHaveLength(1);
    return result.rows[0];
  }

  function rowsFor(kind: SurveyKind): unknown[] {
    if (kind === "award") {
      return [{ question_id: QUESTION_ID, text_value: ANSWER }];
    }
    return [{ question_id: QUESTION_ID, score_value: 8 }];
  }

  async function callLate(
    kind: SurveyKind,
    userId: string,
    token: string | null,
    surveyId = SURVEY_ID,
    grantId: string | null = GRANT_ID,
  ): Promise<string | null> {
    await caller.query("BEGIN");
    try {
      await caller.query("SET LOCAL search_path TO public");
      await caller.query(
        "SELECT set_config('request.jwt.claim.sub', $1, true)",
        [userId],
      );
      const meta = await caller.query<{
        user_name: string;
        search_path: string;
        rolsuper: boolean;
      }>(
        "SELECT current_user AS user_name, current_setting('search_path') AS search_path, rolsuper FROM pg_roles WHERE rolname = current_user",
      );
      if (meta.rows[0].user_name !== "survey_caller") {
        throw new Error(`caller is ${meta.rows[0].user_name}`);
      }
      if (meta.rows[0].rolsuper) {
        throw new Error("caller is a superuser");
      }
      if (meta.rows[0].search_path !== "public") {
        throw new Error(`search_path is ${meta.rows[0].search_path}`);
      }
      await caller.query(
        `SELECT public.${ident(SOURCE[kind].fn)}($1::uuid, $2::jsonb, $3::uuid, $4::text)`,
        [surveyId, JSON.stringify(rowsFor(kind)), grantId, token],
      );
      await caller.query("COMMIT");
      return null;
    } catch (error) {
      await caller.query("ROLLBACK");
      const message = pgMessage(error);
      if (message === null) {
        throw error;
      }
      return message;
    }
  }

  async function responseCount(kind: SurveyKind): Promise<number> {
    const result = await client.query(
      `SELECT count(*)::int AS n FROM ${ident(SOURCE[kind].responses)}`,
    );
    return result.rows[0].n;
  }

  async function usedAt(kind: SurveyKind): Promise<Date | null> {
    const result = await client.query(
      `SELECT used_at FROM ${ident(SOURCE[kind].grants)} WHERE id = $1`,
      [GRANT_ID],
    );
    return result.rows[0]?.used_at ?? null;
  }

  it.each(["award", "enps"] as const)(
    "%s late branch raises digest and saves nothing before the fix, then saves with a valid grant",
    async (kind) => {
      await installOld(kind);
      await resetRows();
      await seedGrant(kind, {
        expiresSql: "now() + interval '2 days'",
        usedSql: "NULL",
      });

      const beforeShape = await functionShape(kind);
      const before = await callLate(kind, USER_ID, TOKEN);
      expect(before).toBe(DIGEST_ERROR);
      expect(await responseCount(kind)).toBe(0);
      expect(await usedAt(kind)).toBeNull();

      await applyFixMigration(client);
      const afterShape = await functionShape(kind);
      expect(afterShape.prosecdef).toBe(true);
      expect(JSON.stringify(afterShape.proconfig)).toContain(
        "search_path=public",
      );
      expect(afterShape.proacl).toBe(beforeShape.proacl);

      const after = await callLate(kind, USER_ID, TOKEN);
      expect(after).toBeNull();
      expect(await responseCount(kind)).toBe(1);
      expect(await usedAt(kind)).not.toBeNull();

      if (kind === "award") {
        const saved = await client.query(
          "SELECT is_late_submission, text_value FROM award_responses",
        );
        expect(saved.rows[0].is_late_submission).toBe(true);
        expect(saved.rows[0].text_value).toBe(ANSWER);
      } else {
        const saved = await client.query(
          "SELECT is_late_submission, score_value, text_value FROM enps_responses",
        );
        expect(saved.rows[0].is_late_submission).toBe(true);
        expect(saved.rows[0].score_value).toBe(8);
        expect(saved.rows[0].text_value).toBeNull();
      }
    },
  );

  it.each(["award", "enps"] as const)(
    "%s rejects invalid token, wrong user, expired, used, and already answered",
    async (kind) => {
      await installOld(kind);
      await applyFixMigration(client);

      await resetRows();
      await seedGrant(kind, {
        expiresSql: "now() + interval '2 days'",
        usedSql: "NULL",
      });
      expect(
        await callLate(kind, USER_ID, "fixture-grant-token-wrong"),
      ).toContain("invalid late grant");
      expect(await responseCount(kind)).toBe(0);
      expect(await usedAt(kind)).toBeNull();

      await resetRows();
      await seedGrant(kind, {
        expiresSql: "now() + interval '2 days'",
        usedSql: "NULL",
      });
      expect(await callLate(kind, OTHER_USER_ID, TOKEN)).toContain(
        "invalid late grant",
      );
      expect(await responseCount(kind)).toBe(0);
      expect(await usedAt(kind)).toBeNull();

      await resetRows();
      await seedGrant(kind, {
        expiresSql: "now() - interval '1 hour'",
        usedSql: "NULL",
      });
      expect(await callLate(kind, USER_ID, TOKEN)).toContain(
        "invalid late grant",
      );
      expect(await responseCount(kind)).toBe(0);
      expect(await usedAt(kind)).toBeNull();

      await resetRows();
      await seedGrant(kind, {
        expiresSql: "now() + interval '2 days'",
        usedSql: "now() - interval '1 hour'",
      });
      const usedBefore = await usedAt(kind);
      expect(usedBefore).not.toBeNull();
      expect(await callLate(kind, USER_ID, TOKEN)).toContain(
        "invalid late grant",
      );
      expect(await responseCount(kind)).toBe(0);
      expect(await usedAt(kind)).toEqual(usedBefore);

      await resetRows();
      await seedGrant(kind, {
        expiresSql: "now() + interval '2 days'",
        usedSql: "NULL",
      });
      if (kind === "award") {
        await client.query(
          "INSERT INTO award_responses (survey_id, user_id, question_id, text_value, is_late_submission) VALUES ($1, $2, $3, 'fixture-existing', false)",
          [SURVEY_ID, USER_ID, QUESTION_ID],
        );
      } else {
        await client.query(
          "INSERT INTO enps_responses (survey_id, user_id, question_id, score_value, text_value, is_late_submission) VALUES ($1, $2, $3, 3, NULL, false)",
          [SURVEY_ID, USER_ID, QUESTION_ID],
        );
      }
      expect(await callLate(kind, USER_ID, TOKEN)).toContain(
        "late grant not allowed: already responded",
      );
      expect(await responseCount(kind)).toBe(1);
      expect(await usedAt(kind)).toBeNull();
      const kept = await client.query(
        `SELECT is_late_submission FROM ${ident(SOURCE[kind].responses)}`,
      );
      expect(kept.rows[0].is_late_submission).toBe(false);
    },
  );

  it.each(["award", "enps"] as const)(
    "%s in-period submit without a grant saves and leaves used_at unset",
    async (kind) => {
      await installOld(kind);
      await applyFixMigration(client);
      await resetRows();
      await seedGrant(kind, {
        surveyId: OPEN_SURVEY_ID,
        expiresSql: "now() + interval '2 days'",
        usedSql: "NULL",
      });

      const saved = await callLate(kind, USER_ID, null, OPEN_SURVEY_ID, null);
      expect(saved).toBeNull();
      const rows = await client.query(
        `SELECT is_late_submission FROM ${ident(SOURCE[kind].responses)} WHERE survey_id = $1`,
        [OPEN_SURVEY_ID],
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0].is_late_submission).toBe(false);
      expect(await usedAt(kind)).toBeNull();
    },
  );

  it.each(["award", "enps"] as const)(
    "%s rejects a closed survey submitted without a grant",
    async (kind) => {
      await installOld(kind);
      await applyFixMigration(client);
      await resetRows();
      await seedGrant(kind, {
        expiresSql: "now() + interval '2 days'",
        usedSql: "NULL",
      });

      expect(await callLate(kind, USER_ID, null, SURVEY_ID, null)).toContain(
        "survey not available",
      );
      expect(await responseCount(kind)).toBe(0);
      expect(await usedAt(kind)).toBeNull();
    },
  );
});
