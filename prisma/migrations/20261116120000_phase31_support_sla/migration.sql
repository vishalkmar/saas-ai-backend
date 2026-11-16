-- Phase 31: Support tickets. The tables exist since Phase 1; this adds the
-- two SLA deadlines, the pause while waiting on the customer, and the tier the
-- promise was made under. All nullable or defaulted.

ALTER TABLE "support_tickets"
  ADD COLUMN "first_response_due_at" TIMESTAMP(3),
  ADD COLUMN "resolution_due_at"     TIMESTAMP(3),
  ADD COLUMN "sla_paused_at"         TIMESTAMP(3),
  ADD COLUMN "sla_tier"              TEXT NOT NULL DEFAULT 'standard';

CREATE INDEX "support_tickets_assigned_to_id_status_idx" ON "support_tickets"("assigned_to_id", "status");
