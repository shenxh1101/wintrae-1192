import type {
  IStorage,
  Assignment,
  Batch,
  ReviewerProfile,
  CommentTemplate,
  WebhookConfig,
  WebhookDeliveryRecord,
  AssignmentListQuery,
  AssignmentPageQuery,
  ListPage,
  AssignmentHistoryRecord,
  CallbackEventType,
  WebhookDeliveryStatus,
} from '../types';
import { AssignmentStatus, AssignmentException } from '../types';
import { generateId, now } from '../utils/id';

const ASSIGNMENT_HASH_PREFIX = 'hw:assignment:';
const BATCH_HASH_PREFIX = 'hw:batch:';
const REVIEWER_HASH_PREFIX = 'hw:reviewer:';
const TEMPLATE_HASH_PREFIX = 'hw:template:';
const WEBHOOK_HASH_PREFIX = 'hw:webhook:';
const DELIVERY_HASH_PREFIX = 'hw:delivery:';
const BATCH_ASSIGNMENTS_ZSET = 'hw:idx:batch:';
const STUDENT_ASSIGNMENTS_ZSET = 'hw:idx:student:';
const REVIEWER_ASSIGNMENTS_ZSET = 'hw:idx:reviewer:';
const STATUS_ASSIGNMENTS_SET = 'hw:idx:status:';
const EXCEPTION_ASSIGNMENTS_SET = 'hw:idx:exception:';
const REVIEWER_CATEGORY_SET = 'hw:idx:reviewer_cat:';
const TEMPLATE_CATEGORY_SET = 'hw:idx:template_cat:';
const ASSIGNMENT_IDS_SET = 'hw:all:assignment_ids';
const BATCH_IDS_SET = 'hw:all:batch_ids';
const REVIEWER_IDS_SET = 'hw:all:reviewer_ids';
const TEMPLATE_IDS_SET = 'hw:all:template_ids';
const WEBHOOK_IDS_SET = 'hw:all:webhook_ids';
const DELIVERY_IDS_SET = 'hw:all:delivery_ids';
const CACHE_TTL_SECONDS = 60 * 60 * 24;
const INDEX_TTL_SECONDS = 60 * 60 * 24 * 7;

