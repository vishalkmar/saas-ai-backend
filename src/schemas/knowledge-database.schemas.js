import { z } from 'zod';

/** Requests of the Training Studio's Databases tab (2026-12-22). */

const text = (max) => z.string().trim().max(max);
const host = text(255).min(1, 'Enter the host name or address').regex(/^[\w.:[\]-]+$/, 'A host name or IP address, without http:// or a path');
const port = z.coerce.number().int().min(1).max(65535);

const ssh = z
  .object({
    host,
    port: port.optional(),
    user: text(100).min(1, 'Enter the SSH user'),
    password: z.string().max(500).optional(),
    privateKey: z.string().max(20_000).optional(),
    passphrase: z.string().max(500).optional(),
  })
  .strict();

const connection = {
  engine: z.enum(['postgres', 'mysql', 'mongodb']),
  host,
  port: port.nullable(),
  database: text(128).min(1, 'Enter the database name'),
  username: text(128),
  password: z.string().max(500),
  ssl: z.boolean(),
  sslVerify: z.boolean(),
  sslCa: z.string().trim().max(20_000).regex(/^$|-----BEGIN CERTIFICATE-----/, 'Paste a PEM certificate, starting with -----BEGIN CERTIFICATE-----').nullable(),
  authSource: text(128).nullable(),
  ssh: ssh.nullable(),
};

const settings = {
  name: text(80),
  rowLimit: z.coerce.number().int().min(10).max(10_000),
  interval: z.enum(['manual', 'hourly', 'every6h', 'daily']),
  tables: z.array(text(300)).max(100),
};

export const agentParam = z.object({ agentId: z.string().uuid() }).strict();
export const databaseParam = z.object({ id: z.string().uuid() }).strict();

export const testDatabaseSchema = z
  .object({ ...connection, engine: connection.engine.optional(), databaseId: z.string().uuid().optional() })
  .partial()
  .strict();

export const createDatabaseSchema = z
  .object({
    ...connection,
    port: connection.port.optional(),
    username: connection.username.default(''),
    password: connection.password.optional(),
    ssl: connection.ssl.default(false),
    sslVerify: connection.sslVerify.default(true),
    sslCa: connection.sslCa.optional(),
    authSource: connection.authSource.optional(),
    ssh: connection.ssh.optional(),
    ...settings,
    name: settings.name.optional(),
    rowLimit: settings.rowLimit.optional(),
    interval: settings.interval.optional(),
    tables: settings.tables.optional(),
  })
  .strict();

export const updateDatabaseSchema = z
  .object({ ...connection, ...settings })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'Nothing to change');

export const rowsQuerySchema = z
  .object({
    table: text(300).min(1),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  })
  .strict();
