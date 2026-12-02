\set ON_ERROR_STOP on
\getenv portal_reader_password PORTAL_READER_PASSWORD
\getenv cms_runtime_password CMS_RUNTIME_PASSWORD
\getenv worker_publisher_password WORKER_PUBLISHER_PASSWORD
\getenv worker_media_password WORKER_MEDIA_PASSWORD
\getenv worker_notification_password WORKER_NOTIFICATION_PASSWORD
\getenv analytics_ingest_password ANALYTICS_INGEST_PASSWORD
\getenv audit_writer_password AUDIT_WRITER_PASSWORD
\getenv integrity_reader_password INTEGRITY_READER_PASSWORD
\getenv db_migrator_password DB_MIGRATOR_PASSWORD

CREATE ROLE core_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE ops_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE projection_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE audit_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE analytics_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;

CREATE ROLE portal_reader LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'portal_reader_password';
CREATE ROLE cms_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'cms_runtime_password';
CREATE ROLE worker_publisher LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'worker_publisher_password';
CREATE ROLE worker_media LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'worker_media_password';
CREATE ROLE worker_notification LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'worker_notification_password';
CREATE ROLE analytics_ingest LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'analytics_ingest_password';
CREATE ROLE audit_writer LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'audit_writer_password';
CREATE ROLE integrity_reader LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'integrity_reader_password';
CREATE ROLE db_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'db_migrator_password';

ALTER DATABASE infobanglibali SET search_path = pg_catalog;
REVOKE ALL ON DATABASE infobanglibali FROM PUBLIC;
GRANT CONNECT ON DATABASE infobanglibali TO portal_reader, cms_runtime, worker_publisher, worker_media, worker_notification, analytics_ingest, audit_writer, integrity_reader, db_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;

CREATE SCHEMA private_core AUTHORIZATION core_owner;
CREATE SCHEMA ops AUTHORIZATION ops_owner;
CREATE SCHEMA public_read AUTHORIZATION projection_owner;
CREATE SCHEMA audit AUTHORIZATION audit_owner;
CREATE SCHEMA analytics AUTHORIZATION analytics_owner;

ALTER ROLE portal_reader IN DATABASE infobanglibali SET search_path = pg_catalog;
ALTER ROLE cms_runtime IN DATABASE infobanglibali SET search_path = pg_catalog;
ALTER ROLE worker_publisher IN DATABASE infobanglibali SET search_path = pg_catalog;
ALTER ROLE worker_media IN DATABASE infobanglibali SET search_path = pg_catalog;
ALTER ROLE worker_notification IN DATABASE infobanglibali SET search_path = pg_catalog;
ALTER ROLE analytics_ingest IN DATABASE infobanglibali SET search_path = pg_catalog;
ALTER ROLE audit_writer IN DATABASE infobanglibali SET search_path = pg_catalog;
ALTER ROLE integrity_reader IN DATABASE infobanglibali SET search_path = pg_catalog;
ALTER ROLE db_migrator IN DATABASE infobanglibali SET search_path = pg_catalog;

ALTER DEFAULT PRIVILEGES FOR ROLE core_owner REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE core_owner REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE core_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE core_owner IN SCHEMA private_core REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE core_owner IN SCHEMA private_core REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE core_owner IN SCHEMA private_core REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ops_owner REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ops_owner REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ops_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ops_owner IN SCHEMA ops REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ops_owner IN SCHEMA ops REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ops_owner IN SCHEMA ops REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE projection_owner REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE projection_owner REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE projection_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE projection_owner IN SCHEMA public_read REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE projection_owner IN SCHEMA public_read REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE projection_owner IN SCHEMA public_read REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE audit_owner REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE audit_owner REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE audit_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE audit_owner IN SCHEMA audit REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE audit_owner IN SCHEMA audit REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE audit_owner IN SCHEMA audit REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE analytics_owner REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE analytics_owner REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE analytics_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE analytics_owner IN SCHEMA analytics REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE analytics_owner IN SCHEMA analytics REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE analytics_owner IN SCHEMA analytics REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

