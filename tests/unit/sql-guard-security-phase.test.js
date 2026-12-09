import { describe, expect, it } from 'vitest';

import { checkSql, withRowLimit } from '../../src/lib/sql-guard.js';

/**
 * Security phase: bypasses found by the attack review, kept as regressions.
 * Only `public.orders` is shared in every case.
 */
const allowedTables = ['public.orders'];
const check = (sql, dialect = 'postgres') => checkSql(sql, { dialect, allowedTables });

describe('an alias or CTE name never hides a real table', () => {
  it.each([
    'SELECT s.* FROM public.orders AS secret_payroll, public.secret_payroll s',
    'SELECT s.* FROM orders AS secret_payroll, secret_payroll s',
    'WITH secret_payroll AS (SELECT 1 AS x) SELECT p.* FROM orders, public.secret_payroll p',
    'SELECT * FROM (WITH secret_payroll AS (SELECT 1 AS x) SELECT * FROM orders) a, secret_payroll',
    'SELECT x.* FROM orders AS pg_roles, pg_catalog.pg_roles x',
  ])('refuses %s', (sql) => {
    expect(check(sql).allowed).toBe(false);
  });

  it('still lets a CTE over a shared table through', () => {
    const verdict = check('WITH recent AS (SELECT * FROM orders) SELECT count(*) FROM recent');
    expect(verdict.allowed).toBe(true);
    expect(verdict.tables).toEqual(['orders']);
  });

  it('still allows ordinary aliases', () => {
    expect(check('SELECT o.id FROM orders o WHERE o.total > 10').allowed).toBe(true);
  });
});

describe('functions are an allow-list', () => {
  it.each([
    "SELECT query_to_xml('select * from secret_payroll', true, false, '') FROM orders",
    "SELECT table_to_xml('secret_payroll', true, false, '') FROM orders",
    "SELECT current_setting('data_directory') FROM orders",
    "SELECT ts_stat('select 1') FROM orders",
    "SELECT dblink_exec('host=x', 'drop table y') FROM orders",
    'SELECT pg_ls_waldir() FROM orders',
    'SELECT pg_sleep_for(10) FROM orders',
    'SELECT pg_advisory_lock(1) FROM orders',
    'SELECT generate_series(1, 100000000) FROM orders',
    'SELECT pg_catalog.lower(status) FROM orders',
  ])('refuses %s', (sql) => {
    expect(check(sql).allowed).toBe(false);
  });

  it('allows what an answer needs', () => {
    expect(
      check(
        "SELECT date_trunc('month', created_at) AS m, count(*), sum(total), coalesce(max(total), 0) FROM orders GROUP BY 1",
      ).allowed,
    ).toBe(true);
  });
});

describe('locks and server variables', () => {
  it('refuses row locks and @@ variables', () => {
    expect(check('SELECT * FROM orders FOR UPDATE').allowed).toBe(false);
    expect(check('SELECT * FROM orders LOCK IN SHARE MODE', 'mysql').allowed).toBe(false);
    expect(check('SELECT @@datadir FROM orders', 'mysql').allowed).toBe(false);
  });

  it('replaces LIMIT ALL', () => {
    expect(withRowLimit('SELECT * FROM orders LIMIT ALL', 200)).toBe('SELECT * FROM orders LIMIT 200');
  });
});
