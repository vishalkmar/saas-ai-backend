-- Phase 48.18: quotas and overage prices are PlanLimit rows (back-filled by
-- 20261223180000_plan_limits). Nothing reads these columns any more.
-- Safety: back-fill limit rows for any version that still has none, so no
-- version silently becomes unlimited when its columns go.
INSERT INTO "plan_limits" ("id", "plan_version_id", "key", "value", "unlimited", "mode", "overage_unit", "overage_price_minor", "alert_percents", "created_at", "updated_at")
SELECT gen_random_uuid(), v.id, l.key, l.value, l.unlimited, l.mode::"LimitMode", l.unit, l.price, ARRAY[80, 100], now(), now()
  FROM "plan_versions" v
 CROSS JOIN LATERAL (VALUES
   ('ai_agents',               GREATEST(v.max_agents, 0)::bigint,            v.max_agents <= 0,            'HARD', 1::bigint, 0),
   ('data_sources',            GREATEST(v.max_data_sources, 0)::bigint,      v.max_data_sources <= 0,      'HARD', 1::bigint, 0),
   ('team_members',            GREATEST(v.max_team_members, 0)::bigint,      v.max_team_members <= 0,      'HARD', 1::bigint, 0),
   ('messages_per_period',     GREATEST(v.monthly_message_quota, 0)::bigint, v.monthly_message_quota <= 0,
                               CASE WHEN v.overage_per_1k_messages_minor > 0 THEN 'OVERAGE' ELSE 'HARD' END, 1000::bigint, v.overage_per_1k_messages_minor),
   ('call_minutes_per_period', GREATEST(v.monthly_call_minutes, 0)::bigint,  false,
                               CASE WHEN v.overage_per_call_minute_minor > 0 THEN 'OVERAGE' ELSE 'HARD' END, 1::bigint, v.overage_per_call_minute_minor),
   ('storage_bytes',           (GREATEST(v.storage_mb_quota, 0)::bigint * 1048576), v.storage_mb_quota <= 0, 'HARD', 1::bigint, 0),
   ('reports_per_period',      GREATEST(v.monthly_report_quota, 0)::bigint,  v.monthly_report_quota <= 0,  'HARD', 1::bigint, 0),
   ('max_media_minutes',       GREATEST(v.max_media_minutes, 0)::bigint,     v.max_media_minutes <= 0,     'HARD', 1::bigint, 0)
 ) AS l(key, value, unlimited, mode, unit, price)
 WHERE NOT EXISTS (SELECT 1 FROM "plan_limits" p WHERE p.plan_version_id = v.id);

ALTER TABLE "plan_versions"
  DROP COLUMN "max_agents",
  DROP COLUMN "max_data_sources",
  DROP COLUMN "max_team_members",
  DROP COLUMN "monthly_message_quota",
  DROP COLUMN "monthly_call_minutes",
  DROP COLUMN "storage_mb_quota",
  DROP COLUMN "monthly_report_quota",
  DROP COLUMN "max_media_minutes",
  DROP COLUMN "overage_per_1k_messages_minor",
  DROP COLUMN "overage_per_call_minute_minor";
