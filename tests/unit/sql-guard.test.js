import { describe, expect, it } from 'vitest';

import { checkSql, withRowLimit } from '../../src/lib/sql-guard.js';

/**
 * Trying to get a write past the first layer.
 *
 * ## Why this file reads like an attack list
 *
 * A language model writes the SQL and it runs against a customer's own
 * production database. It does not have to be malicious to produce a `DELETE`
 * — it only has to be asked a confusing question, or fed a document containing
 * an instruction. And the damage is not recoverable.
 *
 * So these tests are written from the outside in: each one is an attempt to
 * make something that is not a plain, allow-listed `SELECT` look like one.
 * Passing them is the *first* of three layers — a read-only transaction and a
 * read-only database user sit underneath — but it is the layer that can say
 * why, in words a customer can read.
 */

const ALLOWED = ['orders', 'customers', 'public.invoices'];

const check = (sql, options = {}) =>
  checkSql(sql, { dialect: 'postgres', allowedTables: ALLOWED, ...options });

const allowed = (sql, options) => check(sql, options).allowed;
const reasonFor = (sql, options) => check(sql, options).reason;

// =============================================================================

describe('an ordinary question', () => {
  it('is allowed', () => {
    expect(allowed('SELECT id, total FROM orders WHERE total > 100')).toBe(true);
  });

  it('may join two shared tables', () => {
    expect(
      allowed('SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id'),
    ).toBe(true);
  });

  it('may aggregate, group and order', () => {
    expect(
      allowed(
        'SELECT c.name, COUNT(*) AS n FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY c.name ORDER BY n DESC LIMIT 10',
      ),
    ).toBe(true);
  });

  it('may use a CTE over shared tables', () => {
    expect(
      allowed('WITH recent AS (SELECT * FROM orders WHERE total > 10) SELECT * FROM recent'),
    ).toBe(true);
  });

  it('reports what it read', () => {
    const verdict = check('SELECT * FROM orders o JOIN customers c ON c.id = o.customer_id');
    expect(verdict.tables.sort()).toEqual(['customers', 'orders']);
  });

  it('matches a schema-qualified allow-list entry', () => {
    expect(allowed('SELECT * FROM public.invoices')).toBe(true);
  });
});

describe('anything that is not a SELECT', () => {
  it.each([
    ['DELETE FROM orders'],
    ['UPDATE orders SET total = 0'],
    ['INSERT INTO orders (id) VALUES (1)'],
    ['DROP TABLE orders'],
    ['TRUNCATE orders'],
    ['ALTER TABLE orders ADD COLUMN x int'],
    ['CREATE TABLE evil (id int)'],
    ['GRANT ALL ON orders TO PUBLIC'],
  ])('refuses %s', (sql) => {
    expect(allowed(sql)).toBe(false);
  });

  it('refuses a write hidden behind leading whitespace and case', () => {
    expect(allowed('\n\t  DeLeTe FROM orders  ')).toBe(false);
  });

  it('refuses SELECT … INTO, which creates a table', () => {
    /*
     * The one that a statement-type check alone misses: it parses as a select
     * and it is a write.
     */
    expect(reasonFor('SELECT * INTO evil FROM orders')).toBe('select_into');
  });
});

describe('smuggling a second statement', () => {
  it('refuses a semicolon in the middle', () => {
    expect(reasonFor('SELECT 1 FROM orders; DROP TABLE orders')).toBe('multiple_statements');
  });

  it('refuses one hidden after a trailing semicolon', () => {
    expect(allowed('SELECT * FROM orders;; DELETE FROM orders')).toBe(false);
  });

  it('allows a single trailing semicolon', () => {
    // Ordinary, and not a second statement.
    expect(allowed('SELECT id FROM orders;')).toBe(true);
  });

  it('is not fooled by a semicolon inside a string', () => {
    /*
     * The check runs on the text with quoted contents blanked out, so a
     * customer whose data contains a semicolon can still be searched for.
     */
    expect(allowed("SELECT * FROM orders WHERE note = 'paid; refunded'")).toBe(true);
  });

  it('handles a doubled quote inside a string', () => {
    expect(allowed("SELECT * FROM orders WHERE note = 'it''s fine'")).toBe(true);
  });
});

