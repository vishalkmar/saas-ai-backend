import { describe, expect, it, vi } from 'vitest';

/**
 * MySQL 8 answers information_schema queries with capitalised column names
 * (TABLE_NAME). Read as lower case, every table came back nameless and merged
 * into one with all the database's columns (2026-12-22, a real cPanel server).
 */

const queries = [];
vi.mock('mysql2/promise', () => ({
  default: {
    createConnection: vi.fn(async () => ({
      query: vi.fn(async (sql) => {
        queries.push(sql);
        if (/information_schema/.test(sql)) {
          return [
            [
              { TABLE_SCHEMA: 'shop', TABLE_NAME: 'customers', TABLE_TYPE: 'BASE TABLE', COLUMN_NAME: 'id', DATA_TYPE: 'int', IS_NULLABLE: 'NO' },
              { TABLE_SCHEMA: 'shop', TABLE_NAME: 'customers', TABLE_TYPE: 'BASE TABLE', COLUMN_NAME: 'password', DATA_TYPE: 'varchar', IS_NULLABLE: 'YES' },
              { TABLE_SCHEMA: 'shop', TABLE_NAME: 'hotel_view', TABLE_TYPE: 'VIEW', COLUMN_NAME: 'name', DATA_TYPE: 'varchar', IS_NULLABLE: 'YES' },
            ],
          ];
        }
        if (/COUNT\(\*\)/.test(sql)) return [[{ n: 7 }]];
        return [[]];
      }),
      end: vi.fn(async () => {}),
    })),
  },
}));
vi.mock('../../src/lib/url-guard.js', async (original) => ({
  ...(await original()),
  assertPublicHost: vi.fn(async (host) => host),
}));

const { listTables, quoteTable } = await import('../../src/lib/db-connector.js');

describe('MySQL tables', () => {
  it('are read whatever case the server answers in', async () => {
    const tables = await listTables({ engine: 'mysql', host: '37.0.0.1', database: 'shop', user: 'u', password: 'p' });
    expect(tables.map((table) => [table.schema, table.name, table.kind, table.columns.length, table.rowCount])).toEqual([
      ['shop', 'customers', 'table', 2, 7],
      ['shop', 'hotel_view', 'view', 1, 7],
    ]);
    expect(queries.some((sql) => sql.includes('`shop`.`customers`'))).toBe(true);
  });

  it('quote names safely', () => {
    expect(quoteTable('mysql', { schema: 'shop', name: 'a`b' })).toBe('`shop`.`a``b`');
    expect(quoteTable('postgres', { schema: 'public', name: 'a"b' })).toBe('"public"."a""b"');
  });
});
