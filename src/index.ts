import {
  CallbackEventType,
  ReviewerLoadBalanceStrategy,
} from './types';
import type {
  Assignment,
  Batch,
  CallbackHandler,
  CommentTemplate,
  CreateBatchParams,
  IStorage,
  ProgressSummary,
  ReminderFilter,
  ResubmitAssignmentParams,
  ReturnAssignmentParams,
  ReviewAssignmentParams,
  ReviewerProfile,
  SDKConfig,
  SDKContext,
  SDKResult,
  ScoringItemConfig,
  SubmitAssignmentParams,
  AssignReviewerParams,
  Attachment,
  AssignmentException,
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

const DEFAULT_CONFIG: Required<Omit<SDKConfig, 'storage'>> & { storage: IStorage } = {
  storage: new InMemoryStorage(),
  maxAttachmentSize: 50 * 1024 * 1024,
  defaultDeadlineOffset: 3 * 24 * 60 * 60 * 1000,
  defaultMaxResubmits: 2,
  reviewerStrategy: 'least_loaded' as ReviewerLoadBalanceStrategy,
  callbackTimeoutMs: 5000,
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
    this.storage = this.config.storage ?? new InMemoryStorage();
    this.eventBus = new EventBus(this.config);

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
      this.eventBus,
      this.assignmentService,
      this.reviewService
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

  async createBatch(
    params: CreateBatchParams,
    ctx: SDKContext
  ): Promise<SDKResult<Batch>> {
    return wrapException(async () => {
      const batch = await this.batchService.createBatch(params, ctx);
      await this.eventBus.emit({
        type: 'batch.created' as CallbackEventType,
        timestamp: now(),
        batchId: batch.id,
        payload: { batch },
      });
      return batch;
    }, 'Failed to create batch');
  }

  async getBatch(id: string): Promise<SDKResult<Batch>> {
    return wrapException(() => this.batchService.getBatch(id), 'Failed to get batch');
  }

  async listBatches(): Promise<SDKResult<Batch[]>> {
    return wrapException(() => this.batchService.listBatches(), 'Failed to list batches');
  }

  async submitAssignment(
    params: SubmitAssignmentParams,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.assignmentService.submitAssignment(params, ctx);
      await this.eventBus.emit({
        type: 'assignment.submitted' as CallbackEventType,
        timestamp: now(),
        assignmentId: assignment.id,
        batchId: assignment.batchId,
        payload: { assignment },
      });
      return assignment;
    }, 'Failed to submit assignment');
  }

  async resubmitAssignment(
    params: ResubmitAssignmentParams,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.assignmentService.resubmitAssignment(params, ctx);
      await this.eventBus.emit({
        type: 'assignment.submitted' as CallbackEventType,
        timestamp: now(),
        assignmentId: assignment.id,
        batchId: assignment.batchId,
        payload: { assignment, resubmitCount: assignment.resubmitCount },
      });
      return assignment;
    }, 'Failed to resubmit assignment');
  }

  async attachFile(
    assignmentId: string,
    attachment: Omit<Attachment, 'id' | 'uploadedAt'>,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(
      () => this.assignmentService.attachFile(assignmentId, attachment, ctx),
      'Failed to attach file'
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
        type: 'reviewer.assigned' as CallbackEventType,
        timestamp: now(),
        assignmentId: updated.id,
        batchId: updated.batchId,
        payload: { reviewerId: updated.reviewerId },
      });
      return updated;
    }, 'Failed to assign reviewer');
  }

  async reviewAssignment(
    params: ReviewAssignmentParams,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.reviewService.reviewAssignment(params, ctx);
      await this.eventBus.emit({
        type: 'assignment.reviewed' as CallbackEventType,
        timestamp: now(),
        assignmentId: assignment.id,
        batchId: assignment.batchId,
        payload: {
          totalScore: assignment.totalScore,
          reviewerId: params.reviewerId,
        },
      });
      return assignment;
    }, 'Failed to review assignment');
  }

  async returnAssignment(
    params: ReturnAssignmentParams,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.reviewService.returnAssignment(params, ctx);
      await this.eventBus.emit({
        type: 'assignment.returned' as CallbackEventType,
        timestamp: now(),
        assignmentId: assignment.id,
        batchId: assignment.batchId,
        payload: { reason: params.reason },
      });
      return assignment;
    }, 'Failed to return assignment');
  }

  async markAsRead(
    assignmentId: string,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(async () => {
      const assignment = await this.reviewService.markAsRead(assignmentId, ctx);
      await this.eventBus.emit({
        type: 'assignment.read' as CallbackEventType,
        timestamp: now(),
        assignmentId: assignment.id,
        batchId: assignment.batchId,
        payload: { readAt: assignment.readAt },
      });
      return assignment;
    }, 'Failed to mark as read');
  }

  async markReviewing(
    assignmentId: string,
    ctx: SDKContext
  ): Promise<SDKResult<Assignment>> {
    return wrapException(
      () => this.reviewService.markReviewing(assignmentId, ctx),
      'Failed to mark as reviewing'
    );
  }

  async getAssignment(id: string, ctx: SDKContext): Promise<SDKResult<Assignment>> {
    return wrapException(() => this.queryService.queryAssignment(id, ctx), 'Failed to get assignment');
  }

  async listMyAssignments(ctx: SDKContext): Promise<SDKResult<Assignment[]>> {
    return wrapException(
      () => this.queryService.listByStudent(ctx.operatorId, ctx),
      'Failed to list my assignments'
    );
  }

  async listMyReviewQueue(ctx: SDKContext): Promise<SDKResult<Assignment[]>> {
    return wrapException(
      () => this.queryService.listByReviewer(ctx.operatorId, ctx),
      'Failed to list review queue'
    );
  }

  async listAssignmentsByBatch(batchId: string, ctx: SDKContext): Promise<SDKResult<Assignment[]>> {
    return wrapException(
      () => this.queryService.listByBatch(batchId, ctx),
      'Failed to list assignments by batch'
    );
  }

  async getProgressSummary(batchId?: string): Promise<SDKResult<ProgressSummary>> {
    return wrapException(() => this.queryService.getProgressSummary(batchId), 'Failed to get progress summary');
  }

  async sendBulkReminders(
    filter: ReminderFilter,
    ctx: SDKContext
  ): Promise<SDKResult<{ count: number; assignmentIds: string[] }>> {
    return wrapException(
      () => this.queryService.sendBulkReminders(filter, ctx),
      'Failed to send bulk reminders'
    );
  }

  async registerReviewer(
    profile: Omit<ReviewerProfile, 'currentLoad' | 'enabled'> & { enabled?: boolean },
    ctx: SDKContext
  ): Promise<SDKResult<ReviewerProfile>> {
    return wrapException(
      () => this.reviewerService.registerReviewer(profile, ctx),
      'Failed to register reviewer'
    );
  }

  async listReviewers(category?: string): Promise<SDKResult<ReviewerProfile[]>> {
    return wrapException(() => this.reviewerService.listReviewers(category), 'Failed to list reviewers');
  }

  async createCommentTemplate(
    params: { name: string; content: string; category?: string },
    ctx: SDKContext
  ): Promise<SDKResult<CommentTemplate>> {
    return wrapException(
      () => this.templateService.createTemplate(params, ctx),
      'Failed to create comment template'
    );
  }

  async listCommentTemplates(category?: string): Promise<SDKResult<CommentTemplate[]>> {
    return wrapException(
      () => this.templateService.listTemplates(category),
      'Failed to list comment templates'
    );
  }

  async applyCommentTemplate(
    templateId: string,
    variables?: Record<string, string>
  ): Promise<SDKResult<string>> {
    return wrapException(
      () => this.templateService.applyTemplate(templateId, variables),
      'Failed to apply template'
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
      return fail(ErrorCode.INVALID_PARAMS, 'Invalid scoring config');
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
    }, 'Failed in quick submit and assign flow') as Promise<SDKResult<Assignment>>;
  }
}

export * from './types';
export { ErrorCode, SDKError } from './utils/result';
