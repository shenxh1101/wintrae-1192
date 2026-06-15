import {
  CallbackEventType,
  ReviewerLoadBalanceStrategy,
} from './types';
import type {
  Assignment,
  AssignmentListQuery,
  AssignmentPageQuery,
  Batch,
  CallbackHandler,
  CommentTemplate,
  CreateBatchParams,
  IStorage,
  ListPage,
  ProgressSummary,
  RegisterWebhookParams,
  ReassignReviewerParams,
  ReminderFilter,
  ResubmitAssignmentParams,
  ReturnAssignmentParams,
  ReviewAssignmentParams,
  ReviewerProfile,
  ReviewerTimeoutSummary,
  SDKConfig,
  SDKContext,
  SDKResult,
  ScoringItemConfig,
  SubmitAssignmentParams,
  AssignReviewerParams,
  Attachment,
  AssignmentException,
  WebhookConfig,
  WebhookDeliveryRecord,
  WebhookDeliveryStatus,
} from './types';

import { InMemoryStorage } from './storage/InMemoryStorage';
import { EventBus } from './core/EventBus';
import { BatchService } from './services/BatchService';
import { AssignmentService } from './services/AssignmentService';
import { ReviewerService } from './services/ReviewerService';
import { TemplateService } from './services/TemplateService';
import { ReviewService } from './services/ReviewService';
import { QueryService } from './services/QueryService';
import { ok, fail, wrapException, ErrorCode } from './utils/result';
import { now } from './utils/id';

const DEFAULT_REVIEWER_TIMEOUT_MS = 48 * 60 * 60 * 1000;
const FE = ErrorCode.INTERNAL_ERROR;

const DEFAULT_CONFIG: Required<Omit<SDKConfig, 'storage' | 'webhookDefaults'>> & {
  storage: IStorage;
  webhookDefaults: NonNullable<SDKConfig['webhookDefaults']>;
} = {
  storage: new InMemoryStorage(),
  maxAttachmentSize: 50 * 1024 * 1024,
  defaultDeadlineOffset: 3 * 24 * 60 * 60 * 1000,
  defaultMaxResubmits: 2,
  reviewerStrategy: ReviewerLoadBalanceStrategy.LEAST_LOADED,
  callbackTimeoutMs: 5000,
  reviewerTimeoutThresholdMs: DEFAULT_REVIEWER_TIMEOUT_MS,
  webhookDefaults: {
    maxRetryAttempts: 5,
    timeoutMs: 10000,
    baseBackoffMs: 1000,
  },
};

export class HomeworkReviewSDK {
  private readonly storage: IStorage;
  private readonly eventBus: EventBus;
  private readonly batchService: BatchService;
  private readonly assignmentService: AssignmentService;
  private readonly reviewerService: ReviewerService;
  private readonly templateService: TemplateService;
  private readonly reviewService: ReviewService;
  private readonly queryService: QueryService;
  private readonly config: SDKConfig;

  constructor(config: SDKConfig = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.storage = this.config.storage ?? DEFAULT_CONFIG.storage;
    this.eventBus = new EventBus(this.storage, this.config);

    this.batchService = new BatchService(
      this.storage,
      this.config.defaultDeadlineOffset ?? DEFAULT_CONFIG.defaultDeadlineOffset,
      this.config.defaultMaxResubmits ?? DEFAULT_CONFIG.defaultMaxResubmits
    );

    this.assignmentService = new AssignmentService(
      this.storage,
      this.batchService,
      this.config.maxAttachmentSize ?? DEFAULT_CONFIG.maxAttachmentSize,
      this.config.defaultDeadlineOffset ?? DEFAULT_CONFIG.defaultDeadlineOffset,
      this.config.defaultMaxResubmits ?? DEFAULT_CONFIG.defaultMaxResubmits
    );

    this.reviewerService = new ReviewerService(
      this.storage,
      this.config.reviewerStrategy ?? DEFAULT_CONFIG.reviewerStrategy
    );

    this.templateService = new TemplateService(this.storage);

    this.reviewService = new ReviewService(
      this.assignmentService,
      this.templateService,
      this.reviewerService
    );

    this.queryService = new QueryService(
      this.storage,
      this.eventBus,
      this.assignmentService,
      this.reviewService,
      this.reviewerService,
      this.config.reviewerTimeoutThresholdMs ?? DEFAULT_CONFIG.reviewerTimeoutThresholdMs
    );
  }

