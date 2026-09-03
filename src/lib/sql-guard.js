/*
 * A default import, then destructured.
 *
 * `node-sql-parser` is CommonJS, and Node's ESM loader does not expose named
 * exports from it — `import { Parser }` throws at load. Vitest's transform
 * papers over that, so the failure only appears when the server boots, which is
 * the worst place to find it.
 */
import sqlParser from 'node-sql-parser';

const { Parser } = sqlParser;

/**
 * Deciding whether a piece of SQL may be run at all (module 24.04, layer 1).
 *
 * ## What this is defending against
 *
 * A language model writes SQL and it runs against a customer's own production
 * database. A `DROP TABLE`, an `UPDATE` with no `WHERE`, or a `SELECT` that
 * reaches a table nobody agreed to expose are all unrecoverable — and the model
 * does not have to be malicious to produce one. It only has to be asked a
 * confusing question, or fed a document containing an instruction.
 *
 * ## Three layers, and this is the first
 *
 * 1. **This file.** Lexical checks, then a real parse, then a walk of the tree.
 * 2. **A read-only transaction** with a statement timeout and a row cap, so the
 *    database itself refuses a write even if something got past here.
 * 3. **A read-only database user**, which the customer creates and this product
 *    verifies rather than assumes.
 *
 * No layer is trusted to be sufficient. This one exists because the other two
 * cannot express "only these tables" or "no `pg_read_file`", and because an
 * error a customer can read beats a permission denied from their database.
 *
 * ## Why both a lexical check and a parse
 *
 * A parser is far better than regular expressions at understanding SQL, and it
 * is also a dependency whose bugs would become this product's security holes.
 * The classic bypass is text the parser reads one way and the database another
 * — a comment hiding a second statement, a stray semicolon, a null byte. So the
 * cheap lexical checks run *first*, on the raw string, and reject anything
 * whose shape is already wrong before the parser is asked for an opinion.
 */

const parser = new Parser();

/** Only these come back as a result set, and only one per request. */
const ALLOWED_STATEMENTS = new Set(['select']);

/**
 * Functions and constructs that read or write outside the query.
 *
 * Each of these is a way to leave the database and touch the machine it runs
 * on, or to reach another database entirely. A read-only transaction does not
 * stop most of them: `pg_read_file` is a read.
 */
const FORBIDDEN_IDENTIFIERS = [
  // Postgres: the filesystem, and the extension that reaches other servers.
  'pg_read_file',
  'pg_read_binary_file',
  'pg_ls_dir',
  'pg_stat_file',
  'lo_import',
  'lo_export',
  'dblink',
  'dblink_connect',
  'pg_sleep',
  'copy',
  'pg_terminate_backend',
  'pg_cancel_backend',
  'set_config',
  'pg_reload_conf',
  // MySQL: the same ideas under different names.
  'load_file',
  'sys_exec',
  'sys_eval',
  'benchmark',
  'sleep',
  'master_pos_wait',
];

/**
 * System schemas.
 *
 * A query into these enumerates the whole database — including tables the
 * customer did not put on the allow-list, and in a shared instance, other
 * databases' names. Schema is something this product introspects deliberately
 * and shows the customer; it is not something an answer should browse.
 */
const FORBIDDEN_SCHEMAS = new Set([
  'pg_catalog',
  'information_schema',
  'pg_toast',
  'mysql',
  'performance_schema',
  'sys',
]);

/**
 * @typedef {object} Verdict
 * @property {boolean} allowed
 * @property {string|null} reason   a key, for counting
 * @property {string|null} detail   a sentence, for a person to read
 * @property {string[]} [tables]    what it touches, when it is allowed
 */

const block = (reason, detail) => ({ allowed: false, reason, detail, tables: [] });

/**
 * May this SQL be run?
 *
 * @param {string} sql
 * @param {object} options
 * @param {'postgres'|'mysql'} options.dialect
 * @param {string[]} [options.allowedTables]  `table` or `schema.table`; empty means none
 * @returns {Verdict}
 */
