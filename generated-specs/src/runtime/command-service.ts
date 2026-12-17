import { createHash, pbkdf2Sync, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { SpanKind, SpanStatusCode, metrics, trace, type Counter, type Histogram } from '@opentelemetry/api';
import type { Pool } from 'pg';
import { DomainValidationError } from '../compilacion-e-implementacion-de-contratos-g-rpc-y-graph-ql-en-gherkin-ai/domain/compilacion-e-implementacion-de-contratos-g-rpc-y-graph-ql-en-gherkin-ai.aggregate';
import { CompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAiAggregate, type CompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAiCommand, type CompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAiState } from '../compilacion-e-implementacion-de-contratos-g-rpc-y-graph-ql-en-gherkin-ai/domain/compilacion-e-implementacion-de-contratos-g-rpc-y-graph-ql-en-gherkin-ai.aggregate';
import { CONTRACTS, NotFoundError, authorize, isSensitive, normalizeMoney, validate, type Caller } from './contract';
import { ForbiddenError, PayloadValidationError, masked, ownerScope } from './contract';
import { schemaName } from './schema';
import { contextFrom, traceparentOf, tracer } from './telemetry';

interface LoadedAggregate {
  readonly state: string;
  readonly version: number;
}

type DomainCommand = { id: string; payload: Record<string, unknown> };

/** How the command service creates, restores and runs commands on one aggregate type. */
interface AggregateRuntime {
  create(id: string): LoadedAggregate;
  restore(id: string, state: string, version: number): LoadedAggregate;
  commands: Record<string, (aggregate: LoadedAggregate, command: DomainCommand) => { type: string; version: number }>;
}

/** Every aggregate of this service, by aggregate type (one per feature). */
const AGGREGATES: Record<string, AggregateRuntime> = {
  CompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAi: {
    create: id => new CompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAiAggregate(id),
    restore: (id, state, version) => CompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAiAggregate.restore(id, state as CompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAiState, version),
    commands: {
      process_compilacion_e_implementacion_de_contratos_g_rpc_y_graph_ql_en_gherkin_ai: (a, c) => (a as CompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAiAggregate).processCompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAi(c as CompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAiCommand)
    }
  }
};

/** Aggregate type used when a request does not name one. */
export const DEFAULT_AGGREGATE = 'CompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAi';

type CommandMetrics = { commands: Counter; duration: Histogram };
let metricsOf: { provider: unknown; instruments: CommandMetrics } | undefined;

/** The RED instruments of the commands, from the global meter provider (the SDK one once runtime/otel.ts starts). */
export function commandMetrics(): CommandMetrics {
  const provider = metrics.getMeterProvider();
  if (metricsOf?.provider !== provider) {
    const meter = metrics.getMeter('ghk.runtime');
    metricsOf = {
      provider,
      instruments: {
        commands: meter.createCounter('ghk.commands', { unit: '{command}', description: 'Commands handled, by aggregate type, command and outcome' }),
        duration: meter.createHistogram('ghk.command.duration', { unit: 's', description: 'Time to handle a command', advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] } })
      }
    };
  }
  return metricsOf.instruments;
}

export interface CommandRequest {
  tenantId: string;
  /** Aggregate type (feature), e.g. 'CompilacionEImplementacionDeContratosGRpcYGraphQlEnGherkinAi'; defaults to DEFAULT_AGGREGATE. */
  aggregateType?: string;
  aggregateId: string;
  command: string;
  payload?: Record<string, unknown>;
  idempotencyKey?: string;
  /** Incoming W3C traceparent (e.g. from the HTTP request). */
  traceparent?: string;
  /** Roles and permissions of the token: checked against the command's contract when given. */
  caller?: Caller;
}

/** An aggregate as the reads return it: its id, state, version and the fields its commands wrote. */
export type ReadItem = Record<string, unknown> & { id: string; state: string; version: number };

export interface ListResult {
  items: ReadItem[];
  page: number;
  size: number;
  total: number;
}

const FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Fields that are secrets: never stored in the read model. */
const SECRET = /^(password|password_confirmation|current_password|new_password|passwd|secret|token|api_key|apikey)$/i;
/** Fields whose name starts with _ are the service's own (a password hash): never written by a command, never read. */
const visible = (data: Record<string, unknown>) => Object.fromEntries(Object.entries(data).filter(([k]) => !k.startsWith('_')));
const parseData = (text: unknown): Record<string, unknown> => {
  try {
    const value = JSON.parse(String(text ?? '{}'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
};

/**
 * 3.8.0 PD-02: the fingerprint of a command's body (keys sorted), kept with its Idempotency-Key. The same key with
 * another body is refused (key-reused, 422 IDEMPOTENCY_KEY_REUSED) instead of answering the first request's result.
 */
export function bodyFingerprint(payload: Record<string, unknown>): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical((v as Record<string, unknown>)[k])])) : v;
  return createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex').slice(0, 32);
}

export interface CommandResult {
  status: 'created' | 'replayed' | 'in-progress' | 'key-reused';
  aggregateId: string;
  eventType?: string;
  version?: number;
}

/**
 * Executes a command in one transaction: idempotency claim, aggregate load (FOR UPDATE),
 * domain logic, aggregate save and outbox insert. A domain error rolls everything back.
 */
export class CommandService {
  private readonly s: string;

  constructor(private readonly pool: Pool, schema = 'public') {
    this.s = schemaName(schema);
  }

  /**
   * Runs a command and records its RED metrics (K-11): ghk.commands (count, by aggregate.type, command and outcome:
   * created, replayed, in_progress, rejected, forbidden, not_found, error) and ghk.command.duration (seconds).
   */
  async handle(req: CommandRequest): Promise<CommandResult> {
    const started = performance.now();
    let outcome = 'error';
    try {
      const result = await this.run(req);
      outcome = result.status.replace('-', '_');
      return result;
    } catch (err) {
      const name = (err as Error)?.name;
      outcome = name === 'ForbiddenError' ? 'forbidden' : name === 'NotFoundError' ? 'not_found' : name === 'DomainValidationError' ? 'rejected' : 'error';
      throw err;
    } finally {
      const attributes = { 'aggregate.type': req.aggregateType ?? DEFAULT_AGGREGATE, command: req.command, outcome };
      const { commands, duration } = commandMetrics();
      commands.add(1, attributes);
      duration.record((performance.now() - started) / 1000, attributes);
    }
  }

