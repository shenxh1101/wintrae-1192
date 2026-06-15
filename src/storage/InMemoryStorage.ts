import {
  AssignmentStatus,
  AssignmentException,
  CallbackEventType,
  WebhookDeliveryStatus,
} from '../types';
import type {
  Assignment,
  AssignmentListQuery,
  AssignmentPageQuery,
  Batch,
  CommentTemplate,
  IStorage,
  ListPage,
  ReviewerProfile,
  WebhookConfig,
  WebhookDeliveryRecord,
  AssignmentHistoryRecord,
} from '../types';
import { generateId, now } from '../utils/id';

export class InMemoryStorage implements IStorage {
  private assignments: Map<string, Assignment> = new Map();
  private batches: Map<string, Batch> = new Map();
  private reviewers: Map<string, ReviewerProfile> = new Map();
  private templates: Map<string, CommentTemplate> = new Map();
  private webhooks: Map<string, WebhookConfig> = new Map();
  private deliveries: Map<string, WebhookDeliveryRecord> = new Map();

  async getAssignment(id: string): Promise<Assignment | undefined> {
    return this.clone(this.assignments.get(id));
  }

  async batchGetAssignments(ids: string[]): Promise<Assignment[]> {
    const result: Assignment[] = [];
    for (const id of ids) {
      const v = this.assignments.get(id);
      if (v) result.push(this.clone(v)!);
    }
    return result;
  }

  async saveAssignment(assignment: Assignment): Promise<void> {
    this.assignments.set(assignment.id, this.deepClone(assignment));
  }

  async batchSaveAssignments(assignments: Assignment[]): Promise<void> {
    for (const a of assignments) {
      this.assignments.set(a.id, this.deepClone(a));
    }
  }

  async listAssignments(filters?: Partial<Assignment>): Promise<Assignment[]> {
    let all = Array.from(this.assignments.values()).map(this.clone).filter(Boolean) as Assignment[];
    if (!filters) return all;
    return all.filter((a) => {
      for (const [key, value] of Object.entries(filters)) {
        if (value !== undefined && (a as unknown as Record<string, unknown>)[key] !== value) {
          return false;
        }
      }
      return true;
    });
  }

  async listAssignmentsByQuery(query: AssignmentListQuery): Promise<Assignment[]> {
    let all = Array.from(this.assignments.values()).map(this.clone).filter(Boolean) as Assignment[];

    if (query.batchId) all = all.filter((a) => a.batchId === query.batchId);
    if (query.studentId) all = all.filter((a) => a.studentId === query.studentId);
    if (query.reviewerId) all = all.filter((a) => a.reviewerId === query.reviewerId);
    if (query.statuses && query.statuses.length > 0) {
      all = all.filter((a) => query.statuses!.includes(a.status));
    }
    if (query.exceptions && query.exceptions.length > 0) {
      all = all.filter((a) => query.exceptions!.includes(a.exception));
    }
    if (query.includeExpired === false) {
      all = all.filter((a) => a.status !== AssignmentStatus.EXPIRED);
    }
    if (query.onlyTimeout) {
      all = all.filter((a) => a.exception === AssignmentException.REVIEWER_TIMEOUT);
    }
    if (query.submittedAfter !== undefined) {
      all = all.filter((a) => (a.submittedAt ?? 0) >= query.submittedAfter!);
    }
    if (query.submittedBefore !== undefined) {
      all = all.filter((a) => (a.submittedAt ?? 0) <= query.submittedBefore!);
    }
    if (query.keyword) {
      const kw = query.keyword.toLowerCase();
      all = all.filter(
        (a) =>
          a.title.toLowerCase().includes(kw) ||
          a.content.toLowerCase().includes(kw)
      );
    }
    return all;
  }