export function checkSql(sql, { dialect = 'postgres', allowedTables = [] } = {}) {
  const raw = String(sql ?? '');

  // --- layer 1a: the shape of the text -------------------------------------

  const lexical = checkShape(raw);
  if (!lexical.allowed) return lexical;

  // --- layer 1b: a real parse ----------------------------------------------

  let ast;
  try {
    ast = parser.astify(raw, { database: dialectFor(dialect) });
  } catch (error) {
    /*
     * A parse failure is a refusal, never a pass-through. "We could not
     * understand it, so we ran it anyway" is how every SQL guard fails.
     */
    return block('unparseable', `That query could not be parsed: ${error.message}`);
  }

  const statements = Array.isArray(ast) ? ast : [ast];

  if (statements.length !== 1) {
    return block('multiple_statements', 'Only one statement may be run at a time.');
  }

  const statement = statements[0];

  if (!ALLOWED_STATEMENTS.has(String(statement.type ?? '').toLowerCase())) {
    return block(
      'not_a_select',
      `Only SELECT is allowed here; that is a ${String(statement.type ?? 'unknown').toUpperCase()}.`,
    );
  }

  /*
   * `SELECT … INTO` creates a table. It parses as a select and is a write, which
   * is exactly the kind of thing a statement-type check alone misses.
   */
  if (statement.into?.position || statement.into?.expr) {
    return block('select_into', 'SELECT … INTO creates a table, so it is not allowed.');
  }

  // --- layer 1c: what the tree actually touches ----------------------------

  const identifiers = collectIdentifiers(statement);

  for (const name of identifiers.functions) {
    if (FORBIDDEN_IDENTIFIERS.includes(name)) {
      return block('forbidden_function', `\`${name}\` is not allowed here.`);
    }
  }

  const tables = collectTables(statement);

  for (const table of tables) {
    if (table.schema && FORBIDDEN_SCHEMAS.has(table.schema.toLowerCase())) {
      return block('system_schema', `\`${table.schema}\` is a system schema and cannot be read.`);
    }

    if (!isAllowed(table, allowedTables)) {
      return block(
        'table_not_allowed',
        allowedTables.length === 0
          ? 'No tables have been shared with the agent yet.'
          : `\`${qualified(table)}\` is not one of the tables shared with the agent.`,
      );
    }
  }

  if (tables.length === 0) {
    /*
     * `SELECT 1`, or a query whose only source is a function. Harmless in
     * itself and not something an answer needs — and allowing it means the
     * allow-list has nothing to check.
     */
    return block('no_table', 'That query does not read any of the shared tables.');
  }

  return { allowed: true, reason: null, detail: null, tables: tables.map(qualified) };
}

/**
 * The cheap checks, on the raw string, before a parser is involved.
 *
 * Every one of these is a shape that is wrong regardless of what any parser
 * thinks — which is the point: the parser is a dependency, and this runs first.
 */
function checkShape(raw) {
  if (!raw.trim()) return block('empty', 'There is no query to run.');

  if (raw.length > 8000) {
    // Nothing a question needs is this long, and a huge statement is a way to
    // find a parser's own limits.
    return block('too_long', 'That query is too long.');
  }

  // A null byte truncates a C string. Some drivers and some databases disagree
  // about where the statement then ends.
  if (raw.includes('\0')) return block('null_byte', 'That query contains a null byte.');

  /*
   * Comments are stripped before anything else looks at the text.
   *
   * They are the classic way to hide a second statement from a naive check
   * while the database still reads it — and nothing a generated query needs is
   * expressed in a comment.
   */
  if (/--|\/\*|\*\//.test(stripStrings(raw))) {
    return block('comment', 'Comments are not allowed in a query.');
  }

  /*
   * A semicolon anywhere but the very end is a second statement. Checked on the
   * string with quoted text blanked out, so a semicolon inside a literal —
   * `WHERE note = 'a; b'` — is fine.
   */
  const outside = stripStrings(raw).trim().replace(/;+$/, '');
  if (outside.includes(';')) {
    return block('multiple_statements', 'Only one statement may be run at a time.');
  }

  const first = outside.trimStart().slice(0, 6).toLowerCase();
  if (first !== 'select' && !outside.trimStart().toLowerCase().startsWith('with ')) {
    return block('not_a_select', 'Only SELECT is allowed here.');
  }

  return { allowed: true, reason: null, detail: null };
}

/**
 * Replace the contents of quoted strings with spaces.
 *
 * Keeps the length and the positions, so anything reported by offset still
 * lines up, and means the checks above cannot be fooled by a keyword inside a
 * literal. Handles the doubled-quote escape both SQL dialects use.
 */
function stripStrings(sql) {
  let out = '';
  let quote = null;

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];

    if (quote) {
      // A doubled quote is an escaped one, not the end of the literal.
      if (char === quote && sql[index + 1] === quote) {
        out += '  ';
        index += 1;
        continue;
      }

      if (char === quote) {
        quote = null;
        out += char;
        continue;
      }

      out += ' ';
      continue;
    }

    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      out += char;
      continue;
    }

    out += char;
  }

  return out;
}

/**
 * Every table the statement reads, including inside subqueries and CTEs.
 *
 * The parser's `tableList` is a flat list of strings and drops the distinction
 * between a CTE name and a real table — which matters, because a CTE named
 * `orders` must not satisfy an allow-list entry for the *table* `orders`. So
 * the tree is walked instead.
 */
