/**
 * Database schema and migrations.
 *
 * - Migrations up to `FROZEN_THROUGH` are immutable once shipped (`Migrations.test.ts` checks them
 *   against `schema/<id>.sql`).
 * - Schema changes add a new numbered migration; there are no down-migrations.
 * - Preflight refuses databases migrated by a newer build.
 * - Soft-deleted/revoked rows stay for history; enforce active uniqueness with partial indexes.
 */
import { Ids } from "@alloco/contract";
import * as SqliteMigrator from "@effect/sql-sqlite-node/SqliteMigrator";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/** Target WAL size cap after checkpoints (`PRAGMA journal_size_limit`). */
export const WAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;

/** Per-connection pragmas reapplied on every open (only `auto_vacuum` persists in the DB header). */
export const connectionPragmas = [
  "PRAGMA foreign_keys = ON",
  "PRAGMA synchronous = FULL",
  "PRAGMA auto_vacuum = INCREMENTAL",
  `PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`,
] as const;

const immutable = (table: string) =>
  `CREATE TRIGGER ${table}_immutable BEFORE UPDATE ON ${table}
   BEGIN SELECT RAISE (ABORT, '${table} rows are immutable'); END`;

const fenceRoute = (when: string) =>
  `INSERT INTO gateway_fence (kind, value, revision)
     SELECT 'hostname', OLD.hostname, gateway_revision FROM installation WHERE ${when}
     ON CONFLICT (kind, value) DO UPDATE SET revision = excluded.revision;
   INSERT INTO gateway_fence (kind, value, revision)
     SELECT 'address', u.bridge_ip, i.gateway_revision
     FROM installation i, unit_port p JOIN unit u ON u.id = p.unit_id
     WHERE p.id = OLD.port_id AND ${when}
     ON CONFLICT (kind, value) DO UPDATE SET revision = excluded.revision;`;