  async listAssignmentsPaginated(query: AssignmentPageQuery): Promise<ListPage<Assignment>> {
    const items = await this.listAssignmentsByQuery(query);
    const orderBy = query.orderBy ?? 'createdAt';
    const direction = query.orderDirection === 'asc' ? 1 : -1;
    items.sort((a, b) => {
      const av = (a as unknown as Record<string, number>)[orderBy] ?? 0;
      const bv = (b as unknown as Record<string, number>)[orderBy] ?? 0;
      return (av - bv) * direction;
    });

    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.max(1, Math.min(500, query.pageSize ?? 20));
    const total = items.length;
    const start = (page - 1) * pageSize;
    const paged = items.slice(start, start + pageSize);

    return {
      items: paged,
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
    const a = this.assignments.get(id);
    if (!a) return;
    a.exception = exception;
    a.updatedAt = now();
    if (historyRecord) {
      a.history.push({ ...historyRecord });
    }
  }

  async getBatch(id: string): Promise<Batch | undefined> {
    return this.clone(this.batches.get(id));
  }

  async saveBatch(batch: Batch): Promise<void> {
    this.batches.set(batch.id, { ...batch });
  }

  async listBatches(): Promise<Batch[]> {
    return Array.from(this.batches.values()).map((b) => ({ ...b }));
  }

  async getReviewer(id: string): Promise<ReviewerProfile | undefined> {
    return this.clone(this.reviewers.get(id));
  }

  async saveReviewer(reviewer: ReviewerProfile): Promise<void> {
    this.reviewers.set(reviewer.id, { ...reviewer });
  }

  async listReviewers(category?: string): Promise<ReviewerProfile[]> {
    const all = Array.from(this.reviewers.values()).filter((r) => r.enabled);
    if (!category) return all.map((r) => ({ ...r }));
    return all.filter((r) => r.categories.includes(category)).map((r) => ({ ...r }));
  }

  async getTemplate(id: string): Promise<CommentTemplate | undefined> {
    return this.clone(this.templates.get(id));
  }

  async saveTemplate(template: CommentTemplate): Promise<void> {
    this.templates.set(template.id, { ...template });
  }

  async listTemplates(category?: string): Promise<CommentTemplate[]> {
    const all = Array.from(this.templates.values());
    if (!category) return all.map((t) => ({ ...t }));
    return all.filter((t) => t.category === category).map((t) => ({ ...t }));
  }

  async registerWebhook(config: Omit<WebhookConfig, 'id' | 'createdAt'>): Promise<WebhookConfig> {
    const full: WebhookConfig = {
      ...config,
      id: generateId('wh'),
      createdAt: now(),
    };
    this.webhooks.set(full.id, { ...full });
    return full;
  }

  async getWebhook(id: string): Promise<WebhookConfig | undefined> {
    return this.clone(this.webhooks.get(id));
  }

  async listWebhooks(): Promise<WebhookConfig[]> {
    return Array.from(this.webhooks.values()).map((w) => ({ ...w }));
  }

  async updateWebhook(id: string, patch: Partial<WebhookConfig>): Promise<WebhookConfig | undefined> {
    const existing = this.webhooks.get(id);
    if (!existing) return undefined;
    const merged: WebhookConfig = { ...existing, ...patch };
    this.webhooks.set(id, merged);
    return { ...merged };
  }

  async deleteWebhook(id: string): Promise<boolean> {
    return this.webhooks.delete(id);
  }

  async saveDeliveryRecord(record: WebhookDeliveryRecord): Promise<void> {
    this.deliveries.set(record.id, this.deepClone(record));
  }

  async getDeliveryRecord(id: string): Promise<WebhookDeliveryRecord | undefined> {
    return this.clone(this.deliveries.get(id));
  }

  async listDeliveryRecords(filters?: {
    webhookId?: string;
    eventType?: CallbackEventType;
    status?: WebhookDeliveryStatus;
    assignmentId?: string;
    limit?: number;
  }): Promise<WebhookDeliveryRecord[]> {
    let all = Array.from(this.deliveries.values())
      .map(this.clone)
      .filter(Boolean) as WebhookDeliveryRecord[];
    if (filters) {
      if (filters.webhookId) all = all.filter((r) => r.webhookId === filters.webhookId);
      if (filters.eventType) all = all.filter((r) => r.eventType === filters.eventType);
      if (filters.status) all = all.filter((r) => r.status === filters.status);
      if (filters.assignmentId) all = all.filter((r) => r.assignmentId === filters.assignmentId);
    }
    all.sort((a, b) => b.createdAt - a.createdAt);
    if (filters?.limit) return all.slice(0, filters.limit);
    return all;
  }

  private clone<T>(obj: T | undefined): T | undefined {
    if (obj === undefined) return undefined;
    return this.deepClone(obj);
  }

  private deepClone<T>(obj: T): T {
    return JSON.parse(JSON.stringify(obj));
  }
}
