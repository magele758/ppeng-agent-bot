-- Stage 1 PostgreSQL extensions. Idempotent; safe to re-run.
-- pg_stat_statements requires shared_preload_libraries=pg_stat_statements.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

-- CJK trigrams stay empty unless the cluster was initialized with ICU zh-Hans-CN.
DO $$
BEGIN
  IF coalesce(array_length(show_trgm('数据库测试'), 1), 0) <= 0 THEN
    RAISE EXCEPTION
      'pg_trgm produced no trigrams for CJK sample "数据库测试". Re-initialize PostgreSQL with ICU locale zh-Hans-CN: POSTGRES_INITDB_ARGS=--encoding=UTF8 --locale-provider=icu --icu-locale=zh-Hans-CN';
  END IF;
END $$;
