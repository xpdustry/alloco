import { Ids } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  `CREATE TABLE installation (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      id TEXT NOT NULL CHECK (id GLOB 'ins_*'),
      event_seq INTEGER NOT NULL DEFAULT 0 CHECK (event_seq >= 0),
      gateway_revision INTEGER NOT NULL DEFAULT 0 CHECK (gateway_revision >= 0),
      build_settings_revision INTEGER NOT NULL DEFAULT 1 CHECK (build_settings_revision >= 1),
      -- The last seq a backup took, when its copy was taken: see the backup_seq trigger.
      backup_seq INTEGER NOT NULL DEFAULT 0 CHECK (backup_seq >= 0),
      key_fingerprint TEXT CHECK (key_fingerprint GLOB '[0-9a-f]*' AND length(key_fingerprint) = 64),
      health_checks_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(health_checks_json)),
      settings_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings_json)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    , domain_settings_revision INTEGER NOT NULL DEFAULT 1
       CHECK (domain_settings_revision >= 1), start_settings_revision INTEGER NOT NULL DEFAULT 1 CHECK (start_settings_revision >= 1), docker_hub_secret_version_id TEXT
     REFERENCES secret_version (id), docker_hub_username TEXT
     CHECK ((docker_hub_username IS NULL) = (docker_hub_secret_version_id IS NULL)), docker_hub_revision INTEGER NOT NULL DEFAULT 1
     CHECK (docker_hub_revision >= 1), node_settings_json TEXT
     CHECK (node_settings_json IS NULL OR json_valid(node_settings_json)), node_settings_revision INTEGER NOT NULL DEFAULT 1
     CHECK (node_settings_revision >= 1), otlp_headers_secret_version_id TEXT
     REFERENCES secret_version (id), node_applied_json TEXT
     CHECK (node_applied_json IS NULL OR json_valid(node_applied_json)), master_key_backed_up_at INTEGER, offsite_backups_json TEXT
   CHECK (offsite_backups_json IS NULL OR json_valid(offsite_backups_json))) STRICT`,
  `CREATE TABLE bootstrap_token (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      code_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      used_at INTEGER
    ) STRICT`,
  `CREATE TABLE person (
      id TEXT PRIMARY KEY CHECK (id GLOB 'per_*'),
      username TEXT NOT NULL,
      password_hash TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      disabled_at INTEGER,
      deactivated_at INTEGER
    ) STRICT`,
  `CREATE TABLE session (
      id TEXT PRIMARY KEY CHECK (id GLOB 'ses_*'),
      person_id TEXT NOT NULL REFERENCES person (id),
      secret_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      user_agent TEXT,
      ip TEXT
    , viewing_person_id TEXT REFERENCES person (id), viewing_until INTEGER
        CHECK ((viewing_until IS NULL) = (viewing_person_id IS NULL))) STRICT`,
  `CREATE TABLE organisation (
      id TEXT PRIMARY KEY CHECK (id GLOB 'org_*'),
      name TEXT NOT NULL,
      budget_cpu_millis INTEGER CHECK (budget_cpu_millis IS NULL OR budget_cpu_millis >= 0),
      budget_memory_bytes INTEGER CHECK (budget_memory_bytes IS NULL OR budget_memory_bytes >= 0),
      budget_disk_bytes INTEGER CHECK (budget_disk_bytes IS NULL OR budget_disk_bytes >= 0),
      recipes_only INTEGER NOT NULL DEFAULT 0 CHECK (recipes_only IN (0, 1)),
      allowed_recipe_ids_json TEXT
        CHECK (allowed_recipe_ids_json IS NULL OR json_valid(allowed_recipe_ids_json)),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    ) STRICT`,
  `CREATE TABLE port_range (
      id TEXT PRIMARY KEY CHECK (id GLOB 'rng_*'),
      organisation_id TEXT NOT NULL REFERENCES organisation (id),
      from_port INTEGER NOT NULL CHECK (from_port BETWEEN 1 AND 65535),
      to_port INTEGER NOT NULL CHECK (to_port BETWEEN from_port AND 65535),
      created_at INTEGER NOT NULL,
      released_at INTEGER
    ) STRICT`,
  `CREATE TABLE role (
      id TEXT PRIMARY KEY CHECK (id GLOB 'rol_*'),
      organisation_id TEXT REFERENCES organisation (id),
      name TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    , permissions_json TEXT NOT NULL DEFAULT '[]'
       CHECK (json_valid(permissions_json) AND json_type(permissions_json) = 'array')
       CHECK (organisation_id IS NULL OR (permissions_json NOT GLOB '*"node.*'
         AND permissions_json NOT GLOB '*"people.*'))) STRICT`,
  `CREATE TABLE token (
      id TEXT PRIMARY KEY CHECK (id GLOB 'tok_*'),
      person_id TEXT NOT NULL REFERENCES person (id),
      name TEXT NOT NULL,
      secret_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      expires_at INTEGER,
      revoked_at INTEGER,
      parent_token_id TEXT REFERENCES token (id)
    , follows_owner INTEGER NOT NULL DEFAULT 0
       CHECK (follows_owner IN (0, 1)), expiry_warned_for INTEGER, expiry_lapsed_for INTEGER) STRICT`,
  `CREATE TABLE project (
      id TEXT PRIMARY KEY CHECK (id GLOB 'prj_*'),
      organisation_id TEXT NOT NULL REFERENCES organisation (id),
      name TEXT NOT NULL,
      subnet TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      -- The last revision any of its variables took: see the variable_revision triggers.
      variables_seq INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    , look_json TEXT CHECK (look_json IS NULL OR json_valid(look_json))) STRICT`,
  `CREATE TABLE recipe (
      id TEXT PRIMARY KEY CHECK (id GLOB 'rcp_*'),
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      share_groups_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(share_groups_json)),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    , builtin_hash TEXT) STRICT`,
  `CREATE TABLE recipe_revision (
      id TEXT PRIMARY KEY CHECK (id GLOB 'rcv_*'),
      recipe_id TEXT NOT NULL REFERENCES recipe (id),
      number INTEGER NOT NULL CHECK (number >= 1),
      yaml TEXT NOT NULL,
      hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (recipe_id, number)
    ) STRICT`,
  `CREATE TABLE unit (
      id TEXT PRIMARY KEY CHECK (id GLOB 'unt_*'),
      project_id TEXT NOT NULL REFERENCES project (id),
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('app', 'game')),
      recipe_id TEXT REFERENCES recipe (id),
      -- The image the unit's recipe runs, when it offers a choice: NULL runs the recipe's default.
      runtime_image TEXT,
      bridge_ip TEXT NOT NULL,
      limits_json TEXT NOT NULL CHECK (json_valid(limits_json)),
      wanted_state TEXT NOT NULL CHECK (wanted_state IN ('running', 'stopped')),
      desired_spec_id TEXT REFERENCES effective_spec (id),
      applied_spec_id TEXT REFERENCES effective_spec (id),
      applied_container_id TEXT,
      applied_config TEXT,
      applied_limits_json TEXT CHECK (applied_limits_json IS NULL OR json_valid(applied_limits_json)),
      observed_state TEXT,
      observed_cause TEXT,
      observed_run_id TEXT REFERENCES run (id),
      observed_at INTEGER,
      -- 1 from a boot until Docker is read again: what observed_state says is from before it.
      observed_unconfirmed INTEGER NOT NULL DEFAULT 0 CHECK (observed_unconfirmed IN (0, 1)),
      revision INTEGER NOT NULL DEFAULT 1,
      -- The last revision any of its variables took: see the variable_revision triggers.
      variables_seq INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    ) STRICT`,
  `CREATE TABLE unit_dependency (
      unit_id TEXT NOT NULL REFERENCES unit (id),
      starts_after_unit_id TEXT NOT NULL REFERENCES unit (id),
      PRIMARY KEY (unit_id, starts_after_unit_id),
      CHECK (unit_id <> starts_after_unit_id)
    ) STRICT`,
  `CREATE TABLE unit_port (
      id TEXT PRIMARY KEY CHECK (id GLOB 'prt_*'),
      unit_id TEXT NOT NULL REFERENCES unit (id),
      container_port INTEGER NOT NULL CHECK (container_port BETWEEN 1 AND 65535),
      protocol TEXT NOT NULL CHECK (protocol IN ('tcp', 'udp')),
      http INTEGER NOT NULL DEFAULT 0 CHECK (http IN (0, 1)),
      created_at INTEGER NOT NULL,
      UNIQUE (unit_id, container_port, protocol)
    ) STRICT`,
  `CREATE TABLE port_claim (
      host_port INTEGER NOT NULL CHECK (host_port BETWEEN 1 AND 65535),
      protocol TEXT NOT NULL CHECK (protocol IN ('tcp', 'udp')),
      port_id TEXT NOT NULL REFERENCES unit_port (id),
      created_at INTEGER NOT NULL,
      PRIMARY KEY (host_port, protocol)
    ) STRICT`,
  `CREATE TABLE domain_claim (
      id TEXT PRIMARY KEY CHECK (id GLOB 'dom_*'),
      port_id TEXT NOT NULL REFERENCES unit_port (id),
      kind TEXT NOT NULL CHECK (kind IN ('http', 'direct')),
      hostname TEXT NOT NULL,
      verification_token TEXT
        CHECK (verification_token NOT GLOB '*[^0-9a-f]*' AND length(verification_token) = 32),
      verified_at INTEGER,
      route_revision INTEGER NOT NULL DEFAULT 0,
      acme_state TEXT CHECK (acme_state IN ('waiting_for_dns', 'active')),
      dns_integration_id TEXT REFERENCES integration (id),
      origin_lock INTEGER NOT NULL DEFAULT 0 CHECK (origin_lock IN (0, 1)),
      dns_lost_at INTEGER,
      dns_lost_detail TEXT,
      -- Whether alloco keeps the name's records at Cloudflare, and where they stand.
      dns_provision INTEGER NOT NULL DEFAULT 0 CHECK (dns_provision IN (0, 1)),
      dns_proxied INTEGER NOT NULL DEFAULT 0 CHECK (dns_proxied IN (0, 1)),
      dns_state TEXT CHECK (dns_state IN ('pending', 'synced', 'conflict', 'failed')),
      dns_detail TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, verification_method TEXT CHECK (verification_method IN
       ('txt', 'cloudflare', 'zone', 'org_override', 'first_claim', 'manual')), verification_zone TEXT, verification_by TEXT, last_check_json TEXT
       CHECK (last_check_json IS NULL OR json_valid(last_check_json)), held_at INTEGER CHECK (held_at IS NULL OR kind = 'direct'), redirect_to TEXT
     CHECK (redirect_to IS NULL OR kind = 'http'), redirect_status INTEGER
     CHECK (redirect_status IN (301, 302, 307, 308)), redirect_preserve_path INTEGER
     CHECK (redirect_preserve_path IN (0, 1)
       AND (redirect_to IS NULL) = (redirect_status IS NULL)
       AND (redirect_to IS NULL) = (redirect_preserve_path IS NULL)), primary_at INTEGER,
      CHECK (kind <> 'http' OR (verification_token IS NOT NULL AND acme_state IS NOT NULL)),
      CHECK (kind <> 'direct' OR (verification_token IS NULL AND verified_at IS NULL
        AND acme_state IS NULL AND route_revision = 0 AND origin_lock = 0 AND dns_lost_at IS NULL
        AND dns_integration_id IS NOT NULL AND dns_provision = 1 AND dns_proxied = 0)),
      CHECK ((acme_state = 'active') = (verified_at IS NOT NULL)),
      CHECK ((dns_lost_at IS NULL) = (dns_lost_detail IS NULL)),
      CHECK (dns_lost_at IS NULL OR acme_state = 'active'),
      CHECK (dns_provision = 0 OR dns_integration_id IS NOT NULL),
      CHECK (dns_proxied = 0 OR dns_provision = 1),
      CHECK ((dns_provision = 1) = (dns_state IS NOT NULL))
    ) STRICT`,
  `CREATE TABLE dns_record (
      id TEXT PRIMARY KEY CHECK (id GLOB 'dnr_*'),
      domain_id TEXT NOT NULL CHECK (domain_id GLOB 'dom_*'),
      integration_id TEXT NOT NULL REFERENCES integration (id),
      zone_id TEXT NOT NULL,
      record_id TEXT,
      type TEXT NOT NULL CHECK (type IN ('A', 'AAAA', 'TXT')),
      name TEXT NOT NULL,
      content TEXT NOT NULL,
      proxied INTEGER NOT NULL CHECK (proxied IN (0, 1)),
      created_at INTEGER NOT NULL,
      UNIQUE (domain_id, integration_id, type, name)
    ) STRICT`,
  `CREATE TABLE gateway_fence (
      kind TEXT NOT NULL CHECK (kind IN ('address', 'hostname')),
      value TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      PRIMARY KEY (kind, value)
    ) STRICT`,
  `CREATE TABLE effective_spec (
      id TEXT PRIMARY KEY CHECK (id GLOB 'spc_*'),
      unit_id TEXT NOT NULL REFERENCES unit (id),
      recipe_revision_id TEXT REFERENCES recipe_revision (id),
      -- The image the spec names, and the digest it resolved to.
      image_ref TEXT NOT NULL,
      image_digest TEXT NOT NULL,
      spec_json TEXT NOT NULL CHECK (json_valid(spec_json)),
      hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (unit_id, hash)
    ) STRICT`,
  `CREATE TABLE backup_policy (
      id TEXT PRIMARY KEY CHECK (id GLOB 'bpl_*'),
      organisation_id TEXT NOT NULL REFERENCES organisation (id),
      name TEXT NOT NULL,
      tiers_json TEXT NOT NULL CHECK (json_valid(tiers_json)),
      destination_json TEXT NOT NULL CHECK (json_valid(destination_json)),
      -- The S3 integration destination_json names, while the policy lives: a deleted policy lets go.
      destination_integration_id TEXT GENERATED ALWAYS AS (
        CASE WHEN deleted_at IS NULL THEN destination_json ->> '$.integrationId' END
      ) STORED REFERENCES integration (id),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    ) STRICT`,
  `CREATE TABLE volume (
      id TEXT PRIMARY KEY CHECK (id GLOB 'vol_*'),
      project_id TEXT NOT NULL REFERENCES project (id),
      name TEXT NOT NULL,
      cap_bytes INTEGER NOT NULL CHECK (cap_bytes >= 0),
      backup_policy_id TEXT REFERENCES backup_policy (id),
      -- Its backups hold the managed files alloco writes into it, rendered secrets included.
      backup_managed_files INTEGER NOT NULL DEFAULT 0 CHECK (backup_managed_files IN (0, 1)),
      owner_uid INTEGER CHECK (owner_uid >= 0),
      owner_gid INTEGER CHECK (owner_gid >= 0),
      share_group_gid INTEGER CHECK (share_group_gid >= 0),
      -- The safety backup taken before a restore that began to change the volume and that no
      -- restore has succeeded since: retention never deletes it.
      restore_safety_id TEXT REFERENCES backup (id) ON DELETE SET NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      backups_not_needed INTEGER NOT NULL DEFAULT 0
      CHECK (backups_not_needed = 0 OR (backups_not_needed = 1 AND backup_policy_id IS NULL)),
      backups_elsewhere INTEGER NOT NULL DEFAULT 0
      CHECK (backups_elsewhere = 0 OR (backups_elsewhere = 1 AND backups_not_needed = 1)),
      interrupted_write TEXT,
      CHECK ((owner_uid IS NULL) = (owner_gid IS NULL))
    ) STRICT`,
  `CREATE TABLE volume_allocation (
      id TEXT PRIMARY KEY CHECK (id GLOB 'val_*'),
      volume_id TEXT NOT NULL REFERENCES volume (id),
      directory TEXT NOT NULL,
      quota_project_id INTEGER CHECK (quota_project_id BETWEEN 1 AND 1073741823),
      preparation_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(preparation_json)),
      created_at INTEGER NOT NULL,
      released_at INTEGER
    ) STRICT`,
  `CREATE TABLE mount (
      unit_id TEXT NOT NULL REFERENCES unit (id),
      volume_id TEXT NOT NULL REFERENCES volume (id),
      target TEXT NOT NULL,
      read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
      PRIMARY KEY (unit_id, volume_id),
      UNIQUE (unit_id, target)
    ) STRICT`,
  `CREATE TABLE managed_file (
      id TEXT PRIMARY KEY CHECK (id GLOB 'mfl_*'),
      unit_id TEXT NOT NULL REFERENCES unit (id),
      target TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('text', 'binary')),
      executable INTEGER NOT NULL DEFAULT 0 CHECK (executable IN (0, 1)),
      rendered_secret INTEGER NOT NULL DEFAULT 0 CHECK (rendered_secret IN (0, 1)),
      content TEXT,
      blob_ref TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (unit_id, target),
      CHECK ((kind = 'text') = (content IS NOT NULL)),
      CHECK ((kind = 'binary') = (blob_ref IS NOT NULL))
    ) STRICT`,
  `CREATE TABLE file_redaction (
      id INTEGER PRIMARY KEY,
      unit_id TEXT NOT NULL REFERENCES unit (id),
      volume_id TEXT NOT NULL REFERENCES volume (id),
      rel_path TEXT NOT NULL CHECK (rel_path <> ''),
      redacted_content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (unit_id, volume_id, rel_path)
    ) STRICT`,
  `CREATE TABLE key_patch (
      unit_id TEXT NOT NULL REFERENCES unit (id),
      target TEXT NOT NULL,
      format TEXT NOT NULL,
      entries_json TEXT NOT NULL CHECK (json_valid(entries_json)),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (unit_id, target)
    ) STRICT`,
  `CREATE TABLE secret_version (
      id TEXT PRIMARY KEY CHECK (id GLOB 'scv_*'),
      scope TEXT NOT NULL CHECK (scope = 'node' OR scope GLOB 'org:org_*'),
      key_name TEXT NOT NULL,
      envelope BLOB NOT NULL,
      digest TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT`,
  `CREATE TABLE variable (
      id TEXT PRIMARY KEY CHECK (id GLOB 'var_*'),
      project_id TEXT REFERENCES project (id),
      unit_id TEXT REFERENCES unit (id),
      key TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('value', 'secret')),
      value TEXT,
      secret_version_id TEXT REFERENCES secret_version (id),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK ((project_id IS NULL) <> (unit_id IS NULL)),
      CHECK ((kind = 'value') = (value IS NOT NULL)),
      CHECK ((kind = 'secret') = (secret_version_id IS NOT NULL))
    ) STRICT`,
  `CREATE TABLE run (
      id TEXT PRIMARY KEY CHECK (id GLOB 'run_*'),
      unit_id TEXT NOT NULL REFERENCES unit (id),
      container_id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation >= 0),
      started_at INTEGER NOT NULL,
      engine_started_at TEXT NOT NULL CHECK (engine_started_at GLOB '[0-9]*'),
      exited_at INTEGER,
      exit_code INTEGER,
      oom_killed INTEGER NOT NULL DEFAULT 0 CHECK (oom_killed IN (0, 1)),
      cause TEXT,
      first_seq INTEGER CHECK (first_seq >= 1),
      last_seq INTEGER CHECK (last_seq >= 0), ready_at INTEGER, ready_probe_json TEXT CHECK (ready_probe_json IS NULL OR json_valid(ready_probe_json)), ready_by INTEGER,
      UNIQUE (container_id, engine_started_at)
    ) STRICT`,
  `CREATE TABLE stop_intent (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      unit_id TEXT NOT NULL REFERENCES unit (id),
      container_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      recorded_at INTEGER NOT NULL,
      ended_at INTEGER
    ) STRICT`,
  `CREATE TABLE metric_rollup (
      unit_id TEXT NOT NULL REFERENCES unit (id),
      bucket INTEGER NOT NULL,
      cpu_nanos INTEGER NOT NULL,
      memory_bytes_max INTEGER NOT NULL,
      rx_bytes INTEGER NOT NULL,
      tx_bytes INTEGER NOT NULL,
      read_bytes INTEGER NOT NULL,
      written_bytes INTEGER NOT NULL,
      PRIMARY KEY (unit_id, bucket)
    ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE operation (
      id TEXT PRIMARY KEY CHECK (id GLOB 'op_*'),
      kind TEXT NOT NULL,
      actor TEXT NOT NULL,
      state TEXT NOT NULL
        CHECK (state IN ('running', 'needs_attention', 'done', 'failed', 'cancelled')),
      -- Where the operation's events and history are filed.
      scope TEXT NOT NULL CHECK (scope = 'node' OR scope GLOB 'org:org_*'
        OR scope GLOB 'project:prj_*' OR scope GLOB 'unit:unt_*' OR scope GLOB 'person:per_*'),
      -- The volume a backup, restore or preparation acts on.
      volume_id TEXT CHECK (volume_id GLOB 'vol_*'),
      -- The backup a restore reads: it stays 'done' while the operation is unfinished.
      source_backup_id TEXT CHECK (source_backup_id GLOB 'bak_*'),
      -- The hash of a direct change's request: a repeat while it runs gets this operation back.
      request_key TEXT,
      input_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(input_json)),
      error TEXT,
      created_at INTEGER NOT NULL,
      finished_at INTEGER,
      CHECK ((state IN ('done', 'failed', 'cancelled')) = (finished_at IS NOT NULL))
    ) STRICT`,
  `CREATE TABLE operation_step (
      operation_id TEXT NOT NULL REFERENCES operation (id),
      idx INTEGER NOT NULL CHECK (idx >= 0),
      tag TEXT NOT NULL,
      state TEXT NOT NULL
        CHECK (state IN ('waiting', 'running', 'needs_attention', 'done', 'failed', 'cancelled')),
      checkpoint_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(checkpoint_json)),
      writer_states_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(writer_states_json)),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      deadline_at INTEGER,
      started_at INTEGER,
      finished_at INTEGER,
      PRIMARY KEY (operation_id, idx)
    ) STRICT`,
  `CREATE TABLE operation_lock (
      resource_key TEXT PRIMARY KEY
        CHECK (resource_key GLOB 'unit:unt_*' OR resource_key GLOB 'vol:vol_*'
          OR resource_key = 'node:builds'),
      operation_id TEXT NOT NULL REFERENCES operation (id),
      acquired_at INTEGER NOT NULL
    ) STRICT`,
  `CREATE TABLE share (
      id TEXT PRIMARY KEY CHECK (id GLOB 'shr_*'),
      source_organisation_id TEXT NOT NULL REFERENCES organisation (id),
      scope TEXT NOT NULL CHECK (scope GLOB 'org:org_*' OR scope GLOB 'project:prj_*' OR scope GLOB 'unit:unt_*'),
      receiving_organisation_id TEXT NOT NULL REFERENCES organisation (id),
      created_at INTEGER NOT NULL,
      revoked_at INTEGER
    ) STRICT`,
  `CREATE TABLE health_finding (
      id TEXT PRIMARY KEY CHECK (id GLOB '[a-z]*'),
      check_json TEXT NOT NULL CHECK (json_valid(check_json))
    ) STRICT`,
  `CREATE TABLE integration (
      id TEXT PRIMARY KEY CHECK (id GLOB 'int_*'),
      organisation_id TEXT NOT NULL REFERENCES organisation (id),
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      address TEXT NOT NULL,
      access_key_id TEXT CHECK ((kind = 's3') = (access_key_id IS NOT NULL)),
      credential_secret_version_id TEXT REFERENCES secret_version (id),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, zone_status TEXT, zone_status_at INTEGER, username TEXT
     CHECK ((kind = 'registry') = (username IS NOT NULL)), discord_runs INTEGER NOT NULL DEFAULT 0
     CHECK (discord_runs IN (0, 1)), discord_deploys INTEGER NOT NULL DEFAULT 0
     CHECK (discord_deploys IN (0, 1)), discord_ping_users TEXT NOT NULL DEFAULT '[]', discord_ping_roles TEXT NOT NULL DEFAULT '[]', discord_history_seq INTEGER NOT NULL DEFAULT 0, delivered_at INTEGER, delivery_error TEXT, delivery_stopped INTEGER NOT NULL DEFAULT 0
     CHECK (delivery_stopped IN (0, 1)),
      UNIQUE (organisation_id, name)
    ) STRICT`,
  `CREATE TABLE build (
      id TEXT PRIMARY KEY CHECK (id GLOB 'bld_*'),
      project_id TEXT NOT NULL REFERENCES project (id),
      repository TEXT NOT NULL CHECK (repository GLOB 'https://?*' AND length(repository) <= 2048),
      ref TEXT NOT NULL CHECK (length(ref) BETWEEN 1 AND 255),
      context TEXT NOT NULL DEFAULT '.' CHECK (length(context) <= 255 AND context NOT GLOB '/*'
        AND context NOT GLOB '*..*'),
      dockerfile TEXT NOT NULL DEFAULT 'Dockerfile' CHECK (length(dockerfile) BETWEEN 1 AND 255
        AND dockerfile NOT GLOB '/*' AND dockerfile NOT GLOB '*..*'),
      integration_id TEXT REFERENCES integration (id) ON DELETE SET NULL,
      operation_id TEXT NOT NULL UNIQUE CHECK (operation_id GLOB 'op_*'),
      actor TEXT NOT NULL,
      commit_sha TEXT CHECK (commit_sha IS NULL OR (length(commit_sha) IN (40, 64)
        AND commit_sha NOT GLOB '*[^0-9a-f]*')),
      image_id TEXT CHECK (image_id IS NULL OR (image_id GLOB 'sha256:*' AND length(image_id) = 71
        AND substr(image_id, 8) NOT GLOB '*[^0-9a-f]*')),
      manifest_digest TEXT CHECK (manifest_digest IS NULL OR (manifest_digest GLOB 'sha256:*'
        AND length(manifest_digest) = 71 AND substr(manifest_digest, 8) NOT GLOB '*[^0-9a-f]*')),
      image_bytes INTEGER CHECK (image_bytes >= 0),
      outcome TEXT CHECK (outcome IN ('succeeded', 'failed', 'cancelled')),
      error TEXT,
      cancel_requested_at INTEGER,
      image_removed_at INTEGER,
      created_at INTEGER NOT NULL,
      finished_at INTEGER,
      CHECK ((outcome IS NULL) = (finished_at IS NULL)),
      CHECK (outcome <> 'succeeded' OR (commit_sha IS NOT NULL AND image_id IS NOT NULL
        AND image_bytes IS NOT NULL)),
      CHECK (image_removed_at IS NULL OR outcome = 'succeeded')
    ) STRICT`,
  `CREATE TABLE build_quota (
      owner_id TEXT PRIMARY KEY CHECK (owner_id GLOB 'bld_*' OR owner_id GLOB 'prj_*'),
      quota_project_id INTEGER NOT NULL UNIQUE
        CHECK (quota_project_id BETWEEN 1073741824 AND 4294967294),
      created_at INTEGER NOT NULL
    ) STRICT`,
  `CREATE TABLE upload (
      id TEXT PRIMARY KEY CHECK (id GLOB 'upl_*'),
      volume_id TEXT NOT NULL REFERENCES volume (id),
      unit_id TEXT NOT NULL REFERENCES unit (id),
      path TEXT NOT NULL,
      offset_bytes INTEGER NOT NULL DEFAULT 0 CHECK (offset_bytes >= 0),
      total_bytes INTEGER CHECK (total_bytes >= 0),
      -- What completing may replace: the file at this version, or nothing at all when NULL.
      if_match TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      completed_at INTEGER
    ) STRICT`,
  `CREATE TABLE "membership" (
      id TEXT PRIMARY KEY CHECK (id GLOB 'mem_*'),
      person_id TEXT NOT NULL REFERENCES person (id),
      role_id TEXT NOT NULL REFERENCES role (id),
      scope TEXT NOT NULL CHECK (scope = 'node' OR scope GLOB 'org:org_*' OR scope GLOB 'project:prj_*'
    OR scope GLOB 'unit:unt_*'),
      created_at INTEGER NOT NULL,
      UNIQUE (person_id, scope)
    ) STRICT`,
  `CREATE TABLE "invite" (
      id TEXT PRIMARY KEY CHECK (id GLOB 'inv_*'),
      organisation_id TEXT REFERENCES organisation (id),
      role_id TEXT NOT NULL REFERENCES role (id),
      scope TEXT NOT NULL CHECK (scope = 'node' OR scope GLOB 'org:org_*' OR scope GLOB 'project:prj_*'
    OR scope GLOB 'unit:unt_*'),
      code_hash TEXT NOT NULL,
      created_by_person_id TEXT NOT NULL REFERENCES person (id),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      used_by_person_id TEXT REFERENCES person (id),
      withdrawn_at INTEGER, additional_scopes_json TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(additional_scopes_json)),
      CHECK ((scope = 'node') = (organisation_id IS NULL))
    ) STRICT`,
  `CREATE TABLE domain_zone (
      zone TEXT PRIMARY KEY,
      organisation_id TEXT NOT NULL REFERENCES organisation (id),
      verified_at INTEGER NOT NULL
    ) STRICT`,
  `CREATE TABLE "alert" (
    id TEXT PRIMARY KEY CHECK (id GLOB 'alr_*'),
    kind TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
    scope TEXT NOT NULL CHECK (
      scope = 'node' OR scope GLOB 'org:org_*' OR scope GLOB 'project:prj_*'
        OR scope GLOB 'unit:unt_*' OR scope GLOB 'person:per_*'
    ),
    -- What the condition is about: with kind, what one open alert stands for.
    subject TEXT NOT NULL,
    summary TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
    -- Other units the condition is about, by id: each reader is shown the names of those they may
    -- see as they read it, so no name from another scope is ever stored.
    related_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(related_json)),
    occurrences INTEGER NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
    raised_at INTEGER NOT NULL,
    last_raised_at INTEGER NOT NULL,
    acknowledged_at INTEGER,
    acknowledged_by TEXT,
    resolved_at INTEGER
  ) STRICT`,
  `CREATE TABLE build_arg (
      build_id TEXT NOT NULL REFERENCES build (id) ON DELETE CASCADE,
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 128
        AND name NOT GLOB '*[^A-Za-z0-9_]*' AND name NOT GLOB '[0-9]*'),
      value TEXT,
      secret_version_id TEXT REFERENCES secret_version (id),
      CHECK ((value IS NULL) <> (secret_version_id IS NULL)),
      PRIMARY KEY (build_id, name)
    ) STRICT, WITHOUT ROWID`,
  `CREATE TABLE domain_route (
      claim_id TEXT NOT NULL REFERENCES domain_claim (id),
      path TEXT NOT NULL COLLATE NOCASE CHECK (path GLOB '/*/[*]'),
      port_id TEXT NOT NULL REFERENCES unit_port (id),
      strip_prefix INTEGER NOT NULL CHECK (strip_prefix IN (0, 1)),
      PRIMARY KEY (claim_id, path)
    ) STRICT`,
  `CREATE TABLE domain_approval (
      organisation_id TEXT PRIMARY KEY REFERENCES organisation (id),
      hostnames_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(hostnames_json)),
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
      updated_at INTEGER NOT NULL
    ) STRICT`,
  `CREATE TABLE "backup" (
      id TEXT PRIMARY KEY CHECK (id GLOB 'bak_*'),
      project_id TEXT NOT NULL REFERENCES project (id),
      backup_policy_id TEXT REFERENCES backup_policy (id),
      -- The volume backed up, and its name then: it may be gone since.
      volume_id TEXT NOT NULL REFERENCES volume (id),
      volume_name TEXT NOT NULL,
      destination_json TEXT NOT NULL CHECK (json_valid(destination_json)),
      -- The S3 integration destination_json names: the archive is reached through it until the row
      -- goes, so the integration stays until then.
      destination_integration_id TEXT GENERATED ALWAYS AS (
        destination_json ->> '$.integrationId'
      ) STORED REFERENCES integration (id),
      -- 'export' and 'uploaded' are transfers kept on the node for a while, never restore points
      -- alloco took: an export is a copy for download, an upload an archive someone sent.
      kind TEXT NOT NULL CHECK (kind IN ('scheduled', 'manual', 'safety', 'export', 'uploaded')),
      -- What the archive is, as stored. NULL only while an upload arrives.
      format TEXT CHECK (format IN ('tar', 'tar.gz', 'tar.bz2', 'tar.xz', 'tar.zst', 'zip')),
      object_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed', 'deleting', 'missing')),
      -- For an arriving upload, its declared length: it is done only once exactly that arrived.
      size_bytes INTEGER CHECK (size_bytes >= 0),
      sha256 TEXT,
      -- Whether its copy held the volume's managed files: its volume's setting when it was taken.
      managed_files INTEGER NOT NULL DEFAULT 0 CHECK (managed_files IN (0, 1)),
      -- The actor who sent an upload.
      uploaded_by TEXT,
      -- The order backups were taken in, whatever the wall clock said: allocated from
      -- installation.backup_seq when the copy finishes.
      seq INTEGER UNIQUE,
      created_at INTEGER NOT NULL,
      finished_at INTEGER,
      -- When a transfer is deleted.
      expires_at INTEGER,
      unsaved INTEGER NOT NULL DEFAULT 0 CHECK (unsaved IN (0, 1)),
      CHECK (state NOT IN ('done', 'missing')
        OR (size_bytes IS NOT NULL AND sha256 IS NOT NULL AND format IS NOT NULL)),
      CHECK ((kind IN ('export', 'uploaded')) = (expires_at IS NOT NULL)),
      CHECK ((kind = 'uploaded') = (uploaded_by IS NOT NULL)),
      CHECK (kind NOT IN ('export', 'uploaded') OR (backup_policy_id IS NULL AND managed_files = 0
        AND destination_json ->> '$.kind' = 'local'))
    ) STRICT`,
  `CREATE TABLE "history_entry" (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE CHECK (id GLOB 'aud_*'),
      at INTEGER NOT NULL,
      organisation_id TEXT,
      project_id TEXT,
      unit_id TEXT,
      actor TEXT NOT NULL,
      verb TEXT NOT NULL,
      targets_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(targets_json)),
      detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
      operation_id TEXT,
      -- The deepest place the entry is filed under, the node for none.
      place TEXT GENERATED ALWAYS AS (CASE
        WHEN unit_id IS NOT NULL THEN 'unit:' || unit_id
        WHEN project_id IS NOT NULL THEN 'project:' || project_id
        WHEN organisation_id IS NOT NULL THEN 'org:' || organisation_id
        ELSE 'node' END) VIRTUAL
    ) STRICT
  `,
  `CREATE TABLE discord_message (
      integration_id TEXT NOT NULL REFERENCES integration (id) ON DELETE CASCADE,
      alert_id TEXT NOT NULL REFERENCES alert (id) ON DELETE CASCADE,
      -- NULL once the message was deleted in Discord, or never sent because it was too late.
      message_id TEXT,
      sent_state TEXT NOT NULL CHECK (sent_state IN ('open', 'acknowledged', 'resolved')),
      sent_occurrences INTEGER NOT NULL CHECK (sent_occurrences >= 1),
      PRIMARY KEY (integration_id, alert_id)
    ) STRICT`,
  `CREATE TABLE pin (
      seq INTEGER PRIMARY KEY,
      person_id TEXT NOT NULL REFERENCES person (id) ON DELETE CASCADE,
      project_id TEXT REFERENCES project (id) ON DELETE CASCADE,
      unit_id TEXT REFERENCES unit (id) ON DELETE CASCADE,
      path TEXT,
      CHECK ((project_id IS NULL) <> (unit_id IS NULL)),
      CHECK ((unit_id IS NULL) = (path IS NULL))
    ) STRICT`,
  `CREATE TABLE recipe_revision_rewrite (
      revision_id TEXT PRIMARY KEY REFERENCES recipe_revision (id),
      yaml TEXT NOT NULL,
      hash TEXT NOT NULL
    ) STRICT
  `,
  `CREATE TABLE "token_grant" (
      token_id TEXT NOT NULL REFERENCES token (id),
      scope TEXT NOT NULL CHECK (scope = 'node' OR scope GLOB 'org:org_*' OR scope GLOB 'project:prj_*'
    OR scope GLOB 'unit:unt_*'),
      -- A role, or one permission with no role: what a grant-extension link adds.
      role_id TEXT REFERENCES role (id),
      -- Which permissions there are is the catalog's to say, not the table's: it grows. The node's
      -- own are told by their names, and are held on the node alone.
      permission TEXT,
      created_at INTEGER NOT NULL,
      CHECK ((role_id IS NULL) <> (permission IS NULL)),
      CHECK (scope = 'node' OR permission IS NULL
        OR (permission NOT GLOB 'node.*' AND permission NOT GLOB 'people.*'))
    ) STRICT`,
  `CREATE UNIQUE INDEX person_username ON person (username) WHERE deactivated_at IS NULL`,
  `CREATE UNIQUE INDEX session_secret_hash ON session (secret_hash) WHERE revoked_at IS NULL`,
  `CREATE INDEX session_person ON session (person_id)`,
  `CREATE INDEX session_expires ON session (expires_at)`,
  `CREATE UNIQUE INDEX organisation_name ON organisation (name) WHERE deleted_at IS NULL`,
  `CREATE INDEX port_range_organisation ON port_range (organisation_id)`,
  `CREATE UNIQUE INDEX role_name ON role (coalesce(organisation_id, ''), name)
    WHERE deleted_at IS NULL`,
  `CREATE INDEX token_parent ON token (parent_token_id) WHERE parent_token_id IS NOT NULL`,
  `CREATE UNIQUE INDEX token_secret_hash ON token (secret_hash) WHERE revoked_at IS NULL`,
  `CREATE INDEX token_person ON token (person_id)`,
  `CREATE UNIQUE INDEX project_name ON project (organisation_id, name) WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX project_subnet ON project (subnet) WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX recipe_slug ON recipe (slug) WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX unit_name ON unit (project_id, name) WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX unit_bridge_ip ON unit (project_id, bridge_ip) WHERE deleted_at IS NULL`,
  `CREATE INDEX unit_recipe ON unit (recipe_id) WHERE deleted_at IS NULL`,
  `CREATE INDEX unit_dependency_starts_after ON unit_dependency (starts_after_unit_id)`,
  `CREATE INDEX port_claim_port ON port_claim (port_id)`,
  `CREATE INDEX domain_claim_hostname ON domain_claim (hostname)`,
  `CREATE INDEX domain_claim_port ON domain_claim (port_id)`,
  `CREATE INDEX domain_claim_integration ON domain_claim (dns_integration_id)
    WHERE dns_integration_id IS NOT NULL`,
  `CREATE UNIQUE INDEX dns_record_record ON dns_record (zone_id, record_id)
    WHERE record_id IS NOT NULL`,
  `CREATE INDEX dns_record_integration ON dns_record (integration_id)`,
  `CREATE UNIQUE INDEX backup_policy_name ON backup_policy (organisation_id, name)
    WHERE deleted_at IS NULL`,
  `CREATE INDEX backup_policy_integration ON backup_policy (destination_integration_id)
    WHERE destination_integration_id IS NOT NULL`,
  `CREATE UNIQUE INDEX volume_name ON volume (project_id, name) WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX volume_allocation_volume ON volume_allocation (volume_id)
    WHERE released_at IS NULL`,
  `CREATE UNIQUE INDEX volume_allocation_quota_project ON volume_allocation (quota_project_id)
    WHERE released_at IS NULL AND quota_project_id IS NOT NULL`,
  `CREATE INDEX mount_volume ON mount (volume_id)`,
  `CREATE INDEX file_redaction_volume ON file_redaction (volume_id)`,
  `CREATE UNIQUE INDEX variable_project_key ON variable (project_id, key)
    WHERE project_id IS NOT NULL`,
  `CREATE UNIQUE INDEX variable_unit_key ON variable (unit_id, key) WHERE unit_id IS NOT NULL`,
  `CREATE INDEX variable_secret_version ON variable (secret_version_id)
    WHERE secret_version_id IS NOT NULL`,
  `CREATE INDEX run_unit ON run (unit_id, started_at, id)`,
  `CREATE INDEX run_exited ON run (exited_at) WHERE exited_at IS NOT NULL`,
  `CREATE INDEX stop_intent_open ON stop_intent (unit_id) WHERE ended_at IS NULL`,
  `CREATE INDEX stop_intent_ended ON stop_intent (ended_at) WHERE ended_at IS NOT NULL`,
  `CREATE INDEX metric_rollup_bucket ON metric_rollup (bucket)`,
  `CREATE INDEX operation_active ON operation (state) WHERE finished_at IS NULL`,
  `CREATE INDEX operation_scope ON operation (scope, created_at, id)`,
  `CREATE INDEX operation_scope_state ON operation (scope, state, created_at, id)`,
  `CREATE INDEX operation_finished ON operation (finished_at) WHERE finished_at IS NOT NULL`,
  `CREATE INDEX operation_request_key ON operation (request_key)
    WHERE finished_at IS NULL AND request_key IS NOT NULL`,
  `CREATE INDEX operation_source_backup ON operation (source_backup_id)
    WHERE finished_at IS NULL AND source_backup_id IS NOT NULL`,
  `CREATE INDEX operation_failed_scheduled_backup ON operation (
      volume_id, coalesce(finished_at, created_at)
    ) WHERE kind = 'volume.backup' AND state = 'failed' AND actor = 'system'`,
  `CREATE INDEX operation_step_writers ON operation_step (operation_id)
    WHERE writer_states_json <> '[]'`,
  `CREATE INDEX operation_lock_operation ON operation_lock (operation_id)`,
  `CREATE UNIQUE INDEX share_receiver ON share (scope, receiving_organisation_id)
    WHERE revoked_at IS NULL`,
  `CREATE INDEX integration_secret_version ON integration (credential_secret_version_id)
    WHERE credential_secret_version_id IS NOT NULL`,
  `CREATE INDEX build_image ON build (image_id)
    WHERE image_id IS NOT NULL AND image_removed_at IS NULL`,
  `CREATE INDEX upload_expires ON upload (expires_at)`,
  `CREATE INDEX membership_scope ON membership (scope)`,
  `CREATE INDEX membership_role ON membership (role_id)`,
  `CREATE UNIQUE INDEX invite_code_hash ON invite (code_hash)
    WHERE used_at IS NULL AND withdrawn_at IS NULL`,
  `CREATE INDEX invite_expires ON invite (expires_at)`,
  `CREATE INDEX domain_zone_organisation ON domain_zone (organisation_id)`,
  `CREATE UNIQUE INDEX alert_open ON alert (kind, subject) WHERE resolved_at IS NULL`,
  `CREATE INDEX alert_scope ON alert (scope, raised_at, id)`,
  `CREATE INDEX alert_resolved ON alert (resolved_at) WHERE resolved_at IS NOT NULL`,
  `CREATE UNIQUE INDEX domain_claim_held_hostname ON domain_claim (hostname)
    WHERE verified_at IS NOT NULL OR held_at IS NOT NULL`,
  `CREATE UNIQUE INDEX integration_registry ON integration (organisation_id, address)
    WHERE kind = 'registry'`,
  `CREATE INDEX domain_route_port ON domain_route (port_id)`,
  `CREATE INDEX backup_project ON backup (project_id, created_at)`,
  `CREATE INDEX backup_volume ON backup (volume_id, seq)`,
  `CREATE INDEX backup_integration ON backup (destination_integration_id)
    WHERE destination_integration_id IS NOT NULL`,
  `CREATE UNIQUE INDEX backup_upload_arriving ON backup (volume_id)
    WHERE kind = 'uploaded' AND state = 'running'`,
  `CREATE INDEX backup_expiry ON backup (expires_at) WHERE expires_at IS NOT NULL`,
  `CREATE INDEX organisation_link ON organisation (substr(id, -10))`,
  `CREATE INDEX project_link ON project (substr(id, -10))`,
  `CREATE INDEX unit_link ON unit (substr(id, -10))`,
  `CREATE INDEX build_project ON build (project_id, created_at, id)`,
  `CREATE INDEX build_deployable ON build (project_id, created_at, id)
    WHERE outcome = 'succeeded' AND image_removed_at IS NULL
  `,
  `CREATE INDEX history_entry_place ON history_entry (place, at, seq)`,
  `CREATE INDEX history_entry_at ON history_entry (at)`,
  `CREATE INDEX discord_message_alert ON discord_message (alert_id)`,
  `CREATE UNIQUE INDEX pin_project ON pin (person_id, project_id) WHERE project_id IS NOT NULL`,
  `CREATE UNIQUE INDEX pin_file ON pin (person_id, unit_id, path) WHERE unit_id IS NOT NULL`,
  `CREATE UNIQUE INDEX token_grant_role_held ON token_grant (token_id, scope)
    WHERE role_id IS NOT NULL`,
  `CREATE UNIQUE INDEX token_grant_permission_held ON token_grant (token_id, scope, permission)
    WHERE permission IS NOT NULL`,
  `CREATE INDEX token_grant_token ON token_grant (token_id)`,
  `CREATE INDEX token_grant_role ON token_grant (role_id)`,
  `CREATE VIEW active_secret_ref (id) AS
   SELECT id FROM (
     SELECT secret_version_id AS id FROM variable
     UNION ALL
     SELECT credential_secret_version_id FROM integration
     UNION ALL
     SELECT docker_hub_secret_version_id FROM installation
     UNION ALL
     SELECT otlp_headers_secret_version_id FROM installation
     UNION ALL
     SELECT json_extract(node_applied_json, '$.otlpHeaders') FROM installation
     UNION ALL
     SELECT json_extract(node_settings_json, '$.systemBackupS3.secret') FROM installation
     UNION ALL
     SELECT secret_version_id FROM build_arg
     UNION ALL
     SELECT ref.value FROM operation, json_tree(operation.input_json) AS ref
     WHERE ref.type = 'text' AND operation.finished_at IS NULL
     UNION ALL
     SELECT ref.value FROM operation_step AS step
       JOIN operation ON operation.id = step.operation_id,
       json_tree(step.checkpoint_json) AS ref
     WHERE ref.type = 'text' AND operation.finished_at IS NULL
     UNION ALL
     SELECT ref.value FROM effective_spec
       JOIN unit ON unit.deleted_at IS NULL
         AND effective_spec.id IN (unit.desired_spec_id, unit.applied_spec_id),
       json_tree(effective_spec.spec_json) AS ref
     WHERE ref.type = 'text'
   )
   WHERE id GLOB 'scv_*'`,
  `CREATE TRIGGER port_range_no_overlap BEFORE INSERT ON port_range
    WHEN NEW.released_at IS NULL AND EXISTS (
      SELECT 1 FROM port_range
      WHERE released_at IS NULL AND from_port <= NEW.to_port AND to_port >= NEW.from_port
    )
    BEGIN SELECT RAISE (ABORT, 'port range overlaps an active range'); END`,
  `CREATE TRIGGER port_range_no_overlap_update BEFORE UPDATE ON port_range
    WHEN NEW.released_at IS NULL AND EXISTS (
      SELECT 1 FROM port_range
      WHERE id <> NEW.id AND released_at IS NULL
        AND from_port <= NEW.to_port AND to_port >= NEW.from_port
    )
    BEGIN SELECT RAISE (ABORT, 'port range overlaps an active range'); END`,
  `CREATE TRIGGER recipe_revision_immutable BEFORE UPDATE ON recipe_revision
    BEGIN SELECT RAISE (ABORT, 'recipe_revision rows are immutable'); END`,
  `CREATE TRIGGER domain_claim_insert_kind BEFORE INSERT ON domain_claim
    WHEN (NEW.kind = 'http') IS NOT (SELECT http = 1 FROM unit_port WHERE id = NEW.port_id)
    BEGIN SELECT RAISE (ABORT, 'a domain''s kind must match its port'); END`,
  `CREATE TRIGGER domain_claim_move_kind BEFORE UPDATE OF port_id ON domain_claim
    WHEN (NEW.kind = 'http') IS NOT (SELECT http = 1 FROM unit_port WHERE id = NEW.port_id)
    BEGIN SELECT RAISE (ABORT, 'a domain''s kind must match its port'); END`,
  `CREATE TRIGGER unit_port_http_fixed BEFORE UPDATE OF http ON unit_port
    WHEN OLD.http <> NEW.http AND EXISTS (SELECT 1 FROM domain_claim WHERE port_id = OLD.id)
    BEGIN SELECT RAISE (ABORT, 'a port with domains keeps its http flag'); END`,
  `CREATE TRIGGER domain_claim_fixed BEFORE UPDATE OF kind, hostname ON domain_claim
    BEGIN SELECT RAISE (ABORT, 'a domain keeps its kind and hostname'); END`,
  `CREATE TRIGGER effective_spec_immutable BEFORE UPDATE ON effective_spec
    BEGIN SELECT RAISE (ABORT, 'effective_spec rows are immutable'); END`,
  `CREATE TRIGGER mount_same_project BEFORE INSERT ON mount
    WHEN (SELECT project_id FROM unit WHERE id = NEW.unit_id)
      IS NOT (SELECT project_id FROM volume WHERE id = NEW.volume_id)
    BEGIN SELECT RAISE (ABORT, 'a unit mounts only its own project''s volumes'); END`,
  `CREATE TRIGGER mount_same_project_update BEFORE UPDATE OF unit_id, volume_id ON mount
    WHEN (SELECT project_id FROM unit WHERE id = NEW.unit_id)
      IS NOT (SELECT project_id FROM volume WHERE id = NEW.volume_id)
    BEGIN SELECT RAISE (ABORT, 'a unit mounts only its own project''s volumes'); END`,
  `CREATE TRIGGER key_patch_not_managed_file BEFORE INSERT ON key_patch
    WHEN EXISTS (SELECT 1 FROM managed_file WHERE unit_id = NEW.unit_id AND target = NEW.target)
    BEGIN SELECT RAISE (ABORT, 'target is already a managed file'); END`,
  `CREATE TRIGGER key_patch_not_managed_file_update BEFORE UPDATE OF unit_id, target ON key_patch
    WHEN EXISTS (SELECT 1 FROM managed_file WHERE unit_id = NEW.unit_id AND target = NEW.target)
    BEGIN SELECT RAISE (ABORT, 'target is already a managed file'); END`,
  `CREATE TRIGGER managed_file_not_key_patch BEFORE INSERT ON managed_file
    WHEN EXISTS (SELECT 1 FROM key_patch WHERE unit_id = NEW.unit_id AND target = NEW.target)
    BEGIN SELECT RAISE (ABORT, 'target is already a key patch'); END`,
  `CREATE TRIGGER managed_file_not_key_patch_update BEFORE UPDATE OF unit_id, target ON managed_file
    WHEN EXISTS (SELECT 1 FROM key_patch WHERE unit_id = NEW.unit_id AND target = NEW.target)
    BEGIN SELECT RAISE (ABORT, 'target is already a key patch'); END`,
  `CREATE TRIGGER secret_version_immutable BEFORE UPDATE ON secret_version
    BEGIN SELECT RAISE (ABORT, 'secret_version rows are immutable'); END`,
  `CREATE TRIGGER variable_revision_insert AFTER INSERT ON variable
    BEGIN
      UPDATE project SET variables_seq = variables_seq + 1 WHERE id = NEW.project_id;
      UPDATE unit SET variables_seq = variables_seq + 1 WHERE id = NEW.unit_id;
      UPDATE variable SET revision = coalesce(
        (SELECT variables_seq FROM project WHERE id = NEW.project_id),
        (SELECT variables_seq FROM unit WHERE id = NEW.unit_id))
      WHERE id = NEW.id;
    END`,
  `CREATE TRIGGER variable_revision_update AFTER UPDATE OF key, kind, value, secret_version_id ON variable
    BEGIN
      UPDATE project SET variables_seq = variables_seq + 1 WHERE id = NEW.project_id;
      UPDATE unit SET variables_seq = variables_seq + 1 WHERE id = NEW.unit_id;
      UPDATE variable SET revision = coalesce(
        (SELECT variables_seq FROM project WHERE id = NEW.project_id),
        (SELECT variables_seq FROM unit WHERE id = NEW.unit_id))
      WHERE id = NEW.id;
    END`,
  `CREATE TRIGGER unit_retire AFTER UPDATE OF deleted_at ON unit
    WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
    BEGIN
      DELETE FROM port_claim WHERE port_id IN (SELECT id FROM unit_port WHERE unit_id = NEW.id);
      DELETE FROM domain_claim WHERE port_id IN (SELECT id FROM unit_port WHERE unit_id = NEW.id);
      DELETE FROM unit_port WHERE unit_id = NEW.id;
      DELETE FROM unit_dependency WHERE unit_id = NEW.id OR starts_after_unit_id = NEW.id;
      DELETE FROM variable WHERE unit_id = NEW.id;
      DELETE FROM mount WHERE unit_id = NEW.id;
      DELETE FROM managed_file WHERE unit_id = NEW.id;
      DELETE FROM key_patch WHERE unit_id = NEW.id;
    END`,
  `CREATE TRIGGER domain_claim_gateway_insert AFTER INSERT ON domain_claim
    WHEN NEW.kind = 'http'
    BEGIN UPDATE installation SET gateway_revision = gateway_revision + 1; END`,
  `CREATE TRIGGER domain_claim_gateway_delete AFTER DELETE ON domain_claim
    WHEN OLD.kind = 'http'
    BEGIN
      UPDATE installation SET gateway_revision = gateway_revision + 1;
      INSERT INTO gateway_fence (kind, value, revision)
      SELECT 'hostname', OLD.hostname, gateway_revision FROM installation WHERE OLD.acme_state = 'active'
      ON CONFLICT (kind, value) DO UPDATE SET revision = excluded.revision;
    INSERT INTO gateway_fence (kind, value, revision)
      SELECT 'address', u.bridge_ip, i.gateway_revision
      FROM installation i, unit_port p JOIN unit u ON u.id = p.unit_id
      WHERE p.id = OLD.port_id AND OLD.acme_state = 'active'
      ON CONFLICT (kind, value) DO UPDATE SET revision = excluded.revision;
    END`,
  `CREATE TRIGGER domain_claim_gateway_update
    AFTER UPDATE OF port_id, hostname, acme_state, dns_integration_id, origin_lock
    ON domain_claim
    WHEN NEW.kind = 'http'
    BEGIN
      UPDATE installation SET gateway_revision = gateway_revision + 1;
      INSERT INTO gateway_fence (kind, value, revision)
      SELECT 'hostname', OLD.hostname, gateway_revision FROM installation WHERE OLD.acme_state = 'active' AND (NEW.acme_state <> 'active'
          OR NEW.hostname <> OLD.hostname OR NEW.port_id <> OLD.port_id)
      ON CONFLICT (kind, value) DO UPDATE SET revision = excluded.revision;
    INSERT INTO gateway_fence (kind, value, revision)
      SELECT 'address', u.bridge_ip, i.gateway_revision
      FROM installation i, unit_port p JOIN unit u ON u.id = p.unit_id
      WHERE p.id = OLD.port_id AND OLD.acme_state = 'active' AND (NEW.acme_state <> 'active'
          OR NEW.hostname <> OLD.hostname OR NEW.port_id <> OLD.port_id)
      ON CONFLICT (kind, value) DO UPDATE SET revision = excluded.revision;
    END`,
  `CREATE TRIGGER integration_gateway_update
    AFTER UPDATE OF address, credential_secret_version_id ON integration
    WHEN EXISTS (SELECT 1 FROM domain_claim WHERE dns_integration_id = NEW.id AND kind = 'http')
    BEGIN UPDATE installation SET gateway_revision = gateway_revision + 1; END`,
  `CREATE TRIGGER project_retire AFTER UPDATE OF deleted_at ON project
    WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
    BEGIN DELETE FROM variable WHERE project_id = NEW.id; END`,
  `CREATE TRIGGER port_range_release_in_use BEFORE UPDATE OF released_at ON port_range
    WHEN OLD.released_at IS NULL AND NEW.released_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM port_claim c
      JOIN unit_port p ON p.id = c.port_id
      JOIN unit u ON u.id = p.unit_id AND u.deleted_at IS NULL
      JOIN project j ON j.id = u.project_id AND j.organisation_id = OLD.organisation_id
      WHERE c.host_port BETWEEN OLD.from_port AND OLD.to_port
    )
    BEGIN SELECT RAISE (ABORT, 'port range still publishes claimed ports'); END`,
  `CREATE TRIGGER unit_retire_alerts AFTER UPDATE OF deleted_at ON unit
    WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
    BEGIN
      UPDATE alert SET resolved_at = NEW.deleted_at WHERE resolved_at IS NULL AND (scope = 'unit:' || NEW.id OR subject = 'unit:' || NEW.id);
    END`,
  `CREATE TRIGGER volume_retire_alerts AFTER UPDATE OF deleted_at ON volume
    WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
    BEGIN
      UPDATE alert SET resolved_at = NEW.deleted_at WHERE resolved_at IS NULL AND (subject = 'volume:' || NEW.id);
    END`,
  `CREATE TRIGGER project_retire_alerts AFTER UPDATE OF deleted_at ON project
    WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
    BEGIN
      UPDATE alert SET resolved_at = NEW.deleted_at WHERE resolved_at IS NULL AND (scope = 'project:' || NEW.id);
    END`,
  `CREATE TRIGGER organisation_retire_alerts AFTER UPDATE OF deleted_at ON organisation
    WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
    BEGIN
      UPDATE alert SET resolved_at = NEW.deleted_at WHERE resolved_at IS NULL AND (scope = 'org:' || NEW.id);
    END`,
  `CREATE TRIGGER share_settle_waits AFTER UPDATE OF revoked_at ON share
    WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
    BEGIN
      UPDATE alert SET resolved_at = NEW.revoked_at
      WHERE kind = 'dependency_ready_timeout' AND resolved_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM unit u
        JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
        JOIN json_each(alert.related_json) late
        JOIN unit_dependency d ON d.unit_id = u.id AND d.starts_after_unit_id = late.value
        JOIN unit a ON a.id = d.starts_after_unit_id AND a.deleted_at IS NULL
        JOIN project ap ON ap.id = a.project_id AND ap.deleted_at IS NULL
        WHERE alert.subject = 'unit:' || u.id AND u.deleted_at IS NULL
          AND u.wanted_state = 'running'
          AND NOT (
            coalesce(a.observed_state, 'new') = 'running' AND EXISTS (
              SELECT 1 FROM run r
              WHERE r.unit_id = a.id AND r.exited_at IS NULL AND r.ready_at IS NOT NULL
            )
          )
          AND (
            ap.organisation_id = p.organisation_id OR EXISTS (
              SELECT 1 FROM share s
              WHERE s.revoked_at IS NULL AND s.receiving_organisation_id = p.organisation_id
                AND s.scope = 'unit:' || a.id
            )
          )
      );
    END`,
  `CREATE TRIGGER domain_route_immutable BEFORE UPDATE ON domain_route
    BEGIN SELECT RAISE (ABORT, 'domain_route rows are immutable'); END`,
  `CREATE TRIGGER domain_route_insert_kind BEFORE INSERT ON domain_route
    WHEN (SELECT kind = 'http' AND redirect_to IS NULL FROM domain_claim WHERE id = NEW.claim_id)
      IS NOT 1
      OR (SELECT http = 1 AND protocol = 'tcp' FROM unit_port WHERE id = NEW.port_id) IS NOT 1
    BEGIN SELECT RAISE (ABORT, 'a path route joins a proxied http domain to an http port'); END`,
  `CREATE TRIGGER domain_claim_redirect_routes BEFORE UPDATE OF redirect_to ON domain_claim
    WHEN NEW.redirect_to IS NOT NULL AND EXISTS (SELECT 1 FROM domain_route WHERE claim_id = NEW.id)
    BEGIN SELECT RAISE (ABORT, 'a redirecting domain routes no paths'); END`,
  `CREATE TRIGGER unit_port_http_fixed_routes BEFORE UPDATE OF http ON unit_port
    WHEN OLD.http <> NEW.http AND EXISTS (SELECT 1 FROM domain_route WHERE port_id = OLD.id)
    BEGIN SELECT RAISE (ABORT, 'a port with path routes keeps its http flag'); END`,
  `CREATE TRIGGER domain_claim_routes_release BEFORE DELETE ON domain_claim
    BEGIN DELETE FROM domain_route WHERE claim_id = OLD.id; END`,
  `CREATE TRIGGER unit_port_routes_release BEFORE DELETE ON unit_port
    BEGIN DELETE FROM domain_route WHERE port_id = OLD.id; END`,
  `CREATE TRIGGER domain_route_gateway_insert AFTER INSERT ON domain_route
    BEGIN UPDATE installation SET gateway_revision = gateway_revision + 1; END`,
  `CREATE TRIGGER domain_route_gateway_delete AFTER DELETE ON domain_route
    BEGIN
      UPDATE installation SET gateway_revision = gateway_revision + 1;
      INSERT INTO gateway_fence (kind, value, revision)
      SELECT 'address', u.bridge_ip, i.gateway_revision
      FROM installation i, unit_port p JOIN unit u ON u.id = p.unit_id
      WHERE p.id = OLD.port_id
      ON CONFLICT (kind, value) DO UPDATE SET revision = excluded.revision;
    END`,
  `CREATE TRIGGER domain_claim_gateway_redirect
    AFTER UPDATE OF redirect_to, redirect_status, redirect_preserve_path ON domain_claim
    WHEN NEW.kind = 'http'
    BEGIN
      UPDATE installation SET gateway_revision = gateway_revision + 1;
      INSERT INTO gateway_fence (kind, value, revision)
      SELECT 'address', u.bridge_ip, i.gateway_revision
      FROM installation i, unit_port p JOIN unit u ON u.id = p.unit_id
      WHERE p.id = OLD.port_id
      ON CONFLICT (kind, value) DO UPDATE SET revision = excluded.revision;
    END`,
  `CREATE TRIGGER organisation_retire_domains AFTER UPDATE OF deleted_at ON organisation
    WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
    BEGIN
      DELETE FROM domain_zone WHERE organisation_id = NEW.id;
      DELETE FROM domain_approval WHERE organisation_id = NEW.id;
    END`,
  `CREATE TRIGGER backup_seq AFTER INSERT ON backup WHEN NEW.seq IS NULL
    BEGIN
      UPDATE installation SET backup_seq = backup_seq + 1;
      UPDATE backup SET seq = (SELECT backup_seq FROM installation) WHERE id = NEW.id;
    END`,
  `CREATE TRIGGER backup_restore_source BEFORE INSERT ON operation
    WHEN NEW.source_backup_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM backup WHERE id = NEW.source_backup_id AND state = 'done'
    )
    BEGIN SELECT RAISE (ABORT, 'only a finished backup is restored'); END`,
  `CREATE TRIGGER backup_pinned BEFORE UPDATE OF state ON backup
    WHEN OLD.state = 'done' AND NEW.state <> 'done' AND EXISTS (
      SELECT 1 FROM operation WHERE finished_at IS NULL AND source_backup_id = OLD.id
    )
    BEGIN SELECT RAISE (ABORT, 'a restore still reads this backup'); END`,
  `CREATE TRIGGER volume_keep_backups BEFORE UPDATE OF deleted_at ON volume
    WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM backup
      WHERE volume_id = OLD.id AND state NOT IN ('failed', 'deleting')
    )
    BEGIN SELECT RAISE (ABORT, 'the volume still has backups'); END`,
  `CREATE TRIGGER volume_safety_kind BEFORE UPDATE OF restore_safety_id ON volume
    WHEN NEW.restore_safety_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM backup WHERE id = NEW.restore_safety_id AND kind = 'safety'
    )
    BEGIN SELECT RAISE (ABORT, 'only a safety backup is pinned'); END`,
  `CREATE TRIGGER history_entry_immutable BEFORE UPDATE ON history_entry
    BEGIN SELECT RAISE (ABORT, 'history_entry rows are immutable'); END`,
  `CREATE TRIGGER recipe_revision_rewrite_immutable BEFORE UPDATE ON recipe_revision_rewrite
    BEGIN SELECT RAISE (ABORT, 'recipe_revision_rewrite rows are immutable'); END`,
  `CREATE TRIGGER token_retire_alerts AFTER UPDATE OF revoked_at ON token
   WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
   BEGIN
     UPDATE alert SET resolved_at = NEW.revoked_at
     WHERE resolved_at IS NULL AND subject = 'token:' || NEW.id;
   END`,
  `CREATE TABLE unit_source (
      unit_id TEXT NOT NULL REFERENCES unit (id),
      place TEXT NOT NULL CHECK (place IN ('current', 'previous')),
      image_ref TEXT NOT NULL,
      image_digest TEXT NOT NULL,
      build_id TEXT REFERENCES build (id),
      ref TEXT,
      deploy_id TEXT,
      deployed_at INTEGER NOT NULL,
      CHECK ((build_id IS NULL) = (ref IS NULL)),
      PRIMARY KEY (unit_id, place)
    ) STRICT, WITHOUT ROWID`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
  const id = yield* Ids.random("ins");
  const now = yield* Clock.currentTimeMillis;
  yield* sql`
    INSERT INTO installation (singleton, id, created_at, updated_at)
    VALUES (1, ${id}, ${now}, ${now})
  `;
  // Never import the live roles: later migrations start from these.
  yield* sql`
    INSERT INTO role (id, organisation_id, name, permissions_json, created_at, updated_at)
    VALUES
    ('rol_00000000000000000000000001', NULL, 'Owner',
      '["console.read","console.send","console.exec","power.control","power.update","files.read","files.write","backups.manage","volumes.manage","volumes.delete","settings.read","settings.write","secrets.manage","org.manage","servers.create","servers.custom","servers.resize","servers.delete","projects.manage","network.manage","network.forward","members.read","members.manage","roles.manage","shares.manage"]', ${now}, ${now}),
    ('rol_00000000000000000000000002', NULL, 'Operator',
      '["console.read","console.send","power.control","power.update","files.read","files.write","settings.read","members.read"]', ${now}, ${now}),
    ('rol_00000000000000000000000003', NULL, 'Viewer',
      '["console.read","files.read","settings.read","members.read"]', ${now}, ${now}),
    ('rol_00000000000000000000000004', NULL, 'Host',
      '["console.read","console.send","console.exec","power.control","power.update","files.read","files.write","backups.manage","volumes.manage","volumes.delete","settings.read","settings.write","secrets.manage","servers.create","servers.resize","servers.delete","network.manage","network.forward","members.read"]', ${now}, ${now}),
    ('rol_00000000000000000000000005', NULL, 'Node Admin',
      '["console.read","console.send","console.exec","power.control","power.update","files.read","files.write","backups.manage","volumes.manage","volumes.delete","settings.read","settings.write","secrets.manage","org.manage","servers.create","servers.custom","servers.resize","servers.delete","projects.manage","network.manage","network.forward","members.read","members.manage","roles.manage","shares.manage","node.read","node.orgs","node.orgs.delete","node.recipes","node.settings","people.manage","people.impersonate","node.access"]', ${now}, ${now}),
    ('rol_00000000000000000000000006', NULL, 'Node Operator',
      '["node.read","node.orgs","node.recipes"]', ${now}, ${now}),
    ('rol_00000000000000000000000007', NULL, 'Node Viewer',
      '["node.read"]', ${now}, ${now}),
    ('rol_00000000000000000000000008', NULL, 'Maintainer',
      '["console.read","console.send","power.control","power.update","files.read","files.write","backups.manage","settings.read","settings.write","secrets.manage","network.forward","members.read","members.manage"]', ${now}, ${now})
  `;
});
