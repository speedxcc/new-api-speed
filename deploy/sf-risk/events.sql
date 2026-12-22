-- Sub2API database. Provision risk_reader with LOGIN and no memberships first.
BEGIN;
CREATE OR REPLACE VIEW sf_block_events WITH (security_barrier=true) AS
SELECT request_id AS trace, CASE WHEN action='keyword_block' THEN 'keyword' ELSE 'native' END AS source, model,
       EXTRACT(epoch FROM created_at)::bigint AS event_time, api_key_id, user_id, created_at AS occurred_at
FROM content_moderation_logs WHERE flagged AND mode='pre_block' AND action IN ('keyword_block','block','hash_block') AND NOT auto_banned
UNION ALL
SELECT request_id, 'guard', model, EXTRACT(epoch FROM created_at)::bigint, api_key_id,user_id,created_at
FROM prompt_audit_events WHERE decision='critical' AND action='Block';
REVOKE ALL ON sf_block_events FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO risk_reader;
GRANT SELECT ON sf_block_events TO risk_reader;
ALTER ROLE risk_reader SET default_transaction_read_only=on;
COMMIT;
