# Your own database

The agent answers questions from a customer's live data — reading only, and
only from the tables they share.

## What is actually happening, stated plainly

**A language model writes SQL and it runs against a customer's production
database.** That is the feature and it is the risk. A `DROP TABLE`, an `UPDATE`
with no `WHERE`, or a `SELECT` reaching a table nobody agreed to expose are all
unrecoverable — and the model does not have to be malicious to produce one. It
only has to be asked a confusing question, or fed a document containing an
instruction.

So there are three independent layers, and none of them is trusted to be enough.

## Layer 1 — the query is parsed and checked

`src/lib/sql-guard.js`. Pure, and tested from the outside in: every case in
`tests/unit/sql-guard.test.js` is an attempt to make something that is not a
plain allow-listed `SELECT` look like one.

**Cheap lexical checks run first, on the raw string, before the parser is
asked.** The parser is far better than regular expressions at understanding SQL
and it is also a dependency whose bugs would become this product's security
holes — so anything whose *shape* is already wrong is rejected without it:

| Refused | Why |
| --- | --- |
| Anything not starting `SELECT` or `WITH` | It is not a read. |
| A semicolon outside a string literal | A second statement. |
| `--`, `/*`, `*/` outside a literal | The classic way to hide one from a naive check while the database still reads it. |
| A null byte | Truncates a C string; drivers and servers then disagree about where the statement ends. |
| More than 8000 characters | Nothing a question needs, and a way to find a parser's limits. |

Then a real parse, and a walk of the tree:

- exactly one statement, and its type must be `select`;
- **no `SELECT … INTO`** — it parses as a select and it creates a table, which
  is what a statement-type check alone misses;
- no `pg_read_file`, `pg_ls_dir`, `dblink`, `lo_import`, `pg_sleep`,
  `load_file`, `benchmark`… *A read-only transaction does not stop any of these:
  reading a file is a read.* This layer is the only one that can;
- no `pg_catalog`, `information_schema`, `mysql`, `performance_schema`;
- every table — including inside joins, subqueries and CTEs — must be on the
  allow-list.

Two details that took a bug each to get right:

**A column reference carries a table name too.** `SELECT c.name FROM customers c`
produces a node with `table: 'c'` — the *alias*. Recording that as a table
refused every aliased join. Only `FROM` entries count.

**A CTE named `orders` is not the table `orders`.** The parser's flat table list
loses that distinction, so a `WITH orders AS (SELECT * FROM salaries)` would
have satisfied an allow-list entry for `orders` while reading `salaries`. The
tree is walked instead.

### Qualified and unqualified names

The allow-list comes from introspection, so its entries are `public.orders`. A
model writes `FROM orders`, because that is how people write SQL. Requiring the
model to qualify every name would put a security-relevant format in the hands of
the thing this layer exists to check — so an unqualified reference matches a
qualified entry, **but only when exactly one entry has that name**. If two
schemas both have `orders` and one was shared, the reference is ambiguous and is
refused rather than guessed.

## Layer 2 — the database refuses the write

Every query runs inside `BEGIN READ ONLY` (Postgres) or
`START TRANSACTION READ ONLY` (MySQL), with a ten-second statement timeout and a
row cap, and is rolled back afterwards.

This is a real layer because the *server* enforces it. A test runs an `UPDATE`
straight past the guard, as the database **owner**, and Postgres refuses it —
which is the only way to know the layer works rather than being shadowed by one
of the others.

The timeout matters as much as the read-only part: a generated query with an
accidental cross join will consume a customer's production database for as long
as it is allowed to.

## Layer 3 — the account is checked, not believed

A customer is asked to create a read-only account. `checkConnection` verifies it
and reports `writable` prominently on the setup screen, because somebody who
pasted their application's main credentials should be told **before** an agent
is pointed at their database.

It is reported rather than refused — the other two layers still hold, and a
customer may have reasons.

**Asked, not attempted.** The obvious probe is to try a write and roll it back,
and it is wrong twice over: `TEMP` on a database is granted to `PUBLIC` by
default, so a properly restricted account creates a temporary table happily and
the probe reports "writable" for everybody; and a real write, even rolled back,
is not something to do to somebody's production database for a status badge.

