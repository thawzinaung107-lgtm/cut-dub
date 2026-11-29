-- Phase 4B transcription cost reservations. Additive; no Phase 4A/4B table is altered.
--
-- A reservation exists so two concurrent transcription starts cannot both consume the same remaining
-- budget. `reserved_micros` is the pre-call estimate in integer micro-USD; `settled_micros` records
-- what was finally attributed. `state='released'` is the only state that returns capacity, and it is
-- used exclusively when the request provably never reached the provider.
CREATE TABLE transcription_budget_reservations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 run_id uuid NOT NULL REFERENCES transcription_runs(id) ON DELETE CASCADE,
 chunk_id uuid REFERENCES transcription_chunks(id) ON DELETE CASCADE,
 -- Attempt identity makes a replayed worker pass insert the same row instead of reserving twice.
 attempt_number integer NOT NULL CHECK (attempt_number > 0),
 reserved_micros bigint NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
 settled_micros bigint CHECK (settled_micros IS NULL OR settled_micros >= 0),
 state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','settled','released')),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK (state <> 'released' OR settled_micros = 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX transcription_budget_reservations_attempt_unique ON transcription_budget_reservations(run_id,chunk_id,attempt_number);
CREATE INDEX transcription_budget_reservations_owner_state ON transcription_budget_reservations(owner_id,state,created_at DESC);
