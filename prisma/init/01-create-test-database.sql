-- Runs once, on first start of the Postgres container.
--
-- Integration tests need a database of their own: running them against the dev
-- database would truncate a developer's seed data on every `npm test`.
CREATE DATABASE saas_system_test;