SET ROLE core_owner;
CREATE TABLE private_core.boundary_rows (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  fixture_value text NOT NULL
);
CREATE FUNCTION private_core.unapproved_app_function() RETURNS integer
  LANGUAGE sql IMMUTABLE AS $$ SELECT 7 $$;
INSERT INTO private_core.boundary_rows (fixture_value) VALUES ('private synthetic fixture');
RESET ROLE;

SET ROLE ops_owner;
CREATE TABLE ops.publisher_jobs (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  job_state text NOT NULL
);
CREATE TABLE ops.media_jobs (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  job_state text NOT NULL,
  synthetic_asset_ref text NOT NULL
);
CREATE TABLE ops.notification_jobs (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  job_state text NOT NULL,
  synthetic_recipient_ref text NOT NULL
);
INSERT INTO ops.publisher_jobs (job_state) VALUES ('queued');
INSERT INTO ops.media_jobs (job_state, synthetic_asset_ref) VALUES ('queued', 'fixture-asset-1');
INSERT INTO ops.notification_jobs (job_state, synthetic_recipient_ref) VALUES ('queued', 'fixture-recipient-1');
RESET ROLE;

SET ROLE projection_owner;
CREATE TABLE public_read.approved_items (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  title text NOT NULL
);
CREATE TABLE public_read.approved_manifest (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  manifest_digest text NOT NULL
);
INSERT INTO public_read.approved_items (title) VALUES ('M00 approved synthetic item');
INSERT INTO public_read.approved_manifest (manifest_digest) VALUES ('synthetic-digest');
CREATE FUNCTION public_read.apply_fixture_projection(p_item_id bigint, p_title text)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public_read
AS $$
BEGIN
  UPDATE public_read.approved_items SET title = p_title WHERE id = p_item_id;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public_read.apply_fixture_projection(bigint, text) FROM PUBLIC;
RESET ROLE;

SET ROLE audit_owner;
CREATE TABLE audit.events (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  event_kind text NOT NULL
);
RESET ROLE;

SET ROLE analytics_owner;
CREATE TABLE analytics.events (
  id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  event_kind text NOT NULL
);
RESET ROLE;

GRANT core_owner, ops_owner, projection_owner, audit_owner, analytics_owner TO db_migrator WITH INHERIT FALSE, SET TRUE;

GRANT USAGE ON SCHEMA private_core TO cms_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE private_core.boundary_rows TO cms_runtime;
GRANT USAGE, SELECT ON SEQUENCE private_core.boundary_rows_id_seq TO cms_runtime;

GRANT USAGE ON SCHEMA ops TO worker_publisher, worker_media, worker_notification;
GRANT SELECT, INSERT, UPDATE ON TABLE ops.publisher_jobs TO worker_publisher;
GRANT USAGE ON SEQUENCE ops.publisher_jobs_id_seq TO worker_publisher;
GRANT SELECT, UPDATE ON TABLE ops.media_jobs TO worker_media;
GRANT SELECT, UPDATE ON TABLE ops.notification_jobs TO worker_notification;

GRANT USAGE ON SCHEMA public_read TO portal_reader, cms_runtime, worker_publisher, integrity_reader;
GRANT SELECT ON TABLE public_read.approved_items TO portal_reader, cms_runtime, integrity_reader;
GRANT SELECT ON TABLE public_read.approved_manifest TO integrity_reader;
GRANT EXECUTE ON FUNCTION public_read.apply_fixture_projection(bigint, text) TO worker_publisher;

GRANT USAGE ON SCHEMA audit TO audit_writer;
GRANT INSERT ON TABLE audit.events TO audit_writer;
GRANT USAGE ON SEQUENCE audit.events_id_seq TO audit_writer;

GRANT USAGE ON SCHEMA analytics TO analytics_ingest;
GRANT INSERT ON TABLE analytics.events TO analytics_ingest;
GRANT USAGE ON SEQUENCE analytics.events_id_seq TO analytics_ingest;

REVOKE ALL ON ALL TABLES IN SCHEMA private_core, ops, public_read, audit, analytics FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA private_core, ops, public_read, audit, analytics FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA private_core, ops, public_read, audit, analytics FROM PUBLIC;
