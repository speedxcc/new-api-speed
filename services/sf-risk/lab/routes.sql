-- Only for the isolated synthetic lab. The fixture below the guard mirrors the
-- separately reviewed installation in speedfaster-ops/routes/install.sql.
\set ON_ERROR_STOP on
DO $$
BEGIN
 IF current_database() <> 'sublab' OR EXISTS (
     SELECT FROM public.users WHERE email <> 'lab@example.invalid')
 THEN RAISE EXCEPTION 'Expected isolated lab';
 END IF;
END $$;
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='15s';
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
CREATE ROLE sf_resolver NOLOGIN NOINHERIT;
CREATE SCHEMA sf_routes AUTHORIZATION sf_resolver;
REVOKE ALL ON SCHEMA sf_routes FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO sf_resolver;
GRANT SELECT(id,key,user_id,status,deleted_at,expires_at) ON public.api_keys TO sf_resolver;
GRANT SELECT(id,status,deleted_at) ON public.users TO sf_resolver;
SET LOCAL ROLE sf_resolver;
CREATE TABLE sf_routes.config(
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 secret text NOT NULL CHECK (secret ~ '^[0-9a-f]{64}$'),
 origin text NOT NULL CHECK (origin ~ '^http://[A-Za-z0-9][A-Za-z0-9_.-]*:[0-9]{1,5}$'),
 allowed bigint NOT NULL CHECK (allowed>0)
);
INSERT INTO sf_routes.config(secret,origin,allowed)
 VALUES (:'match_secret', :'origin', :'approved_user'::bigint);
REVOKE ALL ON sf_routes.config FROM PUBLIC;
CREATE FUNCTION sf_routes.resolve(requested text[])
RETURNS TABLE(pos bigint,kid bigint,uid bigint,expires bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT q.pos,k.id,k.user_id,floor(extract(epoch from k.expires_at))::bigint
 FROM sf_routes.config c
 JOIN public.users u ON u.id=c.allowed AND u.deleted_at IS NULL AND u.status='active'
 JOIN public.api_keys k ON k.user_id=u.id AND k.deleted_at IS NULL AND k.status='active'
 JOIN unnest(requested) WITH ORDINALITY AS q(fp,pos)
 ON encode(public.hmac('sf-route-v1:' || c.origin || ':' || k.key,c.secret,'sha256'),'hex')=q.fp
 WHERE (k.expires_at IS NULL OR k.expires_at>statement_timestamp()) AND cardinality(requested)<=4096
$$;
REVOKE ALL ON FUNCTION sf_routes.resolve(text[]) FROM PUBLIC;
GRANT USAGE ON SCHEMA sf_routes TO risk_reader;
GRANT EXECUTE ON FUNCTION sf_routes.resolve(text[]) TO risk_reader;
RESET ROLE;
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM sf_routes.config c JOIN public.users u ON u.id=c.allowed
                WHERE u.status='active' AND u.deleted_at IS NULL)
    OR has_any_column_privilege('risk_reader','public.api_keys','SELECT')
    OR has_any_column_privilege('risk_reader','sf_routes.config','SELECT')
    OR has_any_column_privilege('risk_reader','public.content_moderation_logs','SELECT')
    OR pg_has_role('risk_reader','sf_resolver','MEMBER')
 THEN RAISE EXCEPTION 'Invalid resolver scope or reader privileges';
 END IF;
END $$;
SET LOCAL ROLE risk_reader;
SELECT count(*) FROM sf_routes.resolve(ARRAY[]::text[]);
COMMIT;
