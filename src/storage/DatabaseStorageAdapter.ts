import type {
  Assignment,
  AssignmentHistoryRecord,
  AssignmentListQuery,
  AssignmentPageQuery,
  AssignmentStatus,
  AssignmentException,
  Batch,
  CallbackEventType,
  CommentTemplate,
  IStorage,
  ListPage,
  ReviewerProfile,
  WebhookConfig,
  WebhookDeliveryRecord,
  WebhookDeliveryStatus,
} from '../types';
import { generateId, now } from '../utils/id';

/**
 * 数据库风格存储适配器示例（MySQL/PostgreSQL 参考实现）
 *
 * 真实项目中请将此处的 Map 替换为真正的数据库操作：
 *  - assignments 表（按 id、batchId、studentId、reviewerId 建索引）
 *  - batches / reviewers / templates 表
 *  - webhook_configs / webhook_deliveries 表
 *
 * 核心思路：
 *  - 批量查询：batchGetAssignments → WHERE id IN (...)
 *  - 分页：listAssignmentsPaginated → LIMIT/OFFSET + ORDER BY
 *  - 条件筛选：listAssignmentsByQuery → 动态拼接 WHERE 条件
 *  - 历史记录：内嵌 JSON 字段或独立 assignment_history 表
 */
export class DatabaseStorageAdapter implements IStorage {
  constructor(
    private readonly dbPool: {
      query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
      execute: (sql: string, params?: unknown[]) => Promise<void>;
    },
    private readonly options: {
      assignmentsTable?: string;
      historyTable?: string;
    } = {}
  ) {}

  async getAssignment(id: string): Promise<Assignment | undefined> {
    const res = await this.dbPool.query(
      `SELECT * FROM ${this.assignmentsTable} WHERE id = ? LIMIT 1`,
      [id]
    );
    return this.parseAssignment(res.rows[0] as Record<string, unknown> | undefined);
  }

  async batchGetAssignments(ids: string[]): Promise<Assignment[]> {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const res = await this.dbPool.query(
      `SELECT * FROM ${this.assignmentsTable} WHERE id IN (${placeholders})`,
      ids
    );
    return (res.rows as Record<string, unknown>[])
      .map(this.parseAssignment)
      .filter(Boolean) as Assignment[];
  }

  async saveAssignment(assignment: Assignment): Promise<void> {
    await this.dbPool.execute(
      `INSERT INTO ${this.assignmentsTable} (
        id, batch_id, student_id, title, content, attachments, status, exception,
        reviewer_id, reviewer_assigned_at, reviewer_timeout_at, deadline,
        resubmit_count, max_resubmits, scoring_config, scores, total_score,
        overall_comment, read_at, created_at, submitted_at, reviewed_at, updated_at, history
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        title = VALUES(title), content = VALUES(content), attachments = VALUES(attachments),
        status = VALUES(status), exception = VALUES(exception),
        reviewer_id = VALUES(reviewer_id), reviewer_assigned_at = VALUES(reviewer_assigned_at),
        reviewer_timeout_at = VALUES(reviewer_timeout_at), deadline = VALUES(deadline),
        resubmit_count = VALUES(resubmit_count), scoring_config = VALUES(scoring_config),
        scores = VALUES(scores), total_score = VALUES(total_score),
        overall_comment = VALUES(overall_comment), read_at = VALUES(read_at),
        submitted_at = VALUES(submitted_at), reviewed_at = VALUES(reviewed_at),
        updated_at = VALUES(updated_at), history = VALUES(history)`,
      [
        assignment.id,
        assignment.batchId,
        assignment.studentId,
        assignment.title,
        assignment.content,
        JSON.stringify(assignment.attachments),
        assignment.status,
        assignment.exception,
        assignment.reviewerId ?? null,
        assignment.reviewerAssignedAt ?? null,
        assignment.reviewerTimeoutAt ?? null,
        assignment.deadline,
        assignment.resubmitCount,
        assignment.maxResubmits,
        JSON.stringify(assignment.scoringConfig),
        assignment.scores ? JSON.stringify(assignment.scores) : null,
        assignment.totalScore ?? null,
        assignment.overallComment ?? null,
        assignment.readAt ?? null,
        assignment.createdAt,
        assignment.submittedAt ?? null,
        assignment.reviewedAt ?? null,
        assignment.updatedAt,
        JSON.stringify(assignment.history),
      ]
    );
  }