function collectTables(statement) {
  const tables = [];
  const cteNames = new Set();
  const aliases = new Set();

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;

    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }

    // `WITH x AS (…)` — the name is not a table, and the body still is walked.
    for (const cte of node.with ?? []) {
      if (cte?.name?.value) cteNames.add(String(cte.name.value).toLowerCase());
      else if (typeof cte?.name === 'string') cteNames.add(cte.name.toLowerCase());
      visit(cte.stmt);
    }

    /*
     * Only a table *source* counts, never a column reference.
     *
     * `SELECT c.name FROM customers c` produces a `column_ref` carrying
     * `table: 'c'` — the alias. Recording that as a table meant every aliased
     * join was refused for reading a table called `c`, and it is also how a
     * looser check would miss the real one.
     *
     * A `FROM` entry has no `type`; every expression node has one.
     */
    if (typeof node.table === 'string' && node.type === undefined) {
      tables.push({ schema: node.db || node.schema || null, table: node.table });
      if (node.as) aliases.add(String(node.as).toLowerCase());
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'with') continue;
      visit(value);
    }
  };

  visit(statement);

  return dedupe(
    tables.filter((entry) => {
      const name = entry.table.toLowerCase();
      // A reference to a CTE, or to an alias, is a reference to something above
      // in the same query — not to a table anybody needs to have shared.
      return !cteNames.has(name) && !aliases.has(name);
    }),
  );
}

/** Every function name mentioned anywhere in the tree, lower-cased. */
function collectIdentifiers(statement) {
  const functions = new Set();

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;

    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }

    if (node.type === 'function' || node.type === 'aggr_func') {
      const name = node.name?.name?.[0]?.value ?? node.name;
      if (typeof name === 'string') functions.add(name.toLowerCase());
    }

    for (const value of Object.values(node)) visit(value);
  };

  visit(statement);
  return { functions: [...functions] };
}

function dedupe(tables) {
  const seen = new Map();
  for (const table of tables) seen.set(qualified(table).toLowerCase(), table);
  return [...seen.values()];
}

function qualified(table) {
  return table.schema ? `${table.schema}.${table.table}` : table.table;
}

/**
 * Is this table on the list the customer shared?
 *
 * ## Qualified and unqualified have to meet in the middle
 *
 * The allow-list is built from introspection, so its entries are
 * `public.orders`. A model writes `FROM orders`, because that is how people
 * write SQL and because the connection is already to one database. Requiring
 * the model to qualify every name would put a security-relevant format in the
 * hands of the thing this layer exists to check.
 *
 * So an unqualified reference matches a qualified entry — **but only when the
 * match is unambiguous**. If two schemas both have `orders` and only one was
 * shared, `FROM orders` could resolve to either depending on `search_path`, and
 * a guess would be a guess about which of a customer's tables to expose. That
 * is refused.
 *
 * Case-insensitive throughout: the two dialects fold unquoted identifiers in
 * opposite directions, and neither customers nor models are consistent.
 */
function isAllowed(table, allowedTables) {
  const name = table.table.toLowerCase();
  const entries = allowedTables.map((entry) => String(entry).toLowerCase());

  if (table.schema) {
    const full = qualified(table).toLowerCase();
    // A schema-qualified reference is exact, or matches a bare entry by name.
    return entries.some((entry) => entry === full || (!entry.includes('.') && entry === name));
  }

  const matches = entries.filter((entry) => entry === name || entry.endsWith(`.${name}`));

  // Nothing, or more than one schema offering the same name — both refused.
  return matches.length === 1;
}

function dialectFor(dialect) {
  return dialect === 'mysql' ? 'mysql' : 'postgresql';
}

/**
 * Add a row limit to a query that has none (module 24.04).
 *
 * Not a security control — the driver caps rows as well, and the transaction
 * caps time. This is about the *answer*: forty thousand rows are not something
 * a model can summarise or a person can read, and fetching them costs the
 * customer's database real work for nothing.
 *
 * Applied by rewriting rather than by asking the model nicely, because a model
 * asked for a limit produces one most of the time.
 *
 * @param {string} sql
 * @param {number} limit
 */
export function withRowLimit(sql, limit = 200) {
  const bare = stripStrings(sql).toLowerCase();

  // An existing smaller limit is left alone; a larger one is replaced.
  const existing = /\blimit\s+(\d+)/.exec(bare);

  if (existing) {
    const current = Number(existing[1]);
    if (current <= limit) return sql;

    return (
      sql.slice(0, existing.index) +
      sql.slice(existing.index).replace(/\blimit\s+\d+/i, `LIMIT ${limit}`)
    );
  }

  return `${sql.trim().replace(/;+$/, '')} LIMIT ${limit}`;
}
