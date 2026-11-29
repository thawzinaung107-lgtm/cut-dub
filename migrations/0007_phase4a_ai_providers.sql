CREATE TABLE ai_providers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
 provider_type text NOT NULL CHECK (char_length(provider_type) BETWEEN 1 AND 60),
 protocol text NOT NULL CHECK (protocol IN ('openai_chat','openai_responses','gemini','elevenlabs','mock')),
 base_url text NOT NULL CHECK (char_length(base_url) BETWEEN 8 AND 512),
 enabled boolean NOT NULL DEFAULT false,
 credential_ciphertext text,
 credential_mask text,
 credential_key_id text,
 credential_version integer NOT NULL DEFAULT 0 CHECK (credential_version >= 0),
 credential_updated_at timestamptz,
 connect_timeout_ms integer NOT NULL DEFAULT 5000 CHECK (connect_timeout_ms BETWEEN 1000 AND 30000),
 request_timeout_ms integer NOT NULL DEFAULT 60000 CHECK (request_timeout_ms BETWEEN 1000 AND 600000),
 max_retries integer NOT NULL DEFAULT 2 CHECK (max_retries BETWEEN 0 AND 5),
 health text NOT NULL DEFAULT 'unknown' CHECK (health IN ('unknown','healthy','degraded','unhealthy','unconfigured')),
 health_checked_at timestamptz,
 health_detail text,
 created_by uuid REFERENCES users(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 -- A stored credential always carries its mask and key id together.
 CHECK ((credential_ciphertext IS NULL) = (credential_mask IS NULL)),
 CHECK ((credential_ciphertext IS NULL) = (credential_key_id IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX ai_providers_name_unique ON ai_providers(lower(name));
CREATE INDEX ai_providers_enabled ON ai_providers(enabled, health);
--> statement-breakpoint
CREATE TABLE ai_models (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 provider_id uuid NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
 model_id text NOT NULL CHECK (char_length(model_id) BETWEEN 1 AND 200),
 display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 120),
 capabilities text[] NOT NULL DEFAULT '{}' CHECK (array_length(capabilities,1) IS NULL OR array_length(capabilities,1) <= 8),
 context_window integer CHECK (context_window IS NULL OR context_window > 0),
 max_output_tokens integer CHECK (max_output_tokens IS NULL OR max_output_tokens > 0),
 input_cost_per_million numeric(18,6) CHECK (input_cost_per_million IS NULL OR input_cost_per_million >= 0),
 output_cost_per_million numeric(18,6) CHECK (output_cost_per_million IS NULL OR output_cost_per_million >= 0),
 pricing_currency text CHECK (pricing_currency IS NULL OR pricing_currency ~ '^[A-Z]{3}$'),
 priority integer NOT NULL DEFAULT 100 CHECK (priority BETWEEN 0 AND 1000),
 enabled boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(provider_id,model_id),
 -- Capability vocabulary is closed; unknown strings are rejected outright.
 CHECK (capabilities <@ ARRAY['text_generation','structured_json','vision','speech_to_text','text_to_speech','translation','embeddings']::text[]),
 -- Pricing must be complete or absent; never a half-configured cost.
 CHECK ((input_cost_per_million IS NULL) = (output_cost_per_million IS NULL)),
 CHECK ((input_cost_per_million IS NULL) = (pricing_currency IS NULL))
);
--> statement-breakpoint
CREATE INDEX ai_models_provider ON ai_models(provider_id, enabled, priority);
CREATE INDEX ai_models_capabilities ON ai_models USING gin(capabilities);
--> statement-breakpoint
CREATE TABLE ai_capability_routes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 purpose text NOT NULL CHECK (purpose IN ('transcription','vision_analysis','recap_script','translation','subtitle_refinement','voice_generation','clip_selection','text_generation','structured_extraction')),
 capability text NOT NULL CHECK (capability IN ('text_generation','structured_json','vision','speech_to_text','text_to_speech','translation','embeddings')),
 primary_model_id uuid REFERENCES ai_models(id) ON DELETE RESTRICT,
 fallback_model_id uuid REFERENCES ai_models(id) ON DELETE RESTRICT,
 -- Fallback is always an explicit administrator decision, never an implicit retry target.
 fallback_authorized boolean NOT NULL DEFAULT false,
 enabled boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(purpose),
 CHECK (fallback_model_id IS NULL OR fallback_authorized),
 CHECK (fallback_model_id IS NULL OR fallback_model_id <> primary_model_id)
);
--> statement-breakpoint
CREATE TABLE ai_provider_health_checks (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 provider_id uuid NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK (kind IN ('connectivity','inference')),
 result text NOT NULL CHECK (result IN ('success','dns_failure','network_failure','invalid_credentials','unsupported_endpoint','invalid_model','rate_limited','timeout','provider_server_error','blocked_destination')),
 latency_ms integer CHECK (latency_ms IS NULL OR latency_ms >= 0),
 model_count integer CHECK (model_count IS NULL OR model_count >= 0),
 detail text,
 checked_by uuid REFERENCES users(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_provider_health_checks_provider ON ai_provider_health_checks(provider_id, created_at DESC);
--> statement-breakpoint
CREATE TABLE ai_request_usage (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid REFERENCES users(id) ON DELETE SET NULL,
 provider_id uuid REFERENCES ai_providers(id) ON DELETE SET NULL,
 model_id text,
 purpose text NOT NULL CHECK (purpose IN ('transcription','vision_analysis','recap_script','translation','subtitle_refinement','voice_generation','clip_selection','text_generation','structured_extraction')),
 capability text NOT NULL CHECK (capability IN ('text_generation','structured_json','vision','speech_to_text','text_to_speech','translation','embeddings')),
 outcome text NOT NULL CHECK (outcome IN ('completed','failed','cancelled','ambiguous')),
 usage_source text NOT NULL CHECK (usage_source IN ('provider_reported','estimated','unavailable')),
 input_tokens integer CHECK (input_tokens IS NULL OR input_tokens >= 0),
 output_tokens integer CHECK (output_tokens IS NULL OR output_tokens >= 0),
 cached_tokens integer CHECK (cached_tokens IS NULL OR cached_tokens >= 0),
 audio_seconds numeric(12,3) CHECK (audio_seconds IS NULL OR audio_seconds >= 0),
 image_count integer CHECK (image_count IS NULL OR image_count >= 0),
 request_count integer NOT NULL DEFAULT 1 CHECK (request_count > 0),
 estimated_cost_micros bigint CHECK (estimated_cost_micros IS NULL OR estimated_cost_micros >= 0),
 cost_basis text CHECK (cost_basis IS NULL OR cost_basis IN ('configured_pricing','no_pricing')),
 duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
 correlation_id uuid NOT NULL,
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 error_code text,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_request_usage_owner_created ON ai_request_usage(owner_id, created_at DESC);
CREATE INDEX ai_request_usage_created ON ai_request_usage(created_at DESC);
CREATE INDEX ai_request_usage_provider ON ai_request_usage(provider_id, created_at DESC);
--> statement-breakpoint
CREATE TABLE ai_request_attempts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 usage_id uuid NOT NULL REFERENCES ai_request_usage(id) ON DELETE CASCADE,
 attempt_number integer NOT NULL CHECK (attempt_number > 0),
 outcome text NOT NULL CHECK (outcome IN ('success','retryable_error','permanent_error','timeout','rate_limited','cancelled','ambiguous')),
 http_status integer CHECK (http_status IS NULL OR (http_status >= 100 AND http_status <= 599)),
 error_code text,
 duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(usage_id,attempt_number)
);
--> statement-breakpoint
CREATE TABLE ai_provider_audit_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 provider_id uuid REFERENCES ai_providers(id) ON DELETE SET NULL,
 model_id uuid,
 actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
 event_type text NOT NULL CHECK (event_type IN ('provider_created','provider_updated','provider_enabled','provider_disabled','provider_deleted','credential_set','credential_replaced','credential_cleared','model_created','model_updated','model_deleted','route_updated','connection_tested','provider_health_changed')),
 detail jsonb CHECK (detail IS NULL OR jsonb_typeof(detail) = 'object'),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_provider_audit_events_provider ON ai_provider_audit_events(provider_id, created_at DESC);
