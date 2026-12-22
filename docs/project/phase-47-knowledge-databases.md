# Phase 47 — Databases an agent learns from

Asked by the owner on 2026-12-22: in the Training Studio, an AWS-style place to connect databases —
relational and non-relational, directly or through SSH (no shell, read-only) — so every table's data
becomes the agent's knowledge, stays current, shows each table's status, and can be viewed.

## What was built

**Training Studio → Databases** (also in the calling agent's Training Centre), per agent, up to 10
databases:

- a list like a cloud console: engine, host/database, SSH badge, status (Connected / Learning / Cannot
  connect), "account can write" warning, tables learned, rows learned, last sync and schedule; summary
  tiles; errors spelled out;
- **Connect database**: PostgreSQL, MySQL/MariaDB or MongoDB; host, port, database, user, password,
  TLS, Mongo auth database; optional **SSH tunnel** (host, port, user, private key + passphrase or
  password); **Test connection** lists every table/view/collection with its row count and the columns
  that will be left out; choose tables, rows per table (≤10,000), schedule (manual, hourly, 6-hourly,
  daily);
- **View data**: each table's state (Learned / Learning / Failed with the reason, rows in the database,
  rows learned, when) and its live rows, 50 a page;
- edit without re-entering secrets; sync now; remove (the AI forgets the database; the database is
  not touched).

## How it works

- `knowledge_databases` holds the connection (password and SSH secrets encrypted with
  FIELD_ENCRYPTION_KEY, never returned) and the table list. Each enabled table is one `DataSource` of
  the new type `DATABASE_TABLE`; its rows are read in the pipeline's parse stage
  (`readTableDocument`), as a website's pages are, so status, retries, chunking, embedding and search
  are the existing ones. Re-syncs replace a table's passages; switched-off or vanished tables are
  forgotten. Job `knowledge-databases:sync` (every 10 minutes) runs due syncs.
- Every row becomes a section `table #id / name` with `column: value` lines; each table starts with a
  summary (engine, database, row count, fields).
- **Read only, three ways**: a writable account is detected and flagged (SQL privileges; Mongo
  privileges); every SQL read runs in a read-only transaction with a timeout, enforced by the server;
  MongoDB is only sent reads. Table names come only from the database's own list and are quoted.
- **SSH**: one forwarded port to the database, no shell or command (the test server refuses sessions
  and the connector never asks for one); the host key is pinned on first connect and a changed key is
  refused.
- **Secrets never learned or shown**: columns named like password, hash, token, secret, salt, OTP,
  PIN, CVV, API/private/access key, card number, session id.
- **Private addresses** (localhost, 10.x…) are refused unless `DATABASE_ALLOW_PRIVATE_HOSTS=true`, which
  production refuses to start with. Use it only on a developer machine.
- DATE columns are read as written (a server east of UTC turned 2025-02-11 into the 10th).

## Verified

- `tests/integration/knowledge-databases.test.js` (15) on a real PostgreSQL with a read-only role:
  failure message, table listing with counts and hidden columns, writable warning, permissions (deny
  per member), learning all tables without secrets, live rows without secrets and paging, made-up table
  names refused, switching a table off and syncing a change, documents list unaffected, another
  workspace gets 404s, SSH tunnel through an in-process SSH server with key pinning and a changed key
  refused, removal forgets everything and clears secrets, secret-column rules, production check.
- `tests/integration/knowledge-databases-mongo.test.js` on a real (in-memory) MongoDB.
- Isolation sweep and validation coverage include the new routes.
- By hand: a local `shop_demo` database (customers, products, orders, a view, a read-only user) learned
  in a throwaway workspace; the live model answered price/stock in Hinglish, the undelivered orders and
  all customers with their cities, and never showed a password hash or token.

## Not covered

- MySQL was not run live here (no MySQL server on this machine); it uses the same connector as
  before plus the tested quoting.
- MongoDB `mongodb+srv://` (DNS seedlists) is not supported; give a host and port.