export interface RedisClientLike {
  hset(key: string, field: string, value: string): Promise<number>;
  hget(key: string, field: string): Promise<string | null>;
  hgetAll(key: string): Promise<Record<string, string>>;
  hdel(key: string, ...fields: string[]): Promise<number>;
  del(...keys: string[]): Promise<number>;
  expire(key: string, seconds: number): Promise<boolean>;
  zadd(key: string, score: number, member: string): Promise<number>;
  zrem(key: string, member: string): Promise<number>;
  zrange(key: string, start: number, stop: number): Promise<string[]>;
  zrevrange(key: string, start: number, stop: number): Promise<string[]>;
  zcard(key: string): Promise<number>;
  sadd(key: string, ...members: string[]): Promise<number>;
  srem(key: string, ...members: string[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
  scard(key: string): Promise<number>;
  multi(): RedisPipelineLike;
  pipeline(): RedisPipelineLike;
}

export interface RedisPipelineLike {
  hset(key: string, field: string, value: string): this;
  hget(key: string, field: string): this;
  hgetAll(key: string): this;
  hdel(key: string, ...fields: string[]): this;
  del(...keys: string[]): this;
  expire(key: string, seconds: number): this;
  zadd(key: string, score: number, member: string): this;
  zrem(key: string, member: string): this;
  zrange(key: string, start: number, stop: number): this;
  zrevrange(key: string, start: number, stop: number): this;
  zcard(key: string): this;
  sadd(key: string, ...members: string[]): this;
  srem(key: string, ...members: string[]): this;
  smembers(key: string): this;
  scard(key: string): this;
  exec<T = unknown[]>(): Promise<T>;
}

export class RedisStorageAdapter implements IStorage {
  constructor(
    private readonly redis: RedisClientLike,
    private readonly fallback?: IStorage,
    private readonly ttlSeconds = CACHE_TTL_SECONDS
  ) {}

  private static enc<T>(value: T): string {
    return JSON.stringify(value);
  }

  private static dec<T>(raw: string | null | undefined): T | undefined {
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  private static async withFallback<T>(
    cacheFn: () => Promise<T | undefined>,
    fallbackFn?: () => Promise<T | undefined>,
    afterHit?: (v: T) => Promise<void>
  ): Promise<T | undefined> {
    const cached = await cacheFn();
    if (cached !== undefined) return cached;
    if (!fallbackFn) return undefined;
    const fromDb = await fallbackFn();
    if (fromDb !== undefined && afterHit) await afterHit(fromDb);
    return fromDb;
  }

  async getAssignment(id: string): Promise<Assignment | undefined> {
    return RedisStorageAdapter.withFallback<Assignment>(
      async () => {
        const raw = await this.redis.hget(ASSIGNMENT_HASH_PREFIX + id, 'data');
        return RedisStorageAdapter.dec<Assignment>(raw);
      },
      this.fallback ? () => this.fallback!.getAssignment(id) : undefined,
      async (a) => this.saveAssignment(a)
    );
  }

  async batchGetAssignments(ids: string[]): Promise<Assignment[]> {
    if (ids.length === 0) return [];
    const result: Assignment[] = [];
    const missingIds: string[] = [];
    const pipe = this.redis.pipeline();
    for (const id of ids) pipe.hget(ASSIGNMENT_HASH_PREFIX + id, 'data');
    const raws = (await pipe.exec()) as (string | null)[];
    for (let i = 0; i < ids.length; i++) {
      const parsed = RedisStorageAdapter.dec<Assignment>(raws[i]);
      if (parsed) result.push(parsed);
      else missingIds.push(ids[i]);
    }
    if (missingIds.length > 0 && this.fallback) {
      const fromDb = await this.fallback.batchGetAssignments(missingIds);
      for (const a of fromDb) {
        await this.saveAssignment(a);
        result.push(a);
      }
    }
    return result;
  }

  async saveAssignment(assignment: Assignment): Promise<void> {
    const key = ASSIGNMENT_HASH_PREFIX + assignment.id;
    const pipe = this.redis.pipeline();
    pipe.hset(key, 'data', RedisStorageAdapter.enc(assignment));
    pipe.expire(key, this.ttlSeconds);
    pipe.sadd(ASSIGNMENT_IDS_SET, assignment.id);
    pipe.zadd(BATCH_ASSIGNMENTS_ZSET + assignment.batchId, assignment.createdAt, assignment.id);
    pipe.expire(BATCH_ASSIGNMENTS_ZSET + assignment.batchId, INDEX_TTL_SECONDS);
    pipe.zadd(STUDENT_ASSIGNMENTS_ZSET + assignment.studentId, assignment.createdAt, assignment.id);
    pipe.expire(STUDENT_ASSIGNMENTS_ZSET + assignment.studentId, INDEX_TTL_SECONDS);
    if (assignment.reviewerId) {
      pipe.zadd(REVIEWER_ASSIGNMENTS_ZSET + assignment.reviewerId, assignment.createdAt, assignment.reviewerId);
      pipe.expire(REVIEWER_ASSIGNMENTS_ZSET + assignment.reviewerId, INDEX_TTL_SECONDS);
    }
    pipe.sadd(STATUS_ASSIGNMENTS_SET + assignment.status, assignment.id);
    if (assignment.exception && assignment.exception !== AssignmentException.NONE) {
      pipe.sadd(EXCEPTION_ASSIGNMENTS_SET + assignment.exception, assignment.id);
    }
    for (const s of Object.values(AssignmentStatus)) {
      if (s !== assignment.status) pipe.srem(STATUS_ASSIGNMENTS_SET + s, assignment.id);
    }
    for (const e of Object.values(AssignmentException)) {
      if (e !== AssignmentException.NONE && e !== assignment.exception) {
        pipe.srem(EXCEPTION_ASSIGNMENTS_SET + e, assignment.id);
      }
    }
    await pipe.exec();
    if (this.fallback) await this.fallback.saveAssignment(assignment);
  }

  async batchSaveAssignments(assignments: Assignment[]): Promise<void> {
    for (const a of assignments) await this.saveAssignment(a);
  }

  async listAssignments(filters?: Partial<Assignment>): Promise<Assignment[]> {
    return this.listAssignmentsByQuery(filters as AssignmentListQuery);
  }

  async listAssignmentsByQuery(query: AssignmentListQuery): Promise<Assignment[]> {
    let candidateIds: Set<string> | null = null;

    const addFromSet = async (keyFn: () => Promise<string[]>) => {
      const arr = await keyFn();
      const s = new Set(arr);
      if (candidateIds === null) candidateIds = s;
      else candidateIds = new Set([...candidateIds].filter((x) => s.has(x)));
    };

    if (query.batchId) await addFromSet(() => this.redis.zrange(BATCH_ASSIGNMENTS_ZSET + query.batchId, 0, -1));
    if (query.studentId) await addFromSet(() => this.redis.zrange(STUDENT_ASSIGNMENTS_ZSET + query.studentId, 0, -1));
    if (query.reviewerId) await addFromSet(() => this.redis.zrange(REVIEWER_ASSIGNMENTS_ZSET + query.reviewerId, 0, -1));
    if (query.statuses && query.statuses.length > 0) {
      const union: Set<string> = new Set();
      for (const s of query.statuses) {
        const arr = await this.redis.smembers(STATUS_ASSIGNMENTS_SET + s);
        for (const id of arr) union.add(id);
      }
      if (candidateIds === null) candidateIds = union;
      else candidateIds = new Set([...candidateIds].filter((x) => union.has(x)));
    }
    if (query.exceptions && query.exceptions.length > 0) {
      const union: Set<string> = new Set();
      for (const e of query.exceptions) {
        const arr = await this.redis.smembers(EXCEPTION_ASSIGNMENTS_SET + e);
        for (const id of arr) union.add(id);
      }
      if (candidateIds === null) candidateIds = union;
      else candidateIds = new Set([...candidateIds].filter((x) => union.has(x)));
    }
    if (query.onlyTimeout) {
      const arr = await this.redis.smembers(EXCEPTION_ASSIGNMENTS_SET + AssignmentException.REVIEWER_TIMEOUT);
      const s = new Set(arr);
      if (candidateIds === null) candidateIds = s;
      else candidateIds = new Set([...candidateIds].filter((x) => s.has(x)));
    }

    let ids: string[];
    if (candidateIds === null) {
      ids = await this.allAssignmentIds();
    } else {
      ids = [...candidateIds];
    }

    if (ids.length === 0) {
      if (this.fallback) return this.fallback.listAssignmentsByQuery(query);
      return [];
    }

    const all = await this.batchGetAssignments(ids);
    let filtered = all;

    if (query.submittedAfter !== undefined) {
      filtered = filtered.filter((a) => (a.submittedAt ?? 0) >= query.submittedAfter!);
    }
    if (query.submittedBefore !== undefined) {
      filtered = filtered.filter((a) => (a.submittedAt ?? 0) <= query.submittedBefore!);
    }
    if (query.includeExpired === false) {
      filtered = filtered.filter((a) => a.status !== AssignmentStatus.EXPIRED);
    }
    if (query.keyword) {
      const kw = query.keyword.toLowerCase();
      filtered = filtered.filter(
        (a) =>
          a.title.toLowerCase().includes(kw) ||
          a.content.toLowerCase().includes(kw) ||
          (a.overallComment ?? '').toLowerCase().includes(kw)
      );
    }

    filtered.sort((a, b) => b.updatedAt - a.updatedAt);
    return filtered;
  }

  async listAssignmentsPaginated(query: AssignmentPageQuery): Promise<ListPage<Assignment>> {
    const all = await this.listAssignmentsByQuery(query);
    const orderBy = query.orderBy ?? 'createdAt';
    const direction = query.orderDirection === 'asc' ? 1 : -1;
    all.sort((a, b) => {
      const av = (a as unknown as Record<string, number>)[orderBy] ?? 0;
      const bv = (b as unknown as Record<string, number>)[orderBy] ?? 0;
      return (av - bv) * direction;
    });
    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.max(1, Math.min(500, query.pageSize ?? 20));
    const total = all.length;
    const start = (page - 1) * pageSize;
    const items = all.slice(start, start + pageSize);
    return {
      items,
      total,
      page,
      pageSize,
      hasMore: start + pageSize < total,
    };
  }

  async countAssignments(query: AssignmentListQuery): Promise<number> {
    const items = await this.listAssignmentsByQuery(query);
    return items.length;
  }

  async updateAssignmentException(
    id: string,
    exception: AssignmentException,
    historyRecord?: AssignmentHistoryRecord
  ): Promise<void> {
    const a = await this.getAssignment(id);
    if (!a) return;
    a.exception = exception;
    a.updatedAt = now();
    if (historyRecord) {
      a.history.push({ ...historyRecord });
    }
    await this.saveAssignment(a);
  }

  private async allAssignmentIds(): Promise<string[]> {
    const ids = await this.redis.smembers(ASSIGNMENT_IDS_SET);
    if (ids.length === 0 && this.fallback) {
      const all = await this.fallback.listAssignmentsByQuery({});
      for (const a of all) await this.saveAssignment(a);
      return all.map((a) => a.id);
    }
    return ids;
  }

  async listAssignmentsByBatchId(batchId: string): Promise<Assignment[]> {
    const ids = await this.redis.zrevrange(BATCH_ASSIGNMENTS_ZSET + batchId, 0, -1);
    if (ids.length === 0) {
      if (this.fallback) return this.fallback.listAssignmentsByQuery({ batchId });
      return [];
    }
    return this.batchGetAssignments(ids);
  }

  async listAssignmentsByStudentId(studentId: string): Promise<Assignment[]> {
    const ids = await this.redis.zrevrange(STUDENT_ASSIGNMENTS_ZSET + studentId, 0, -1);
    if (ids.length === 0) {
      if (this.fallback) return this.fallback.listAssignmentsByQuery({ studentId });
      return [];
    }
    return this.batchGetAssignments(ids);
  }

  async listAssignmentsByReviewerId(reviewerId: string): Promise<Assignment[]> {
    const ids = await this.redis.zrevrange(REVIEWER_ASSIGNMENTS_ZSET + reviewerId, 0, -1);
    if (ids.length === 0) {
      if (this.fallback) return this.fallback.listAssignmentsByQuery({ reviewerId });
      return [];
    }
    return this.batchGetAssignments(ids);
  }

  async getBatch(id: string): Promise<Batch | undefined> {
    return RedisStorageAdapter.withFallback<Batch>(
      async () => {
        const raw = await this.redis.hget(BATCH_HASH_PREFIX + id, 'data');
        return RedisStorageAdapter.dec<Batch>(raw);
      },
      this.fallback ? () => this.fallback!.getBatch(id) : undefined,
      async (b) => this.saveBatch(b)
    );
  }

  async saveBatch(batch: Batch): Promise<void> {
    const key = BATCH_HASH_PREFIX + batch.id;
    const pipe = this.redis.pipeline();
    pipe.hset(key, 'data', RedisStorageAdapter.enc(batch));
    pipe.expire(key, this.ttlSeconds);
    pipe.sadd(BATCH_IDS_SET, batch.id);
    await pipe.exec();
    if (this.fallback) await this.fallback.saveBatch(batch);
  }

  async listBatches(): Promise<Batch[]> {
    const ids = await this.redis.smembers(BATCH_IDS_SET);
    if (ids.length === 0) return this.fallback ? this.fallback.listBatches() : [];
    const pipe = this.redis.pipeline();
    for (const id of ids) pipe.hget(BATCH_HASH_PREFIX + id, 'data');
    const raws = (await pipe.exec()) as (string | null)[];
    const result: Batch[] = [];
    const missing: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      const p = RedisStorageAdapter.dec<Batch>(raws[i]);
      if (p) result.push(p);
      else missing.push(ids[i]);
    }
    if (missing.length > 0 && this.fallback) {
      const all = await this.fallback.listBatches();
      for (const b of all) {
        if (missing.includes(b.id)) {
          await this.saveBatch(b);
          result.push(b);
        }
      }
    }
    return result.sort((a, b) => b.createdAt - a.createdAt);
  }

  async getReviewer(id: string): Promise<ReviewerProfile | undefined> {
    return RedisStorageAdapter.withFallback<ReviewerProfile>(
      async () => {
        const raw = await this.redis.hget(REVIEWER_HASH_PREFIX + id, 'data');
        return RedisStorageAdapter.dec<ReviewerProfile>(raw);
      },
      this.fallback ? () => this.fallback!.getReviewer(id) : undefined,
      async (r) => this.saveReviewer(r)
    );
  }

  async saveReviewer(reviewer: ReviewerProfile): Promise<void> {
    const key = REVIEWER_HASH_PREFIX + reviewer.id;
    const pipe = this.redis.pipeline();
    pipe.hset(key, 'data', RedisStorageAdapter.enc(reviewer));
    pipe.expire(key, this.ttlSeconds);
    pipe.sadd(REVIEWER_IDS_SET, reviewer.id);
    for (const cat of reviewer.categories) {
      pipe.sadd(REVIEWER_CATEGORY_SET + cat, reviewer.id);
    }
    await pipe.exec();
    if (this.fallback) await this.fallback.saveReviewer(reviewer);
  }

  async listReviewers(category?: string): Promise<ReviewerProfile[]> {
    let ids: string[];
    if (category) {
      ids = await this.redis.smembers(REVIEWER_CATEGORY_SET + category);
    } else {
      ids = await this.redis.smembers(REVIEWER_IDS_SET);
    }
    if (ids.length === 0) {
      if (this.fallback) return this.fallback.listReviewers(category);
      return [];
    }
    const pipe = this.redis.pipeline();
    for (const id of ids) pipe.hget(REVIEWER_HASH_PREFIX + id, 'data');
    const raws = (await pipe.exec()) as (string | null)[];
    const result: ReviewerProfile[] = [];
    for (const r of raws) {
      const p = RedisStorageAdapter.dec<ReviewerProfile>(r);
      if (p) result.push(p);
    }
    return result;
  }

  async getTemplate(id: string): Promise<CommentTemplate | undefined> {
    return RedisStorageAdapter.withFallback<CommentTemplate>(
      async () => {
        const raw = await this.redis.hget(TEMPLATE_HASH_PREFIX + id, 'data');
        return RedisStorageAdapter.dec<CommentTemplate>(raw);
      },
      this.fallback ? () => this.fallback!.getTemplate(id) : undefined,
      async (t) => this.saveTemplate(t)
    );
  }

  async saveTemplate(template: CommentTemplate): Promise<void> {
    const key = TEMPLATE_HASH_PREFIX + template.id;
    const pipe = this.redis.pipeline();
    pipe.hset(key, 'data', RedisStorageAdapter.enc(template));
    pipe.expire(key, this.ttlSeconds);
    pipe.sadd(TEMPLATE_IDS_SET, template.id);
    if (template.category) pipe.sadd(TEMPLATE_CATEGORY_SET + template.category, template.id);
    await pipe.exec();
    if (this.fallback) await this.fallback.saveTemplate(template);
  }

  async listTemplates(category?: string): Promise<CommentTemplate[]> {
    let ids: string[];
    if (category) {
      ids = await this.redis.smembers(TEMPLATE_CATEGORY_SET + category);
    } else {
      ids = await this.redis.smembers(TEMPLATE_IDS_SET);
    }
    if (ids.length === 0) {
      if (this.fallback) return this.fallback.listTemplates(category);
      return [];
    }
    const pipe = this.redis.pipeline();
    for (const id of ids) pipe.hget(TEMPLATE_HASH_PREFIX + id, 'data');
    const raws = (await pipe.exec()) as (string | null)[];
    const result: CommentTemplate[] = [];
    for (const r of raws) {
      const p = RedisStorageAdapter.dec<CommentTemplate>(r);
      if (p) result.push(p);
    }
    return result.sort((a, b) => b.createdAt - a.createdAt);
  }

  async registerWebhook(config: Omit<WebhookConfig, 'id' | 'createdAt'>): Promise<WebhookConfig> {
    const full: WebhookConfig = { ...config, id: generateId('wh'), createdAt: now() };
    const key = WEBHOOK_HASH_PREFIX + full.id;
    const pipe = this.redis.pipeline();
    pipe.hset(key, 'data', RedisStorageAdapter.enc(full));
    pipe.expire(key, INDEX_TTL_SECONDS);
    pipe.sadd(WEBHOOK_IDS_SET, full.id);
    await pipe.exec();
    if (this.fallback) await this.fallback.registerWebhook(config);
    return full;
  }

  async getWebhook(id: string): Promise<WebhookConfig | undefined> {
    const raw = await this.redis.hget(WEBHOOK_HASH_PREFIX + id, 'data');
    return RedisStorageAdapter.dec<WebhookConfig>(raw);
  }

  async listWebhooks(): Promise<WebhookConfig[]> {
    const ids = await this.redis.smembers(WEBHOOK_IDS_SET);
    if (ids.length === 0) {
      if (this.fallback) return this.fallback.listWebhooks();
      return [];
    }
    const pipe = this.redis.pipeline();
    for (const id of ids) pipe.hget(WEBHOOK_HASH_PREFIX + id, 'data');
    const raws = (await pipe.exec()) as (string | null)[];
    const result: WebhookConfig[] = [];
    for (const r of raws) {
      const p = RedisStorageAdapter.dec<WebhookConfig>(r);
      if (p) result.push(p);
    }
    return result;
  }

  async updateWebhook(id: string, patch: Partial<WebhookConfig>): Promise<WebhookConfig | undefined> {
    const current = await this.getWebhook(id);
    if (!current) {
      if (this.fallback) return this.fallback.updateWebhook(id, patch);
      return undefined;
    }
    const updated: WebhookConfig = { ...current, ...patch };
    const key = WEBHOOK_HASH_PREFIX + id;
    await this.redis.hset(key, 'data', RedisStorageAdapter.enc(updated));
    if (this.fallback) await this.fallback.updateWebhook(id, patch);
    return updated;
  }

  async deleteWebhook(id: string): Promise<boolean> {
    const pipe = this.redis.pipeline();
    pipe.del(WEBHOOK_HASH_PREFIX + id);
    pipe.srem(WEBHOOK_IDS_SET, id);
    await pipe.exec();
    if (this.fallback) return this.fallback.deleteWebhook(id);
    return true;
  }

  async saveDeliveryRecord(record: WebhookDeliveryRecord): Promise<void> {
    const key = DELIVERY_HASH_PREFIX + record.id;
    const pipe = this.redis.pipeline();
    pipe.hset(key, 'data', RedisStorageAdapter.enc(record));
    pipe.expire(key, INDEX_TTL_SECONDS);
    pipe.sadd(DELIVERY_IDS_SET, record.id);
    await pipe.exec();
    if (this.fallback) await this.fallback.saveDeliveryRecord(record);
  }

  async getDeliveryRecord(id: string): Promise<WebhookDeliveryRecord | undefined> {
    return RedisStorageAdapter.withFallback<WebhookDeliveryRecord>(
      async () => {
        const raw = await this.redis.hget(DELIVERY_HASH_PREFIX + id, 'data');
        return RedisStorageAdapter.dec<WebhookDeliveryRecord>(raw);
      },
      this.fallback ? () => this.fallback!.getDeliveryRecord(id) : undefined,
      async (r) => this.saveDeliveryRecord(r)
    );
  }

  async listDeliveryRecords(filters?: {
    webhookId?: string;
    eventType?: CallbackEventType;
    status?: WebhookDeliveryStatus;
    assignmentId?: string;
    limit?: number;
  }): Promise<WebhookDeliveryRecord[]> {
    const ids = await this.redis.smembers(DELIVERY_IDS_SET);
    if (ids.length === 0) {
      if (this.fallback) return this.fallback.listDeliveryRecords(filters);
      return [];
    }
    const pipe = this.redis.pipeline();
    for (const id of ids) pipe.hget(DELIVERY_HASH_PREFIX + id, 'data');
    const raws = (await pipe.exec()) as (string | null)[];
    let result: WebhookDeliveryRecord[] = [];
    for (const r of raws) {
      const p = RedisStorageAdapter.dec<WebhookDeliveryRecord>(r);
      if (p) result.push(p);
    }
    if (filters?.webhookId) result = result.filter((r) => r.webhookId === filters.webhookId);
    if (filters?.eventType) result = result.filter((r) => r.eventType === filters.eventType);
    if (filters?.status) result = result.filter((r) => r.status === filters.status);
    if (filters?.assignmentId) result = result.filter((r) => r.assignmentId === filters.assignmentId);
    result.sort((a, b) => b.createdAt - a.createdAt);
    if (filters?.limit !== undefined) result = result.slice(0, filters.limit);
    return result;
  }
}