  async batchSaveAssignments(assignments: Assignment[]): Promise<void> {
    for (const a of assignments) await this.saveAssignment(a);
  }

  async listAssignments(filters?: Partial<Assignment>): Promise<Assignment[]> {
    return this.listAssignmentsByQuery(filters as AssignmentListQuery);
  }

  async listAssignmentsByQuery(query: AssignmentListQuery): Promise<Assignment[]> {
    const { sql, params } = this.buildQuery(query);
    const res = await this.dbPool.query(sql, params);
    return (res.rows as Record<string, unknown>[])
      .map(this.parseAssignment)
      .filter(Boolean) as Assignment[];
  }

  async listAssignmentsPaginated(query: AssignmentPageQuery): Promise<ListPage<Assignment>> {
    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.max(1, Math.min(500, query.pageSize ?? 20));
    const orderBy = query.orderBy
      ? this.snakeCase(query.orderBy)
      : 'created_at';
    const orderDirection = query.orderDirection === 'asc' ? 'ASC' : 'DESC';

    const count = await this.countAssignments(query);
    const { sql, params } = this.buildQuery(query);
    const paginatedSql = `${sql} ORDER BY ${orderBy} ${orderDirection} LIMIT ? OFFSET ?`;
    const res = await this.dbPool.query(paginatedSql, [
      ...params,
      pageSize,
      (page - 1) * pageSize,
    ]);
    const items = (res.rows as Record<string, unknown>[])
      .map(this.parseAssignment)
      .filter(Boolean) as Assignment[];

    return {
      items,
      total: count,
      page,
      pageSize,
      hasMore: (page - 1) * pageSize + items.length < count,
    };
  }

  async countAssignments(query: AssignmentListQuery): Promise<number> {
    const { sql, params } = this.buildQuery(query, true);
    const res = await this.dbPool.query(sql, params);
    return Number((res.rows[0] as Record<string, number>)['c'] ?? 0);
  }

  async updateAssignmentException(
    id: string,
    exception: AssignmentException,
    historyRecord?: AssignmentHistoryRecord
  ): Promise<void> {
    if (historyRecord) {
      await this.dbPool.execute(
        `UPDATE ${this.assignmentsTable} SET exception = ?, updated_at = ?, history = JSON_ARRAY_APPEND(history, '$', ?) WHERE id = ?`,
        [exception, now(), JSON.stringify(historyRecord), id]
      );
    } else {
      await this.dbPool.execute(
        `UPDATE ${this.assignmentsTable} SET exception = ?, updated_at = ? WHERE id = ?`,
        [exception, now(), id]
      );
    }
  }

  private parseBatch(row: Record<string, unknown> | undefined): Batch | undefined {
    if (!row) return undefined;
    return {
      id: String(row.id),
      name: String(row.name),
      description: row.description ? String(row.description) : undefined,
      liveSessionId: row.live_session_id ? String(row.live_session_id) : undefined,
      createdBy: String(row.created_by),
      defaultScoringConfig: JSON.parse(String(row.default_scoring_config ?? '[]')),
      defaultDeadlineOffset: Number(row.default_deadline_offset ?? 0),
      defaultMaxResubmits: Number(row.default_max_resubmits ?? 0),
      assignments: JSON.parse(String(row.assignments ?? '[]')),
      createdAt: Number(row.created_at),
    };
  }

  async getBatch(id: string): Promise<Batch | undefined> {
    const res = await this.dbPool.query('SELECT * FROM batches WHERE id = ? LIMIT 1', [id]);
    return this.parseBatch(res.rows[0] as Record<string, unknown> | undefined);
  }

  async saveBatch(batch: Batch): Promise<void> {
    await this.dbPool.execute(
      `INSERT INTO batches (id, name, description, live_session_id, created_by, default_scoring_config, default_deadline_offset, default_max_resubmits, assignments, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE name = VALUES(name), description = VALUES(description), assignments = VALUES(assignments)`,
      [
        batch.id,
        batch.name,
        batch.description ?? null,
        batch.liveSessionId ?? null,
        batch.createdBy,
        JSON.stringify(batch.defaultScoringConfig),
        batch.defaultDeadlineOffset,
        batch.defaultMaxResubmits,
        JSON.stringify(batch.assignments),
        batch.createdAt,
      ]
    );
  }

  async listBatches(): Promise<Batch[]> {
    const res = await this.dbPool.query('SELECT * FROM batches ORDER BY created_at DESC');
    const rows = res.rows as Array<Record<string, unknown>>;
    return rows.map(this.parseBatch.bind(this)).filter(Boolean) as Batch[];
  }