  on(event: CallbackEventType, handler: CallbackHandler): void {
    this.eventBus.on(event, handler);
  }

  onAllEvents(handler: CallbackHandler): void {
    this.eventBus.onAll(handler);
  }

  off(event: CallbackEventType, handler: CallbackHandler): void {
    this.eventBus.off(event, handler);
  }

  offAllEvents(handler: CallbackHandler): void {
    this.eventBus.offAll(handler);
  }

  async createBatch(
    params: CreateBatchParams,
    ctx: SDKContext
  ): Promise<SDKResult<Batch>> {
    return wrapException(async () => {
      const batch = await this.batchService.createBatch(params, ctx);
      await this.eventBus.emit({
        id: this.eventId(),
        type: CallbackEventType.BATCH_CREATED,
        timestamp: now(),
        batchId: batch.id,
        payload: { batch },
      });
      return batch;
    }, FE);
  }

  async getBatch(id: string): Promise<SDKResult<Batch>> {
    return wrapException(() => this.batchService.getBatch(id), FE);
  }

  async listBatches(): Promise<SDKResult<Batch[]>> {
    return wrapException(() => this.batchService.listBatches(), FE);
  }

  async submitAssignment(
    params: SubmitAssignmentParams,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.assignmentService.submitAssignment(params, ctx);
      await this.eventBus.emit({
        id: this.eventId(),
        type: CallbackEventType.ASSIGNMENT_SUBMITTED,
        timestamp: now(),
        assignmentId: assignment.id,
        batchId: assignment.batchId,
        payload: { assignment },
      });
      return assignment;
    }, FE);
  }

  async resubmitAssignment(
    params: ResubmitAssignmentParams,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.assignmentService.resubmitAssignment(params, ctx);
      await this.eventBus.emit({
        id: this.eventId(),
        type: CallbackEventType.ASSIGNMENT_SUBMITTED,
        timestamp: now(),
        assignmentId: assignment.id,
        batchId: assignment.batchId,
        payload: { assignment, resubmitCount: assignment.resubmitCount },
      });
      return assignment;
    }, FE);
  }

  async attachFile(
    assignmentId: string,
    attachment: Omit<Attachment, 'id' | 'uploadedAt'>,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(
      () => this.assignmentService.attachFile(assignmentId, attachment, ctx),
      FE
    );
  }

  async assignReviewer(
    params: AssignReviewerParams,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.assignmentService.getAssignment(params.assignmentId);
      const updated = await this.reviewerService.assignReviewer(assignment, params, ctx);
      await this.assignmentService.saveAssignment(updated);
      await this.eventBus.emit({
        id: this.eventId(),
        type: CallbackEventType.REVIEWER_ASSIGNED,
        timestamp: now(),
        assignmentId: updated.id,
        batchId: updated.batchId,
        payload: { reviewerId: updated.reviewerId },
      });
      return updated;
    }, FE);
  }

  async reassignReviewer(
    params: ReassignReviewerParams,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.assignmentService.getAssignment(params.assignmentId);
      const updated = await this.reviewerService.reassignReviewer(assignment, params, ctx);
      await this.assignmentService.saveAssignment(updated);
      await this.eventBus.emit({
        id: this.eventId(),
        type: CallbackEventType.ASSIGNMENT_REASSIGNED,
        timestamp: now(),
        assignmentId: updated.id,
        batchId: updated.batchId,
        payload: {
          oldReviewerId: assignment.reviewerId,
          newReviewerId: updated.reviewerId,
          reason: params.reason,
        },
      });
      return updated;
    }, FE);
  }

  async reviewAssignment(
    params: ReviewAssignmentParams,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.reviewService.reviewAssignment(params, ctx);
      await this.eventBus.emit({
        id: this.eventId(),
        type: CallbackEventType.ASSIGNMENT_REVIEWED,
        timestamp: now(),
        assignmentId: assignment.id,
        batchId: assignment.batchId,
        payload: {
          totalScore: assignment.totalScore,
          reviewerId: params.reviewerId,
        },
      });
      return assignment;
    }, FE);
  }

  async returnAssignment(
    params: ReturnAssignmentParams,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.reviewService.returnAssignment(params, ctx);
      await this.eventBus.emit({
        id: this.eventId(),
        type: CallbackEventType.ASSIGNMENT_RETURNED,
        timestamp: now(),
        assignmentId: assignment.id,
        batchId: assignment.batchId,
        payload: { reason: params.reason },
      });
      return assignment;
    }, FE);
  }

  async markAsRead(
    assignmentId: string,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.reviewService.markAsRead(assignmentId, ctx);
      await this.eventBus.emit({
        id: this.eventId(),
        type: CallbackEventType.ASSIGNMENT_READ,
        timestamp: now(),
        assignmentId: assignment.id,
        batchId: assignment.batchId,
        payload: { readAt: assignment.readAt },
      });
      return assignment;
    }, FE);
  }

  async markReviewing(
    assignmentId: string,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(
      () => this.reviewService.markReviewing(assignmentId, ctx),
      FE
    );
  }

  async clearReviewerTimeout(
    assignmentId: string,
    ctx: SDKContext,
    reason?: string
  ): Promise<SDKResult<Assignment>> {
    return wrapException(
      () => this.reviewService.clearReviewerTimeout(assignmentId, ctx, reason),
      FE
    );
  }

  async getAssignment(id: string, ctx: SDKContext): Promise<SDKResult<Assignment>> {
    return wrapException(
      () => this.queryService.queryAssignment(id, ctx),
      FE
    );
  }

  async batchGetAssignments(ids: string[]): Promise<SDKResult<Assignment[]>> {
    return wrapException(async () => {
      const list = await this.storage.batchGetAssignments(ids);
      return this.queryService.refreshStatuses(list);
    }, FE);
  }

  async listMyAssignments(ctx: SDKContext): Promise<SDKResult<Assignment[]>> {
    return wrapException(
      () => this.queryService.listByStudent(ctx.operatorId, ctx),
      FE
    );
  }

  async listMyReviewQueue(ctx: SDKContext): Promise<SDKResult<Assignment[]>> {
    return wrapException(
      () => this.queryService.listByReviewer(ctx.operatorId, ctx),
      FE
    );
  }

  async listAssignmentsByBatch(
    batchId: string,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment[]>> {
    return wrapException(
      () => this.queryService.listByBatch(batchId, ctx),
      FE
    );
  }

  async listByQuery(
    query: AssignmentListQuery,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment[]>> {
    return wrapException(
      () => this.queryService.listByQuery(query, ctx),
      FE
    );
  }

  async listPaginated(
    query: AssignmentPageQuery,
    ctx: SDKContext
  ): Promise<SDKResult<ListPage<Assignment>>> {
    return wrapException(
      () => this.queryService.listPaginated(query, ctx),
      FE
    );
  }

  async listTimeoutAssignments(
    query: AssignmentListQuery & {
      sortBy?: 'timeoutAt' | 'assignedAt';
      sortDirection?: 'asc' | 'desc';
    },
    ctx: SDKContext
  ): Promise<SDKResult<Assignment[]>> {
    return wrapException(
      () => this.queryService.listTimeoutAssignments(query, ctx),
      FE
    );
  }

  async getReviewerTimeoutSummary(
    batchId: string | undefined,
    ctx: SDKContext
  ): Promise<SDKResult<ReviewerTimeoutSummary[]>> {
    return wrapException(
      () => this.queryService.getReviewerTimeoutSummary(batchId, ctx),
      FE
    );
  }

  async getProgressSummary(
    batchId?: string
  ): Promise<SDKResult<ProgressSummary>> {
    return wrapException(
      () => this.queryService.getProgressSummary(batchId),
      FE
    );
  }

  async sendBulkReminders(
    filter: ReminderFilter,
    ctx: SDKContext
  ): Promise<SDKResult<{ count: number; assignmentIds: string[] }>> {
    return wrapException(
      () => this.queryService.sendBulkReminders(filter, ctx),
      FE
    );
  }

  async registerReviewer(
    profile: Omit<ReviewerProfile, 'currentLoad' | 'enabled'> & { enabled?: boolean },
    ctx: SDKContext
  ): Promise<SDKResult<ReviewerProfile>> {
    return wrapException(
      () => this.reviewerService.registerReviewer(profile, ctx),
      FE
    );
  }

  async listReviewers(category?: string): Promise<SDKResult<ReviewerProfile[]>> {
    return wrapException(
      () => this.reviewerService.listReviewers(category),
      FE
    );
  }

  async createCommentTemplate(
    params: { name: string; content: string; category?: string },
    ctx: SDKContext
  ): Promise<SDKResult<CommentTemplate>> {
    return wrapException(
      () => this.templateService.createTemplate(params, ctx),
      FE
    );
  }

  async listCommentTemplates(category?: string): Promise<SDKResult<CommentTemplate[]>> {
    return wrapException(
      () => this.templateService.listTemplates(category),
      FE
    );
  }

  async applyCommentTemplate(
    templateId: string,
    variables?: Record<string, string>
  ): Promise<SDKResult<string>> {
    return wrapException(
      () => this.templateService.applyTemplate(templateId, variables),
      FE
    );
  }

  validateScoringConfig(config: ScoringItemConfig[]): SDKResult<void> {
    try {
      this.batchService.validateScoringConfig(config);
      return ok(undefined);
    } catch (err) {
      if (err instanceof Error) {
        return fail(ErrorCode.INVALID_PARAMS, err.message);
      }
      return fail(ErrorCode.INVALID_PARAMS);
    }
  }

  isDeadlinePassed(assignment: Assignment): SDKResult<boolean> {
    return ok(this.assignmentService.isExpired(assignment));
  }

  getExceptionInfo(exception: AssignmentException): SDKResult<{
    code: string;
    message: string;
    suggestion: string;
  }> {
    return ok(this.reviewService.getExceptionDescription(exception));
  }

  async registerWebhook(
    params: RegisterWebhookParams
  ): Promise<SDKResult<WebhookConfig>> {
    return wrapException(() => this.eventBus.registerWebhook(params), FE);
  }

  async listWebhooks(): Promise<SDKResult<WebhookConfig[]>> {
    return wrapException(() => this.eventBus.listWebhooks(), FE);
  }

  async updateWebhook(
    id: string,
    patch: Partial<WebhookConfig>
  ): Promise<SDKResult<WebhookConfig>> {
    return wrapException(async () => {
      const updated = await this.eventBus.updateWebhook(id, patch);
      if (!updated) {
        throw new Error('Webhook not found');
      }
      return updated;
    }, FE);
  }

  async deleteWebhook(id: string): Promise<SDKResult<boolean>> {
    return wrapException(() => this.eventBus.deleteWebhook(id), FE);
  }

  verifyWebhookSignature(
    secret: string,
    timestamp: number,
    nonce: string,
    body: string,
    signature: string
  ): SDKResult<boolean> {
    return ok(this.eventBus.verifyWebhookSignature(secret, timestamp, nonce, body, signature));
  }

  async listDeliveryRecords(filters?: {
    webhookId?: string;
    eventType?: CallbackEventType;
    status?: WebhookDeliveryStatus;
    assignmentId?: string;
    limit?: number;
  }): Promise<SDKResult<WebhookDeliveryRecord[]>> {
    return wrapException(
      () => this.eventBus.listDeliveryRecords(filters),
      FE
    );
  }

  async retryDelivery(recordId: string): Promise<SDKResult<WebhookDeliveryRecord>> {
    return wrapException(async () => {
      const record = await this.eventBus.retryDelivery(recordId);
      if (!record) {
        throw new Error('Delivery record not found');
      }
      return record;
    }, FE);
  }

  async quickSubmitAndAssign(
    submitParams: SubmitAssignmentParams,
    assignParams: Omit<AssignReviewerParams, 'assignmentId'>,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const submitResult = await this.submitAssignment(submitParams, ctx);
      if (!submitResult.success) {
        throw new Error(submitResult.error?.message ?? 'Submit failed');
      }
      const assignResult = await this.assignReviewer(
        { ...assignParams, assignmentId: submitResult.data!.id },
        ctx
      );
      if (!assignResult.success) {
        throw new Error(assignResult.error?.message ?? 'Assign failed');
      }
      return assignResult.data!;
    }, FE) as Promise<SDKResult<Assignment>>;
  }

  private eventId(): string {
    return `evt_${now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }
}

export * from './types';
export { ErrorCode, SDKError } from './utils/result';
export { InMemoryStorage } from './storage/InMemoryStorage';
export { DatabaseStorageAdapter } from './storage/DatabaseStorageAdapter';
export {
  RedisStorageAdapter,
  RedisClientLike,
  RedisPipelineLike,
} from './storage/RedisStorageAdapter';