  private async run(req: CommandRequest): Promise<CommandResult> {
    if (!req.tenantId) throw new DomainValidationError('tenantId is required');
    const aggregateType = req.aggregateType ?? DEFAULT_AGGREGATE;
    const kind = AGGREGATES[aggregateType];
    if (!kind) throw new DomainValidationError(`Unknown aggregate type ${aggregateType}`);
    // 3.8.0 S-07: an Idempotency-Key replays only the same command on the same aggregate.
    if (req.idempotencyKey) req = { ...req, idempotencyKey: `${aggregateType}|${req.aggregateId}|${req.command}|${req.idempotencyKey}` };
    const op = CONTRACTS[aggregateType]?.commands[req.command];
    if (req.caller) authorize(op, req.caller, `${aggregateType}.${req.command}`);
    // Fields starting with _ belong to the service (the identity's password hash): a command never writes them.
    const payload = Object.fromEntries(Object.entries(req.payload ?? {}).filter(([k]) => !k.startsWith('_')));
    validate(op, payload);
    normalizeMoney(op, payload);
    const parent = contextFrom(req.traceparent);
    const span = tracer().startSpan(`${aggregateType}.${req.command}`, {
      kind: SpanKind.INTERNAL,
      attributes: { 'tenant.id': req.tenantId, 'aggregate.id': req.aggregateId }
    }, parent);
    const ctx = trace.setSpan(parent, span);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (req.idempotencyKey) {
        // 3.8.0 PD-02: the body's fingerprint goes in a row of its own (<key>#body), so the stored response keeps its shape.
        const body = bodyFingerprint(payload);
        const claim = await client.query(`INSERT INTO ${this.s}.ghk_idempotency (tenant_id, key, status) VALUES ($1, $2, 'PROCESSING') ON CONFLICT DO NOTHING`, [req.tenantId, req.idempotencyKey]);
        if (claim.rowCount === 0) {
          const { rows } = await client.query(`SELECT status, response FROM ${this.s}.ghk_idempotency WHERE tenant_id = $1 AND key = $2`, [req.tenantId, req.idempotencyKey]);
          const seen = await client.query(`SELECT status, response FROM ${this.s}.ghk_idempotency WHERE tenant_id = $1 AND key = $2`, [req.tenantId, `${req.idempotencyKey}#body`]);
          await client.query('COMMIT');
          if (seen.rows[0] && seen.rows[0].status !== body) return { status: 'key-reused', aggregateId: req.aggregateId };
          if (rows[0]?.status === 'COMPLETED') return { ...(JSON.parse(rows[0].response) as CommandResult), status: 'replayed' };
          return { status: 'in-progress', aggregateId: req.aggregateId };
        }
        await client.query(`INSERT INTO ${this.s}.ghk_idempotency (tenant_id, key, status) VALUES ($1, $2, $3)`, [req.tenantId, `${req.idempotencyKey}#body`, body]);
      }
      const { rows } = await client.query(`SELECT state, version, data, owner_id FROM ${this.s}.ghk_aggregates WHERE tenant_id = $1 AND aggregate_type = $2 AND id = $3 FOR UPDATE`, [req.tenantId, aggregateType, req.aggregateId]);
      // BOLA: another owner's aggregate does not exist for this caller (404, not 403: its existence is not revealed).
      const scope = ownerScope(aggregateType, req.caller);
      if (rows[0] && scope !== undefined && (scope === null || rows[0].owner_id !== scope)) throw new NotFoundError(`${aggregateType} ${req.aggregateId} was not found`);
      if (!rows[0] && scope === null) throw new ForbiddenError(`${aggregateType} needs a token with a subject (sub) to own what it creates`);
      const aggregate = rows[0]
        ? kind.restore(req.aggregateId, String(rows[0].state), Number(rows[0].version))
        : kind.create(req.aggregateId);
      const handler = kind.commands[req.command];
      // 3.8.0 S-05: a command the aggregate does not declare is not there (404), not a broken rule (422).
      if (!handler) throw new NotFoundError(`Unknown command ${req.command}`);
      // Secrets (a password, a reset token) are validated, never stored: not in the read model, not in the event.
      const stored = Object.fromEntries(Object.entries(payload).filter(([k]) => !SECRET.test(k) && !isSensitive(aggregateType, k)));
      const event = handler(aggregate, { id: req.aggregateId, payload: stored });
      // The read model: the fields the commands wrote, the last value of each.
      const data: Record<string, unknown> = { ...parseData(rows[0]?.data), ...stored };
      // The owner is set once, when the aggregate is created: the caller, or the payload's owner field when a bypass
      // role (a teller) creates it for a customer. Its field in the read model always names it.
      const ownerField = CONTRACTS[aggregateType]?.owner;
      const owner: string | null = rows[0]
        ? (rows[0].owner_id ?? null)
        : !ownerField ? null : scope !== undefined ? scope : (payload[ownerField] != null && payload[ownerField] !== '' ? String(payload[ownerField]) : req.caller?.subject ?? null);
      if (ownerField && owner !== null) data[ownerField] = owner;

      await client.query(
        `INSERT INTO ${this.s}.ghk_aggregates (tenant_id, aggregate_type, id, state, version, data, deleted, owner_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (tenant_id, aggregate_type, id) DO UPDATE SET state = EXCLUDED.state, version = EXCLUDED.version, data = EXCLUDED.data, deleted = EXCLUDED.deleted, updated_at = now()`,
        [req.tenantId, aggregateType, req.aggregateId, aggregate.state, aggregate.version, JSON.stringify(data), Boolean(op?.deletes), owner]
      );
      // A command of a role aggregate (AssignDocente) gives its role to the user it names, or to the caller.
      const role = CONTRACTS[aggregateType]?.grants?.[req.command];
      const user = payload.user_id ?? payload.userId ?? req.caller?.subject;
      if (role && user !== undefined) await client.query(`UPDATE __SCHEMA__.ghk_aggregates SET data = jsonb_set(data::jsonb, '{roles}', (SELECT COALESCE(jsonb_agg(DISTINCT r), '[]'::jsonb) FROM jsonb_array_elements_text(COALESCE(data::jsonb -> 'roles', '[]'::jsonb) || jsonb_build_array($3::text)) AS r))::text, version = version + 1, updated_at = now() WHERE tenant_id = $1 AND aggregate_type = 'User' AND NOT deleted AND (id = $2 OR data::jsonb ->> 'legacy_id' = $2)`.split('__SCHEMA__').join(this.s), [req.tenantId, String(user), role]);
      await client.query(
        `INSERT INTO ${this.s}.ghk_outbox (id, tenant_id, aggregate_id, event_type, payload, traceparent) VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), req.tenantId, req.aggregateId, event.type, JSON.stringify(event), traceparentOf(ctx) ?? null]
      );
      const result: CommandResult = { status: 'created', aggregateId: req.aggregateId, eventType: event.type, version: event.version };
      if (req.idempotencyKey) {
        await client.query(`UPDATE ${this.s}.ghk_idempotency SET status = 'COMPLETED', response = $3 WHERE tenant_id = $1 AND key = $2`, [req.tenantId, req.idempotencyKey, JSON.stringify(result)]);
      }
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
      throw err;
    } finally {
      client.release();
      span.end();
    }
  }

  /** The aggregate as tenant `tenantId` sees it (undefined for other tenants' aggregates). */
  async load(tenantId: string, aggregateId: string, aggregateType = DEFAULT_AGGREGATE): Promise<{ state: string; version: number } | undefined> {
    const { rows } = await this.pool.query(`SELECT state, version FROM ${this.s}.ghk_aggregates WHERE tenant_id = $1 AND aggregate_type = $2 AND id = $3`, [tenantId, aggregateType, aggregateId]);
    return rows[0] ? { state: rows[0].state, version: Number(rows[0].version) } : undefined;
  }

  /**
   * The tenant's aggregates of a type that no command deleted, newest first. `filters` keeps those whose field equals
   * the value (`?editorial_id=7`: the ListXByEditorial reads of the features).
   */
  async list(tenantId: string, aggregateType: string, filters: Record<string, string> = {}, page = 1, size = 20, caller?: Caller): Promise<ListResult> {
    if (caller) authorize(CONTRACTS[aggregateType]?.list, caller, `${aggregateType}.list`);
    return this.items(tenantId, aggregateType, filters, page, size, caller);
  }

  /**
   * A named query of the features (3.8.0 PD-05), GET <route>/queries/<name>: the list with the query's own roles. A
   * By<Field> query requires that filter (422). An unknown name is not found.
   */
  async query(tenantId: string, aggregateType: string, name: string, filters: Record<string, string> = {}, page = 1, size = 20, caller?: Caller): Promise<ListResult> {
    const key = name.replace(/-/g, '_');
    const op = CONTRACTS[aggregateType]?.queries?.[key];
    if (!op) throw new NotFoundError(`${aggregateType} has no query ${name}`);
    if (caller) authorize(op, caller, `${aggregateType}.${key}`);
    if (op.by && !filters[op.by]) throw new PayloadValidationError([{ field: op.by, rule: 'required', message: `${op.by} is required` }]);
    return this.items(tenantId, aggregateType, filters, page, size, caller);
  }

  /** Every live aggregate of a type, in every tenant: what a scheduled command runs on (runtime/scheduler.ts). */
  async scheduledTargets(aggregateType: string): Promise<{ tenantId: string; id: string }[]> {
    const { rows } = await this.pool.query(`SELECT tenant_id, id FROM ${this.s}.ghk_aggregates WHERE aggregate_type = $1 AND NOT deleted ORDER BY tenant_id, id`, [aggregateType]);
    return rows.map(r => ({ tenantId: r.tenant_id, id: r.id }));
  }

  private async items(tenantId: string, aggregateType: string, filters: Record<string, string>, page: number, size: number, caller?: Caller): Promise<ListResult> {
    const p = Math.max(1, Math.floor(page) || 1);
    const n = Math.min(200, Math.max(1, Math.floor(size) || 20));
    const where = ['tenant_id = $1', 'aggregate_type = $2', 'NOT deleted'];
    const params: unknown[] = [tenantId, aggregateType];
    // BOLA: a caller limited to its own aggregates lists only those.
    const scope = ownerScope(aggregateType, caller);
    if (scope === null) return { items: [], page: Math.max(1, Math.floor(page) || 1), size: Math.min(200, Math.max(1, Math.floor(size) || 20)), total: 0 };
    if (scope !== undefined) {
      params.push(scope);
      where.push(`owner_id = $${params.length}`);
    }
    for (const [k, v] of Object.entries(filters)) {
      if (!FIELD.test(k) || k.startsWith('_')) continue;
      params.push(k, String(v));
      where.push(`(data::jsonb ->> $${params.length - 1}) = $${params.length}`);
    }
    const sql = `FROM ${this.s}.ghk_aggregates WHERE ${where.join(' AND ')}`;
    const total = Number((await this.pool.query(`SELECT count(*) AS n ${sql}`, params)).rows[0].n);
    const { rows } = await this.pool.query(`SELECT id, state, version, data ${sql} ORDER BY updated_at DESC, id LIMIT ${n} OFFSET ${(p - 1) * n}`, params);
    return { items: rows.map(r => ({ ...masked(aggregateType, visible(parseData(r.data))), id: r.id, state: r.state, version: Number(r.version) })), page: p, size: n, total };
  }

  /** One aggregate of the tenant (undefined when it does not exist, belongs to another tenant or was deleted). */
  async get(tenantId: string, aggregateType: string, aggregateId: string, caller?: Caller): Promise<ReadItem | undefined> {
    if (caller) authorize(CONTRACTS[aggregateType]?.get, caller, `${aggregateType}.get`);
    // BOLA: another owner's aggregate is not found.
    const scope = ownerScope(aggregateType, caller);
    if (scope === null) return undefined;
    const { rows } = await this.pool.query(
      `SELECT id, state, version, data FROM ${this.s}.ghk_aggregates WHERE tenant_id = $1 AND aggregate_type = $2 AND id = $3 AND NOT deleted${scope !== undefined ? ' AND owner_id = $4' : ''}`,
      scope !== undefined ? [tenantId, aggregateType, aggregateId, scope] : [tenantId, aggregateType, aggregateId]);
    return rows[0] ? { ...masked(aggregateType, visible(parseData(rows[0].data))), id: rows[0].id, state: rows[0].state, version: Number(rows[0].version) } : undefined;
  }
}

/** A user of the identity service: what the sign-in returns and the token carries. */
export interface Account {
  id: string;
  tenantId: string;
  email: string;
  name?: string;
  roles: string[];
  permissions: string[];
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

const ITERATIONS = 120000;

/** `pbkdf2_sha256$<iterations>$<salt>$<hash>` (base64): the format every stack of gherkin-ai reads. */
export function hashPassword(password: string, salt = randomBytes(16), iterations = ITERATIONS): string {
  return `pbkdf2_sha256$${iterations}$${salt.toString('base64')}$${pbkdf2Sync(password, salt, iterations, 32, 'sha256').toString('base64')}`;
}

export function verifyPassword(password: string, stored: unknown): boolean {
  const [scheme, iterations, salt, hash] = String(stored ?? '').split('$');
  if (scheme !== 'pbkdf2_sha256' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const given = pbkdf2Sync(password, Buffer.from(salt, 'base64'), Number(iterations), expected.length, 'sha256');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(',').map(s => s.trim()).filter(Boolean) : []);

