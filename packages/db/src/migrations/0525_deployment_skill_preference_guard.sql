-- paperclip:migration-compat online_compatible: Replaces paperclip_deployment_guard() trigger function in place without locking tables; relaxes adapter_config.paperclipSkillSync mutations when skills are omitted while preserving all other guard checks for the running release.
-- Apply the replacement even when the previous guard already exists.
DO $migration$
BEGIN
CREATE OR REPLACE FUNCTION paperclip_deployment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  binding deployment_resources%ROWTYPE;
  field text;
  column_name text;
BEGIN
  IF current_setting('paperclip.deployment_apply', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO binding FROM deployment_resources
    WHERE kind = TG_ARGV[0] AND resource_id = OLD.id;
  IF NOT FOUND THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Declaratively owned resources cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF TG_ARGV[0] = 'secret' AND
    (to_jsonb(NEW) - ARRAY['last_resolved_at', 'updated_at', 'status']) IS DISTINCT FROM
    (to_jsonb(OLD) - ARRAY['last_resolved_at', 'updated_at', 'status']) THEN
    RAISE EXCEPTION 'Declaratively owned secret cannot be changed' USING ERRCODE = '23514';
  END IF;
  FOR field IN SELECT jsonb_object_keys(binding.fields) LOOP
    column_name := lower(regexp_replace(field, '([A-Z])', '_\1', 'g'));
    IF TG_ARGV[0] = 'agent' AND field = 'adapterConfig' AND NOT (binding.fields ? 'skills') THEN
      -- Native skill preferences share this column but are not owned by an omitted skills declaration.
      IF ((to_jsonb(NEW)->column_name) - 'paperclipSkillSync') IS DISTINCT FROM
         ((to_jsonb(OLD)->column_name) - 'paperclipSkillSync') THEN
        RAISE EXCEPTION 'Declaratively owned field cannot be changed' USING ERRCODE = '23514';
      END IF;
    ELSIF (to_jsonb(NEW)->column_name) IS DISTINCT FROM (to_jsonb(OLD)->column_name) THEN
      RAISE EXCEPTION 'Declaratively owned field cannot be changed' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  IF NOT binding.enabled AND TG_ARGV[0] IN ('agent', 'company', 'routine')
    AND (to_jsonb(NEW)->>'status') NOT IN ('paused', 'terminated', 'archived') THEN
    RAISE EXCEPTION 'Declaratively disabled resource cannot be resumed' USING ERRCODE = '23514';
  END IF;
  IF NOT binding.enabled AND (
    (TG_ARGV[0] = 'schedule' AND to_jsonb(NEW)->>'enabled' = 'true') OR
    (TG_ARGV[0] = 'secret' AND to_jsonb(NEW)->>'status' = 'active') OR
    (TG_ARGV[0] = 'taskBridge' AND to_jsonb(NEW)->>'revoked_at' IS NULL)
  ) THEN
    RAISE EXCEPTION 'Declaratively disabled resource cannot be resumed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
END;
$migration$;