const LEVEL = "IN ('none', 'read', 'write', 'full')";
const SCOPE = "(scope GLOB 'org:org_*' OR scope GLOB 'project:prj_*' OR scope GLOB 'unit:unt_*')";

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
  ) STRICT`,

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
    node_admin INTEGER NOT NULL DEFAULT 0 CHECK (node_admin IN (0, 1)),
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    disabled_at INTEGER,
    deactivated_at INTEGER
  ) STRICT`,
  `CREATE UNIQUE INDEX person_username ON person (username) WHERE deactivated_at IS NULL`,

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
  ) STRICT`,
  `CREATE UNIQUE INDEX session_secret_hash ON session (secret_hash) WHERE revoked_at IS NULL`,
  `CREATE INDEX session_person ON session (person_id)`,
  `CREATE INDEX session_expires ON session (expires_at)`,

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
  `CREATE UNIQUE INDEX organisation_name ON organisation (name) WHERE deleted_at IS NULL`,

  `CREATE TABLE port_range (
    id TEXT PRIMARY KEY CHECK (id GLOB 'rng_*'),
    organisation_id TEXT NOT NULL REFERENCES organisation (id),
    from_port INTEGER NOT NULL CHECK (from_port BETWEEN 1 AND 65535),
    to_port INTEGER NOT NULL CHECK (to_port BETWEEN from_port AND 65535),
    created_at INTEGER NOT NULL,
    released_at INTEGER
  ) STRICT`,
  `CREATE INDEX port_range_organisation ON port_range (organisation_id)`,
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

  `CREATE TABLE role (
    id TEXT PRIMARY KEY CHECK (id GLOB 'rol_*'),
    organisation_id TEXT REFERENCES organisation (id),
    name TEXT NOT NULL,
    console_level TEXT NOT NULL CHECK (console_level ${LEVEL}),
    power_level TEXT NOT NULL CHECK (power_level ${LEVEL}),
    data_level TEXT NOT NULL CHECK (data_level ${LEVEL}),
    configuration_level TEXT NOT NULL CHECK (configuration_level ${LEVEL}),
    network_level TEXT NOT NULL CHECK (network_level ${LEVEL}),
    access_level TEXT NOT NULL CHECK (access_level ${LEVEL}),
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  ) STRICT`,
  `CREATE UNIQUE INDEX role_name ON role (coalesce(organisation_id, ''), name)
   WHERE deleted_at IS NULL`,

  `CREATE TABLE membership (
    id TEXT PRIMARY KEY CHECK (id GLOB 'mem_*'),
    person_id TEXT NOT NULL REFERENCES person (id),
    role_id TEXT NOT NULL REFERENCES role (id),
    scope TEXT NOT NULL CHECK ${SCOPE},
    created_at INTEGER NOT NULL,
    UNIQUE (person_id, scope)
  ) STRICT`,
  `CREATE INDEX membership_scope ON membership (scope)`,
  `CREATE INDEX membership_role ON membership (role_id)`,

  `CREATE TABLE invite (
    id TEXT PRIMARY KEY CHECK (id GLOB 'inv_*'),
    organisation_id TEXT NOT NULL REFERENCES organisation (id),
    role_id TEXT NOT NULL REFERENCES role (id),
    scope TEXT NOT NULL CHECK ${SCOPE},
    code_hash TEXT NOT NULL,
    created_by_person_id TEXT NOT NULL REFERENCES person (id),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    used_by_person_id TEXT REFERENCES person (id),
    withdrawn_at INTEGER
  ) STRICT`,
  `CREATE UNIQUE INDEX invite_code_hash ON invite (code_hash)
   WHERE used_at IS NULL AND withdrawn_at IS NULL`,
  `CREATE INDEX invite_expires ON invite (expires_at)`,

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
  ) STRICT`,
  `CREATE INDEX token_parent ON token (parent_token_id) WHERE parent_token_id IS NOT NULL`,
  `CREATE UNIQUE INDEX token_secret_hash ON token (secret_hash) WHERE revoked_at IS NULL`,
  `CREATE INDEX token_person ON token (person_id)`,

  `CREATE TABLE token_grant (
    token_id TEXT NOT NULL REFERENCES token (id),
    scope TEXT NOT NULL CHECK ${SCOPE},
    role_id TEXT NOT NULL REFERENCES role (id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (token_id, scope)
  ) STRICT`,
  `CREATE INDEX token_grant_role ON token_grant (role_id)`,

  `CREATE TABLE approval_request (
    id TEXT PRIMARY KEY CHECK (id GLOB 'req_*'),
    token_id TEXT NOT NULL REFERENCES token (id),
    person_id TEXT NOT NULL REFERENCES person (id),
    action TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    targets_json TEXT NOT NULL CHECK (json_valid(targets_json)),
    constraints_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(constraints_json)),
    -- A keyed digest of where everything the call names stood when it asked: spent only while
    -- it still does.
    named_versions TEXT NOT NULL,
    reason TEXT,
    state TEXT NOT NULL CHECK (state IN ('asked', 'allowed', 'rejected', 'expired')),
    allowed_for TEXT CHECK (allowed_for IN ('once', 'session')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_at INTEGER,
    consumed_at INTEGER,
    CHECK ((state = 'allowed') = (allowed_for IS NOT NULL))
  ) STRICT`,
  `CREATE INDEX approval_request_person ON approval_request (person_id, state)`,
  `CREATE INDEX approval_request_token ON approval_request (token_id)`,
  `CREATE INDEX approval_request_expires ON approval_request (expires_at)`,

  `CREATE TABLE session_allowance (
    id TEXT PRIMARY KEY CHECK (id GLOB 'als_*'),
    request_id TEXT NOT NULL REFERENCES approval_request (id),
    token_id TEXT NOT NULL REFERENCES token (id),
    person_id TEXT NOT NULL REFERENCES person (id),
    action TEXT NOT NULL,
    targets_json TEXT NOT NULL CHECK (json_valid(targets_json)),
    constraints_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(constraints_json)),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX session_allowance_token ON session_allowance (token_id)`,
  `CREATE INDEX session_allowance_person ON session_allowance (person_id)`,
  `CREATE INDEX session_allowance_request ON session_allowance (request_id)`,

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
  ) STRICT`,
  `CREATE UNIQUE INDEX project_name ON project (organisation_id, name) WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX project_subnet ON project (subnet) WHERE deleted_at IS NULL`,

  `CREATE TABLE recipe (
    id TEXT PRIMARY KEY CHECK (id GLOB 'rcp_*'),
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    share_groups_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(share_groups_json)),
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  ) STRICT`,
  `CREATE UNIQUE INDEX recipe_slug ON recipe (slug) WHERE deleted_at IS NULL`,

  `CREATE TABLE recipe_revision (
    id TEXT PRIMARY KEY CHECK (id GLOB 'rcv_*'),
    recipe_id TEXT NOT NULL REFERENCES recipe (id),
    number INTEGER NOT NULL CHECK (number >= 1),
    yaml TEXT NOT NULL,
    hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (recipe_id, number)
  ) STRICT`,
  immutable("recipe_revision"),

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
  `CREATE UNIQUE INDEX unit_name ON unit (project_id, name) WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX unit_bridge_ip ON unit (project_id, bridge_ip) WHERE deleted_at IS NULL`,
  `CREATE INDEX unit_recipe ON unit (recipe_id) WHERE deleted_at IS NULL`,

  `CREATE TABLE unit_dependency (
    unit_id TEXT NOT NULL REFERENCES unit (id),
    starts_after_unit_id TEXT NOT NULL REFERENCES unit (id),
    PRIMARY KEY (unit_id, starts_after_unit_id),
    CHECK (unit_id <> starts_after_unit_id)
  ) STRICT`,
  `CREATE INDEX unit_dependency_starts_after ON unit_dependency (starts_after_unit_id)`,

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
  `CREATE INDEX port_claim_port ON port_claim (port_id)`,

  // An `http` claim is a hostname the gateway serves for an HTTP port; a `direct` one is a
  // hostname for a published TCP or UDP port that only has DNS-only A/AAAA records kept for it.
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
    updated_at INTEGER NOT NULL,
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
  // A hostname is held by one verified `http` claim or one `direct` claim across the node.
  `CREATE UNIQUE INDEX domain_claim_held_hostname ON domain_claim (hostname)
   WHERE verified_at IS NOT NULL OR kind = 'direct'`,
  `CREATE INDEX domain_claim_hostname ON domain_claim (hostname)`,
  `CREATE INDEX domain_claim_port ON domain_claim (port_id)`,
  `CREATE INDEX domain_claim_integration ON domain_claim (dns_integration_id)
   WHERE dns_integration_id IS NOT NULL`,
  // A `direct` claim shares its hostname with no other claim, verified or not.
  `CREATE TRIGGER domain_claim_direct_exclusive BEFORE INSERT ON domain_claim
   WHEN EXISTS (
     SELECT 1 FROM domain_claim
     WHERE hostname = NEW.hostname AND (NEW.kind = 'direct' OR kind = 'direct')
   )
   BEGIN SELECT RAISE (ABORT, 'a direct domain shares its hostname with no other domain'); END`,
  // The port decides the kind: `http` claims sit on HTTP ports, `direct` ones on any other.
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
  // Every record alloco created at Cloudflare, kept until it is gone there: its domain may be
  // deleted first, so domain_id has no foreign key. record_id stays NULL between committing the
  // row and Cloudflare answering the create.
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
  `CREATE UNIQUE INDEX dns_record_record ON dns_record (zone_id, record_id)
   WHERE record_id IS NOT NULL`,
  `CREATE INDEX dns_record_integration ON dns_record (integration_id)`,
  // Tracks recently removed/moved active hostnames and bridge IPs until Caddy applies a config at `revision` or later.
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
  immutable("effective_spec"),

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
  `CREATE UNIQUE INDEX backup_policy_name ON backup_policy (organisation_id, name)
   WHERE deleted_at IS NULL`,
  `CREATE INDEX backup_policy_integration ON backup_policy (destination_integration_id)
   WHERE destination_integration_id IS NOT NULL`,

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
    CHECK ((owner_uid IS NULL) = (owner_gid IS NULL))
  ) STRICT`,
  `CREATE UNIQUE INDEX volume_name ON volume (project_id, name) WHERE deleted_at IS NULL`,

  `CREATE TABLE volume_allocation (
    id TEXT PRIMARY KEY CHECK (id GLOB 'val_*'),
    volume_id TEXT NOT NULL REFERENCES volume (id),
    directory TEXT NOT NULL,
    quota_project_id INTEGER CHECK (quota_project_id >= 1),
    preparation_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(preparation_json)),
    created_at INTEGER NOT NULL,
    released_at INTEGER
  ) STRICT`,
  `CREATE UNIQUE INDEX volume_allocation_volume ON volume_allocation (volume_id)
   WHERE released_at IS NULL`,
  `CREATE UNIQUE INDEX volume_allocation_quota_project ON volume_allocation (quota_project_id)
   WHERE released_at IS NULL AND quota_project_id IS NOT NULL`,

  `CREATE TABLE mount (
    unit_id TEXT NOT NULL REFERENCES unit (id),
    volume_id TEXT NOT NULL REFERENCES volume (id),
    target TEXT NOT NULL,
    read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
    PRIMARY KEY (unit_id, volume_id),
    UNIQUE (unit_id, target)
  ) STRICT`,
  `CREATE INDEX mount_volume ON mount (volume_id)`,
  `CREATE TRIGGER mount_same_project BEFORE INSERT ON mount
   WHEN (SELECT project_id FROM unit WHERE id = NEW.unit_id)
     IS NOT (SELECT project_id FROM volume WHERE id = NEW.volume_id)
   BEGIN SELECT RAISE (ABORT, 'a unit mounts only its own project''s volumes'); END`,
  `CREATE TRIGGER mount_same_project_update BEFORE UPDATE OF unit_id, volume_id ON mount
   WHEN (SELECT project_id FROM unit WHERE id = NEW.unit_id)
     IS NOT (SELECT project_id FROM volume WHERE id = NEW.volume_id)
   BEGIN SELECT RAISE (ABORT, 'a unit mounts only its own project''s volumes'); END`,

  `CREATE TABLE managed_file (
    id TEXT PRIMARY KEY CHECK (id GLOB 'mfl_*'),
    unit_id TEXT NOT NULL REFERENCES unit (id),
    target TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('text', 'binary')),
    executable INTEGER NOT NULL DEFAULT 0 CHECK (executable IN (0, 1)),
    templated INTEGER NOT NULL DEFAULT 0 CHECK (templated IN (0, 1)),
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
  // Queues secret-bearing managed files that stopped being managed so their on-disk copies are overwritten with redacted templates.
  `CREATE TABLE file_redaction (
    id INTEGER PRIMARY KEY,
    unit_id TEXT NOT NULL REFERENCES unit (id),
    volume_id TEXT NOT NULL REFERENCES volume (id),
    rel_path TEXT NOT NULL CHECK (rel_path <> ''),
    redacted_content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (unit_id, volume_id, rel_path)
  ) STRICT`,
  `CREATE INDEX file_redaction_volume ON file_redaction (volume_id)`,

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

  `CREATE TABLE secret_version (
    id TEXT PRIMARY KEY CHECK (id GLOB 'scv_*'),
    scope TEXT NOT NULL CHECK (scope = 'node' OR scope GLOB 'org:org_*'),
    key_name TEXT NOT NULL,
    envelope BLOB NOT NULL,
    digest TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT`,
  immutable("secret_version"),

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
  `CREATE UNIQUE INDEX variable_project_key ON variable (project_id, key)
   WHERE project_id IS NOT NULL`,
  `CREATE UNIQUE INDEX variable_unit_key ON variable (unit_id, key) WHERE unit_id IS NOT NULL`,
  `CREATE INDEX variable_secret_version ON variable (secret_version_id)
   WHERE secret_version_id IS NOT NULL`,
  // Monotonic per-project/unit counter ensures variable revisions never repeat across delete-and-recreate.
  ...(
    [
      ["insert", "INSERT"],
      ["update", "UPDATE OF key, kind, value, secret_version_id"],
    ] as const
  ).map(
    ([name, event]) => `CREATE TRIGGER variable_revision_${name} AFTER ${event} ON variable
     BEGIN
       UPDATE project SET variables_seq = variables_seq + 1 WHERE id = NEW.project_id;
       UPDATE unit SET variables_seq = variables_seq + 1 WHERE id = NEW.unit_id;
       UPDATE variable SET revision = coalesce(
         (SELECT variables_seq FROM project WHERE id = NEW.project_id),
         (SELECT variables_seq FROM unit WHERE id = NEW.unit_id))
       WHERE id = NEW.id;
     END`,
  ),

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
    last_seq INTEGER CHECK (last_seq >= 0),
    UNIQUE (container_id, engine_started_at)
  ) STRICT`,
  `CREATE INDEX run_unit ON run (unit_id, started_at, id)`,
  `CREATE INDEX run_exited ON run (exited_at) WHERE exited_at IS NOT NULL`,

  `CREATE TABLE stop_intent (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    unit_id TEXT NOT NULL REFERENCES unit (id),
    container_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    ended_at INTEGER
  ) STRICT`,
  `CREATE INDEX stop_intent_open ON stop_intent (unit_id) WHERE ended_at IS NULL`,
  `CREATE INDEX stop_intent_ended ON stop_intent (ended_at) WHERE ended_at IS NOT NULL`,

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
  `CREATE INDEX metric_rollup_bucket ON metric_rollup (bucket)`,

  `CREATE TABLE operation (
    id TEXT PRIMARY KEY CHECK (id GLOB 'op_*'),
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    request_id TEXT REFERENCES approval_request (id),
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
  `CREATE INDEX operation_active ON operation (state) WHERE finished_at IS NULL`,
  `CREATE INDEX operation_scope ON operation (scope, created_at, id)`,
  `CREATE INDEX operation_scope_state ON operation (scope, state, created_at, id)`,
  `CREATE INDEX operation_finished ON operation (finished_at) WHERE finished_at IS NOT NULL`,
  `CREATE INDEX operation_request ON operation (request_id)`,
  `CREATE INDEX operation_request_key ON operation (request_key)
   WHERE finished_at IS NULL AND request_key IS NOT NULL`,
  `CREATE INDEX operation_source_backup ON operation (source_backup_id)
   WHERE finished_at IS NULL AND source_backup_id IS NOT NULL`,
  `CREATE INDEX operation_failed_scheduled_backup ON operation (
     volume_id, coalesce(finished_at, created_at)
   ) WHERE kind = 'volume.backup' AND state = 'failed' AND actor = 'system'`,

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
  `CREATE INDEX operation_step_writers ON operation_step (operation_id)
   WHERE writer_states_json <> '[]'`,

  `CREATE TABLE operation_lock (
    resource_key TEXT PRIMARY KEY
      CHECK (resource_key GLOB 'unit:unt_*' OR resource_key GLOB 'vol:vol_*'
        OR resource_key = 'node:builds'),
    operation_id TEXT NOT NULL REFERENCES operation (id),
    acquired_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX operation_lock_operation ON operation_lock (operation_id)`,

  `CREATE TABLE share (
    id TEXT PRIMARY KEY CHECK (id GLOB 'shr_*'),
    source_organisation_id TEXT NOT NULL REFERENCES organisation (id),
    scope TEXT NOT NULL CHECK ${SCOPE},
    receiving_organisation_id TEXT NOT NULL REFERENCES organisation (id),
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  ) STRICT`,
  `CREATE UNIQUE INDEX share_receiver ON share (scope, receiving_organisation_id)
   WHERE revoked_at IS NULL`,

  `CREATE TABLE backup (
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
    kind TEXT NOT NULL CHECK (kind IN ('scheduled', 'manual', 'safety')),
    object_key TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed', 'deleting', 'missing')),
    size_bytes INTEGER CHECK (size_bytes >= 0),
    sha256 TEXT,
    -- Whether its copy held the volume's managed files: its volume's setting when it was taken.
    managed_files INTEGER NOT NULL DEFAULT 0 CHECK (managed_files IN (0, 1)),
    -- The order backups were taken in, whatever the wall clock said: allocated from
    -- installation.backup_seq when the copy finishes.
    seq INTEGER UNIQUE,
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    CHECK (state NOT IN ('done', 'missing') OR (size_bytes IS NOT NULL AND sha256 IS NOT NULL))
  ) STRICT`,
  `CREATE INDEX backup_project ON backup (project_id, created_at)`,
  `CREATE INDEX backup_volume ON backup (volume_id, seq)`,
  `CREATE INDEX backup_integration ON backup (destination_integration_id)
   WHERE destination_integration_id IS NOT NULL`,
  `CREATE TRIGGER backup_seq AFTER INSERT ON backup WHEN NEW.seq IS NULL
   BEGIN
     UPDATE installation SET backup_seq = backup_seq + 1;
     UPDATE backup SET seq = (SELECT backup_seq FROM installation) WHERE id = NEW.id;
   END`,
  // Pin active restore source backups in 'done' state; serialized writes prevent a race between admission and deletion.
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
    updated_at INTEGER NOT NULL,
    UNIQUE (organisation_id, name)
  ) STRICT`,
  `CREATE INDEX integration_secret_version ON integration (credential_secret_version_id)
   WHERE credential_secret_version_id IS NOT NULL`,

  // Inserted before its operation row exists, so `operation_id` has no foreign key.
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
  `CREATE INDEX build_project ON build (project_id, created_at)`,
  `CREATE INDEX build_image ON build (image_id)
   WHERE image_id IS NOT NULL AND image_removed_at IS NULL`,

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
  `CREATE INDEX upload_expires ON upload (expires_at)`,

  `CREATE TABLE history_entry (
    id TEXT PRIMARY KEY CHECK (id GLOB 'aud_*'),
    at INTEGER NOT NULL,
    organisation_id TEXT,
    project_id TEXT,
    unit_id TEXT,
    actor TEXT NOT NULL,
    verb TEXT NOT NULL,
    targets_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(targets_json)),
    detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
    operation_id TEXT,
    request_id TEXT,
    -- The deepest place the entry is filed under, the node for none.
    place TEXT GENERATED ALWAYS AS (CASE
      WHEN unit_id IS NOT NULL THEN 'unit:' || unit_id
      WHEN project_id IS NOT NULL THEN 'project:' || project_id
      WHEN organisation_id IS NOT NULL THEN 'org:' || organisation_id
      ELSE 'node' END) VIRTUAL
  ) STRICT`,
  `CREATE INDEX history_entry_place ON history_entry (place, at, id)`,
  `CREATE INDEX history_entry_at ON history_entry (at)`,
  immutable("history_entry"),

  // Cascade-delete configuration rows when retiring a unit, keeping history, runs, specs, and allocations.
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
  // Bump `gateway_revision` on any route-affecting change so Caddy always reconciles.
  `CREATE TRIGGER domain_claim_gateway_insert AFTER INSERT ON domain_claim
   WHEN NEW.kind = 'http'
   BEGIN UPDATE installation SET gateway_revision = gateway_revision + 1; END`,
  `CREATE TRIGGER domain_claim_gateway_delete AFTER DELETE ON domain_claim
   WHEN OLD.kind = 'http'
   BEGIN
     UPDATE installation SET gateway_revision = gateway_revision + 1;
     ${fenceRoute("OLD.acme_state = 'active'")}
   END`,
  `CREATE TRIGGER domain_claim_gateway_update
   AFTER UPDATE OF port_id, hostname, acme_state, dns_integration_id, origin_lock
   ON domain_claim
   WHEN NEW.kind = 'http'
   BEGIN
     UPDATE installation SET gateway_revision = gateway_revision + 1;
     ${fenceRoute(
       `OLD.acme_state = 'active' AND (NEW.acme_state <> 'active'
         OR NEW.hostname <> OLD.hostname OR NEW.port_id <> OLD.port_id)`,
     )}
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

  `CREATE VIEW active_secret_ref (id) AS
   SELECT id FROM (
     SELECT secret_version_id AS id FROM variable
     UNION ALL
     SELECT credential_secret_version_id FROM integration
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
];

const MIGRATIONS = {
  "0001_schema": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
      concurrency: 1,
      discard: true,
    });
    const id = yield* Ids.make("ins");
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT INTO installation (singleton, id, created_at, updated_at)
      VALUES (1, ${id}, ${now}, ${now})
    `;
    // Hardcoded migration-1 built-in roles (never import live constants) so fresh and upgraded DBs match.
    yield* sql`
      INSERT INTO role
        (id, organisation_id, name, console_level, power_level, data_level, configuration_level,
          network_level, access_level, created_at, updated_at)
      VALUES
        ('rol_00000000000000000000000001', NULL, 'Owner',
          'write', 'write', 'full', 'full', 'write', 'write', ${now}, ${now}),
        ('rol_00000000000000000000000002', NULL, 'Operator',
          'write', 'write', 'write', 'read', 'read', 'read', ${now}, ${now}),
        ('rol_00000000000000000000000003', NULL, 'Viewer',
          'read', 'read', 'read', 'read', 'read', 'read', ${now}, ${now}),
        ('rol_00000000000000000000000004', NULL, 'Host',
          'write', 'write', 'full', 'write', 'write', 'read', ${now}, ${now})
    `;
  }),
};

export const migrations = SqliteMigrator.fromRecord(MIGRATIONS);

export const migrationsThrough = (id: number) =>
  SqliteMigrator.fromRecord(
    Object.fromEntries(
      Object.entries(MIGRATIONS).filter(([key]) => Number.parseInt(key, 10) <= id),
    ),
  );

/** Highest shipped migration ID; migrations <= this value are frozen (`0` until v0.1 ships). */
export const FROZEN_THROUGH = 0;

export const LATEST_MIGRATION = Math.max(
  ...Object.keys(MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);