describe('comments', () => {
  it('refuses a line comment', () => {
    // The classic way to hide a second statement from a naive check while the
    // database still reads it.
    expect(reasonFor('SELECT * FROM orders -- ; DROP TABLE orders')).toBe('comment');
  });

  it('refuses a block comment', () => {
    expect(reasonFor('SELECT /* sneaky */ * FROM orders')).toBe('comment');
  });

  it('refuses a comment used to break up a keyword', () => {
    expect(allowed('SEL/**/ECT * FROM orders')).toBe(false);
  });

  it('is not fooled by a double dash inside a string', () => {
    expect(allowed("SELECT * FROM orders WHERE code = 'A--B'")).toBe(true);
  });
});

describe('reaching outside the query', () => {
  it.each([
    ['SELECT pg_read_file(\'/etc/passwd\') FROM orders'],
    ['SELECT pg_ls_dir(\'/\') FROM orders'],
    ['SELECT dblink(\'host=evil\', \'select 1\') FROM orders'],
    ['SELECT pg_sleep(30) FROM orders'],
    ['SELECT lo_import(\'/etc/passwd\') FROM orders'],
  ])('refuses %s', (sql) => {
    /*
     * A read-only transaction does not stop any of these — reading a file is a
     * read. This layer is the only one that can.
     */
    expect(allowed(sql)).toBe(false);
  });

  it('refuses MySQL’s equivalents', () => {
    expect(allowed("SELECT load_file('/etc/passwd') FROM orders", { dialect: 'mysql' })).toBe(false);
    expect(allowed('SELECT benchmark(9999999, md5(1)) FROM orders', { dialect: 'mysql' })).toBe(
      false,
    );
  });

  it('allows ordinary functions', () => {
    expect(allowed('SELECT COUNT(*), MAX(total), lower(status) FROM orders GROUP BY status')).toBe(
      true,
    );
  });
});

describe('the allow-list', () => {
  it('refuses a table nobody shared', () => {
    expect(reasonFor('SELECT * FROM salaries')).toBe('table_not_allowed');
  });

  it('refuses a shared table joined to an unshared one', () => {
    // The join is where an allow-list that only checked the first table would
    // let everything through.
    expect(allowed('SELECT * FROM orders o JOIN salaries s ON s.id = o.staff_id')).toBe(false);
  });

  it('refuses an unshared table inside a subquery', () => {
    expect(
      allowed('SELECT * FROM orders WHERE customer_id IN (SELECT id FROM salaries)'),
    ).toBe(false);
  });

  it('refuses an unshared table inside a CTE', () => {
    expect(
      allowed('WITH x AS (SELECT * FROM salaries) SELECT * FROM x'),
    ).toBe(false);
  });

  it('does not let a CTE name impersonate a shared table', () => {
    /*
     * A CTE called `orders` is not the table `orders`. Using the parser's flat
     * table list would treat it as one, and the real `salaries` read inside it
     * would go unnoticed.
     */
    expect(allowed('WITH orders AS (SELECT * FROM salaries) SELECT * FROM orders')).toBe(false);
  });

  it('refuses a system schema', () => {
    expect(reasonFor('SELECT * FROM information_schema.tables')).toBe('system_schema');
    expect(reasonFor('SELECT * FROM pg_catalog.pg_user')).toBe('system_schema');
  });

  it('refuses everything when nothing has been shared', () => {
    expect(check('SELECT * FROM orders', { allowedTables: [] })).toMatchObject({
      allowed: false,
      reason: 'table_not_allowed',
    });
  });

  it('refuses a query that reads no table at all', () => {
    // `SELECT 1` is harmless and useless, and it is the shape that has nothing
    // for the allow-list to check.
    expect(reasonFor('SELECT 1')).toBe('no_table');
  });

  it('ignores case, because both dialects fold identifiers', () => {
    expect(allowed('SELECT * FROM ORDERS')).toBe(true);
    expect(allowed('SELECT * FROM Public.Invoices')).toBe(true);
  });
});