  async getReviewer(id: string): Promise<ReviewerProfile | undefined> {
    const res = await this.dbPool.query('SELECT * FROM reviewers WHERE id = ? LIMIT 1', [id]);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      name: String(row.name),
      capacity: Number(row.capacity),
      currentLoad: Number(row.current_load),
      categories: JSON.parse(String(row.categories ?? '[]')),
      enabled: Boolean(row.enabled),
      timeoutCount: Number(row.timeout_count ?? 0),
      completedReviewCount: Number(row.completed_review_count ?? 0),
      avgReviewSeconds: row.avg_review_seconds ? Number(row.avg_review_seconds) : undefined,
    };
  }

  async saveReviewer(reviewer: ReviewerProfile): Promise<void> {
    await this.dbPool.execute(
      `INSERT INTO reviewers (id, name, capacity, current_load, categories, enabled, timeout_count, completed_review_count, avg_review_seconds)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE name = VALUES(name), capacity = VALUES(capacity), current_load = VALUES(current_load),
         categories = VALUES(categories), enabled = VALUES(enabled), timeout_count = VALUES(timeout_count),
         completed_review_count = VALUES(completed_review_count), avg_review_seconds = VALUES(avg_review_seconds)`,
      [
        reviewer.id,
        reviewer.name,
        reviewer.capacity,
        reviewer.currentLoad,
        JSON.stringify(reviewer.categories),
        reviewer.enabled ? 1 : 0,
        reviewer.timeoutCount ?? 0,
        reviewer.completedReviewCount ?? 0,
        reviewer.avgReviewSeconds ?? null,
      ]
    );
  }

  async listReviewers(category?: string): Promise<ReviewerProfile[]> {
    let sql = 'SELECT id FROM reviewers WHERE enabled = 1';
    const params: unknown[] = [];
    if (category) {
      sql += ' AND JSON_CONTAINS(categories, ?)';
      params.push(JSON.stringify(category));
    }
    const res = await this.dbPool.query(sql, params);
    const ids = (res.rows as Array<{ id: string }>).map((r) => r.id);
    const reviewers = await Promise.all(ids.map((id) => this.getReviewer(id)));
    return reviewers.filter(Boolean) as ReviewerProfile[];
  }

  async getTemplate(id: string): Promise<CommentTemplate | undefined> {
    const res = await this.dbPool.query('SELECT * FROM comment_templates WHERE id = ? LIMIT 1', [id]);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      name: String(row.name),
      content: String(row.content),
      category: row.category ? String(row.category) : undefined,
      createdBy: String(row.created_by),
      createdAt: Number(row.created_at),
    };
  }

  async saveTemplate(template: CommentTemplate): Promise<void> {
    await this.dbPool.execute(
      `INSERT INTO comment_templates (id, name, content, category, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE name = VALUES(name), content = VALUES(content), category = VALUES(category)`,
      [
        template.id,
        template.name,
        template.content,
        template.category ?? null,
        template.createdBy,
        template.createdAt,
      ]
    );
  }

  async listTemplates(category?: string): Promise<CommentTemplate[]> {
    let sql = 'SELECT id FROM comment_templates';
    const params: unknown[] = [];
    if (category) {
      sql += ' WHERE category = ?';
      params.push(category);
    }
    const res = await this.dbPool.query(sql, params);
    const ids = (res.rows as Array<{ id: string }>).map((r) => r.id);
    const tpls = await Promise.all(ids.map((id) => this.getTemplate(id)));
    return tpls.filter(Boolean) as CommentTemplate[];
  }

  async registerWebhook(config: Omit<WebhookConfig, 'id' | 'createdAt'>): Promise<WebhookConfig> {
    const id = generateId('wh');
    const full: WebhookConfig = { ...config, id, createdAt: now() };
    await this.dbPool.execute(
      `INSERT INTO webhook_configs (id, url, name, signing_secret, event_whitelist, enabled, max_retry_attempts, timeout_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        full.url,
        full.name ?? null,
        full.signingSecret,
        JSON.stringify(full.eventWhitelist),
        full.enabled ? 1 : 0,
        full.maxRetryAttempts,
        full.timeoutMs,
        full.createdAt,
      ]
    );
    return full;
  }

  async getWebhook(id: string): Promise<WebhookConfig | undefined> {
    const res = await this.dbPool.query('SELECT * FROM webhook_configs WHERE id = ? LIMIT 1', [id]);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      url: String(row.url),
      name: row.name ? String(row.name) : undefined,
      signingSecret: String(row.signing_secret),
      eventWhitelist: JSON.parse(String(row.event_whitelist ?? '[]')),
      enabled: Boolean(row.enabled),
      maxRetryAttempts: Number(row.max_retry_attempts),
      timeoutMs: Number(row.timeout_ms),
      createdAt: Number(row.created_at),
    };
  }

  async listWebhooks(): Promise<WebhookConfig[]> {
    const res = await this.dbPool.query('SELECT id FROM webhook_configs ORDER BY created_at DESC');
    const ids = (res.rows as Array<{ id: string }>).map((r) => r.id);
    const list = await Promise.all(ids.map((id) => this.getWebhook(id)));
    return list.filter(Boolean) as WebhookConfig[];
  }

  async updateWebhook(id: string, patch: Partial<WebhookConfig>): Promise<WebhookConfig | undefined> {
    const existing = await this.getWebhook(id);
    if (!existing) return undefined;
    const merged = { ...existing, ...patch };
    await this.dbPool.execute(
      `UPDATE webhook_configs SET url = ?, name = ?, signing_secret = ?, event_whitelist = ?, enabled = ?, max_retry_attempts = ?, timeout_ms = ? WHERE id = ?`,
      [
        merged.url,
        merged.name ?? null,
        merged.signingSecret,
        JSON.stringify(merged.eventWhitelist),
        merged.enabled ? 1 : 0,
        merged.maxRetryAttempts,
        merged.timeoutMs,
        id,
      ]
    );
    return merged;
  }

  async deleteWebhook(id: string): Promise<boolean> {
    await this.dbPool.execute('DELETE FROM webhook_configs WHERE id = ?', [id]);
    return true;
  }

  async saveDeliveryRecord(record: WebhookDeliveryRecord): Promise<void> {
    await this.dbPool.execute(
      `INSERT INTO webhook_deliveries (
        id, webhook_id, event_type, assignment_id, batch_id, url, status, status_code,
        attempt, max_attempts, request_body, request_headers, response_body, error_message,
        sent_at, next_retry_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        status = VALUES(status), status_code = VALUES(status_code), attempt = VALUES(attempt),
        response_body = VALUES(response_body), error_message = VALUES(error_message),
        sent_at = VALUES(sent_at), next_retry_at = VALUES(next_retry_at), updated_at = VALUES(updated_at)`,
      [
        record.id,
        record.webhookId,
        record.eventType,
        record.assignmentId ?? null,
        record.batchId ?? null,
        record.url,
        record.status,
        record.statusCode ?? null,
        record.attempt,
        record.maxAttempts,
        record.requestBody,
        JSON.stringify(record.requestHeaders),
        record.responseBody ?? null,
        record.errorMessage ?? null,
        record.sentAt ?? null,
        record.nextRetryAt ?? null,
        record.createdAt,
        record.updatedAt,
      ]
    );
  }

  async getDeliveryRecord(id: string): Promise<WebhookDeliveryRecord | undefined> {
    const res = await this.dbPool.query('SELECT * FROM webhook_deliveries WHERE id = ? LIMIT 1', [id]);
    return this.parseDelivery(res.rows[0] as Record<string, unknown> | undefined);
  }

  async listDeliveryRecords(filters?: {
    webhookId?: string;
    eventType?: CallbackEventType;
    status?: WebhookDeliveryStatus;
    assignmentId?: string;
    limit?: number;
  }): Promise<WebhookDeliveryRecord[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filters?.webhookId) {
      conditions.push('webhook_id = ?');
      params.push(filters.webhookId);
    }
    if (filters?.eventType) {
      conditions.push('event_type = ?');
      params.push(filters.eventType);
    }
    if (filters?.status) {
      conditions.push('status = ?');
      params.push(filters.status);
    }
    if (filters?.assignmentId) {
      conditions.push('assignment_id = ?');
      params.push(filters.assignmentId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = filters?.limit ? `LIMIT ${Number(filters.limit)}` : '';
    const res = await this.dbPool.query(
      `SELECT * FROM webhook_deliveries ${where} ORDER BY created_at DESC ${limit}`,
      params
    );
    return (res.rows as Record<string, unknown>[])
      .map(this.parseDelivery)
      .filter(Boolean) as WebhookDeliveryRecord[];
  }

  private get assignmentsTable(): string {
    return this.options.assignmentsTable ?? 'assignments';
  }

  private buildQuery(query: AssignmentListQuery, countOnly = false): { sql: string; params: unknown[] } {
    const select = countOnly ? 'SELECT COUNT(*) AS c' : 'SELECT *';
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.batchId) {
      conditions.push('batch_id = ?');
      params.push(query.batchId);
    }
    if (query.studentId) {
      conditions.push('student_id = ?');
      params.push(query.studentId);
    }
    if (query.reviewerId) {
      conditions.push('reviewer_id = ?');
      params.push(query.reviewerId);
    }
    if (query.statuses && query.statuses.length > 0) {
      conditions.push(`status IN (${query.statuses.map(() => '?').join(',')})`);
      params.push(...query.statuses);
    }
    if (query.exceptions && query.exceptions.length > 0) {
      conditions.push(`exception IN (${query.exceptions.map(() => '?').join(',')})`);
      params.push(...query.exceptions);
    }
    if (query.includeExpired === false) {
      conditions.push(`status != ?`);
      params.push('expired' as AssignmentStatus);
    }
    if (query.onlyTimeout) {
      conditions.push('exception = ?');
      params.push('reviewer_timeout' as AssignmentException);
    }
    if (query.submittedAfter !== undefined) {
      conditions.push('submitted_at >= ?');
      params.push(query.submittedAfter);
    }
    if (query.submittedBefore !== undefined) {
      conditions.push('submitted_at <= ?');
      params.push(query.submittedBefore);
    }
    if (query.keyword) {
      conditions.push('(title LIKE ? OR content LIKE ?)');
      params.push(`%${query.keyword}%`, `%${query.keyword}%`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return { sql: `${select} FROM ${this.assignmentsTable} ${where}`, params };
  }

  private parseAssignment(row: Record<string, unknown> | undefined): Assignment | undefined {
    if (!row) return undefined;
    return {
      id: String(row.id),
      batchId: String(row.batch_id),
      studentId: String(row.student_id),
      title: String(row.title),
      content: String(row.content),
      attachments: JSON.parse(String(row.attachments ?? '[]')),
      status: row.status as AssignmentStatus,
      exception: row.exception as AssignmentException,
      reviewerId: row.reviewer_id ? String(row.reviewer_id) : undefined,
      reviewerAssignedAt: row.reviewer_assigned_at ? Number(row.reviewer_assigned_at) : undefined,
      reviewerTimeoutAt: row.reviewer_timeout_at ? Number(row.reviewer_timeout_at) : undefined,
      deadline: Number(row.deadline),
      resubmitCount: Number(row.resubmit_count),
      maxResubmits: Number(row.max_resubmits),
      scoringConfig: JSON.parse(String(row.scoring_config ?? '[]')),
      scores: row.scores ? JSON.parse(String(row.scores)) : undefined,
      totalScore: row.total_score ? Number(row.total_score) : undefined,
      overallComment: row.overall_comment ? String(row.overall_comment) : undefined,
      readAt: row.read_at ? Number(row.read_at) : undefined,
      createdAt: Number(row.created_at),
      submittedAt: row.submitted_at ? Number(row.submitted_at) : undefined,
      reviewedAt: row.reviewed_at ? Number(row.reviewed_at) : undefined,
      updatedAt: Number(row.updated_at),
      history: JSON.parse(String(row.history ?? '[]')),
    };
  }

  private parseDelivery(row: Record<string, unknown> | undefined): WebhookDeliveryRecord | undefined {
    if (!row) return undefined;
    return {
      id: String(row.id),
      webhookId: String(row.webhook_id),
      eventType: row.event_type as CallbackEventType,
      assignmentId: row.assignment_id ? String(row.assignment_id) : undefined,
      batchId: row.batch_id ? String(row.batch_id) : undefined,
      url: String(row.url),
      status: row.status as WebhookDeliveryStatus,
      statusCode: row.status_code ? Number(row.status_code) : undefined,
      attempt: Number(row.attempt),
      maxAttempts: Number(row.max_attempts),
      requestBody: String(row.request_body),
      requestHeaders: JSON.parse(String(row.request_headers ?? '{}')),
      responseBody: row.response_body ? String(row.response_body) : undefined,
      errorMessage: row.error_message ? String(row.error_message) : undefined,
      sentAt: row.sent_at ? Number(row.sent_at) : undefined,
      nextRetryAt: row.next_retry_at ? Number(row.next_retry_at) : undefined,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private snakeCase(s: string): string {
    return s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  }
}
