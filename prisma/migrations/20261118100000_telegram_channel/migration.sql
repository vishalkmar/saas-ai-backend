-- Telegram as a channel and an integration type (2026-11-18).
-- Additive only: the previous release never writes these values, so it can run against this schema.
ALTER TYPE "IntegrationType" ADD VALUE IF NOT EXISTS 'TELEGRAM';
ALTER TYPE "Channel" ADD VALUE IF NOT EXISTS 'TELEGRAM';