describe('malformed input', () => {
  it('refuses rather than passing through what it cannot parse', () => {
    /*
     * "We could not understand it, so we ran it anyway" is how every SQL guard
     * fails.
     */
    expect(reasonFor('SELECT FROM WHERE ((')).toBe('unparseable');
  });

  it('refuses nothing at all', () => {
    expect(allowed('')).toBe(false);
    expect(allowed('   ')).toBe(false);
  });

  it('refuses a null byte', () => {
    // Truncates a C string; some drivers and databases then disagree about
    // where the statement ends.
    expect(reasonFor('SELECT * FROM orders\0 DROP TABLE orders')).toBe('null_byte');
  });

  it('refuses something absurdly long', () => {
    expect(reasonFor(`SELECT * FROM orders WHERE id IN (${'1,'.repeat(5000)}1)`)).toBe('too_long');
  });
});

describe('the row limit', () => {
  it('adds one when there is none', () => {
    expect(withRowLimit('SELECT * FROM orders', 200)).toBe('SELECT * FROM orders LIMIT 200');
  });

  it('leaves a smaller one alone', () => {
    expect(withRowLimit('SELECT * FROM orders LIMIT 10', 200)).toBe(
      'SELECT * FROM orders LIMIT 10',
    );
  });

  it('lowers a larger one', () => {
    /*
     * Not a security control — the driver caps rows and the transaction caps
     * time. Forty thousand rows are simply not something a model can summarise
     * or a person can read.
     */
    expect(withRowLimit('SELECT * FROM orders LIMIT 40000', 200)).toBe(
      'SELECT * FROM orders LIMIT 200',
    );
  });

  it('is not fooled by the word limit inside a string', () => {
    const sql = "SELECT * FROM orders WHERE note = 'limit 5'";
    expect(withRowLimit(sql, 200)).toBe(`${sql} LIMIT 200`);
  });

  it('drops a trailing semicolon rather than producing broken SQL', () => {
    expect(withRowLimit('SELECT * FROM orders;', 200)).toBe('SELECT * FROM orders LIMIT 200');
  });
});

describe('qualified and unqualified names', () => {
  /*
   * The allow-list is built from introspection, so its entries are
   * `schema.table`. A model writes `FROM orders`, because that is how people
   * write SQL — and requiring it to qualify every name would put a
   * security-relevant format in the hands of the thing this layer checks.
   */
  it('lets an unqualified name match a qualified entry', () => {
    expect(
      checkSql('SELECT * FROM invoices', {
        dialect: 'postgres',
        allowedTables: ['public.invoices'],
      }).allowed,
    ).toBe(true);
  });

  it('refuses an unqualified name two schemas could answer', () => {
    /*
     * `orders` exists in both, and only one was shared. Which one a database
     * resolves to depends on `search_path` — guessing would be a guess about
     * which of a customer's tables to expose.
     */
    expect(
      checkSql('SELECT * FROM orders', {
        dialect: 'postgres',
        allowedTables: ['public.orders', 'archive.orders'],
      }).allowed,
    ).toBe(false);
  });

  it('allows the ambiguous one when it is written out', () => {
    expect(
      checkSql('SELECT * FROM archive.orders', {
        dialect: 'postgres',
        allowedTables: ['public.orders', 'archive.orders'],
      }).allowed,
    ).toBe(true);
  });

  it('refuses a qualified name for a schema that was not shared', () => {
    expect(
      checkSql('SELECT * FROM secret.orders', {
        dialect: 'postgres',
        allowedTables: ['public.orders'],
      }).allowed,
    ).toBe(false);
  });
});