So Postgres is asked `has_table_privilege(...)` over the real tables, plus
`has_schema_privilege(current_schema(), 'CREATE')`. Not
`information_schema.table_privileges` — that lists grants made *directly*, and a
permission inherited through a role is exactly how a read-only-looking account
turns out to write. MySQL is asked `SHOW GRANTS FOR CURRENT_USER()`.

An error while probing reports **writable**, deliberately: being told to
double-check an account that is fine costs a minute, and being told nothing
about one that is not costs a database.

## The allow-list is the customer's

Introspection shows every table and view the account can see. Nothing is shared
until somebody shares it, per table, and a name that is not in the database is
rejected at the point of sharing — a typo would otherwise become an agent that
silently cannot answer.

Views are worth encouraging: a view is the safe projection of a table a customer
does not want to expose whole.

Only the shared tables are described to the model. That is not the security
boundary — the guard is — but a model cannot write a query against a table it
has never heard of, which removes most of the ways a wrong query gets written at
all.

## In the agent

The graph tries documents first, and the database only when they have nothing:

```
retrieve ──▶ passages? ──yes──▶ answer from the documents
                │no
                ▼
           database? ──yes──▶ generate SQL ─▶ guard ─▶ run ─▶ answer from rows
                │no
                ▼
             fallback
```

Documents first, deliberately. A question a document answers is answered from
text somebody wrote and approved; a question the database answers is answered
from a query a model wrote.

The model may reply `NO_QUERY`, and usually should — most questions reaching
this point are not database questions, and a model that must always produce SQL
produces something creative.

**The same persona, the same guardrails and the same refusal token apply to a
data answer.** An agent that behaved differently when the answer came from a
database would be one nobody could reason about, and it would be the data path
that quietly lost the restrictions.

The citation is the query: which tables were read, and the SQL. That is the only
honest source for a number.

## The audit trail

Every attempt — ran, refused or failed — goes into `DatabaseQueryLog` with the
question, the SQL, the tables, the row count and the duration. The refusals are
the interesting ones.

The SQL is stored verbatim. It is generated text, not a secret, and without it
"the agent read your orders table" is an assertion nobody can verify. The whole
log is on the setup screen, alongside a box that runs a question and shows the
query it produced — so a customer can satisfy themselves before anybody else
asks the agent anything.

## Setting it up

1. **Create a read-only account.** For Postgres:

   ```sql
   CREATE ROLE agent_readonly LOGIN PASSWORD '…';
   GRANT CONNECT ON DATABASE production TO agent_readonly;
   GRANT USAGE ON SCHEMA public TO agent_readonly;
   GRANT SELECT ON ALL TABLES IN SCHEMA public TO agent_readonly;
   REVOKE CREATE ON SCHEMA public FROM agent_readonly;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO agent_readonly;
   ```

   The last line matters: without it, tables created later are invisible.

2. **Allow the connection.** The database must be reachable from wherever this
   runs — an allow-listed IP, or a private network.
3. **Connect**, and read what the screen says about whether the account can
   write.
4. **Share tables**, one at a time. Prefer views.
5. **Try a question** and read the SQL before anybody else asks anything.

## Endpoints

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/v1/tenant/integrations` | Connect, `type: "DATABASE"` (Owner-only) |
| `GET` | `/v1/tenant/database/status` | Connection, shared tables, whether it can write |
| `GET` | `/v1/tenant/database/schema` | Every table and view the account can see |
| `PUT` | `/v1/tenant/database/tables` | Which tables the agent may read (Owner-only) |
| `POST` | `/v1/tenant/database/try` | Run a question and show the SQL (Owner-only) |
| `GET` | `/v1/tenant/database/queries` | The audit trail |

## What this is not

- **MongoDB.** The spec names it. It has no SQL, so none of layer 1 applies —
  it would need a pipeline generator and its own safety model, which is its own
  phase's work. Shipping a half-checked one would be worse than not shipping it.
- **Writes, ever.** There is no path that writes, and three that stop one.
- **Joins across databases.** One connection per workspace.
- **A query builder.** The model writes the SQL; a customer who wants an exact
  query should use a view.

## Files

| File | What it is |
| --- | --- |
| `src/lib/sql-guard.js` | Layer 1 — pure, and the one to read first |
| `src/lib/db-connector.js` | Layers 2 and 3 — drivers, transactions, the privilege probe |
| `src/services/database-connector.service.js` | Allow-list, NL→SQL, execution, the log |
| `frontend/src/components/DatabaseCard.jsx` | Setup, sharing, the try box, the log |
