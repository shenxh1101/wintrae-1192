import {
  AssignmentStatus,
  AssignmentException,
  CallbackEventType,
} from '../types';
import type {
  Assignment,
  AssignmentListQuery,
  AssignmentPageQuery,
  CallbackEvent,
  IStorage,
  ListPage,
  ProgressSummary,
  ReminderFilter,
  ReviewerTimeoutSummary,
  SDKContext,
} from '../types';
import { now } from '../utils/id';
import { throwIf, ErrorCode } from '../utils/result';
import type { EventBus } from '../core/EventBus';
import type { AssignmentService } from './AssignmentService';
import type { ReviewService } from './ReviewService';
import type { ReviewerService } from './ReviewerService';

const PENDING_REVIEW_STATUSES: AssignmentStatus[] = [
  AssignmentStatus.SUBMITTED,
  AssignmentStatus.RESUBMITTED,
  AssignmentStatus.REVIEWING,
];

export class QueryService {
  constructor(
    private readonly storage: IStorage,
    private readonly eventBus: EventBus,
    private readonly assignmentService: AssignmentService,
    private readonly reviewService: ReviewService,
    private readonly reviewerService: ReviewerService,
    private readonly reviewerTimeoutThresholdMs: number
  ) {}

  async refreshStatuses(assignments: Assignment[]): Promise<Assignment[]> {
    if (assignments.length === 0) return assignments;
    const ids = assignments.map((a) => a.id);
    const afterExpired = await this.reviewService.batchCheckAndMarkExpired(ids);
    const result: Assignment[] = [];
    const timeoutEvents: CallbackEvent[] = [];
    for (const a of afterExpired) {
      if (a.exception !== AssignmentException.REVIEWER_TIMEOUT) {
        const before = a.exception as AssignmentException;
        const updated = await this.reviewService.detectReviewerTimeout(a, this.reviewerTimeoutThresholdMs);
        if (before !== AssignmentException.REVIEWER_TIMEOUT && updated.exception === AssignmentException.REVIEWER_TIMEOUT) {
          if (updated.reviewerId) {
            await this.reviewerService.incrementTimeoutCount(updated.reviewerId);
          }
          timeoutEvents.push({
            id: this.eventId(),
            type: 'assignment.reviewer_timeout' as CallbackEventType,
            timestamp: now(),
            assignmentId: updated.id,
            batchId: updated.batchId,
            payload: { reviewerId: updated.reviewerId, timeoutAt: updated.reviewerTimeoutAt },
          });
        }
        result.push(updated);
      } else {
        result.push(a);
      }
    }
    if (timeoutEvents.length > 0) {
      for (const ev of timeoutEvents) await this.eventBus.emit(ev);
    }
    return result;
  }

  async queryAssignment(id: string, ctx: SDKContext): Promise<Assignment> {
    const assignment = await this.assignmentService.getAssignment(id);

    const isStudent = assignment.studentId === ctx.operatorId;
    const isReviewer = assignment.reviewerId === ctx.operatorId;
    const isAdmin = ctx.operatorRole === 'admin';
    throwIf(
      !isStudent && !isReviewer && !isAdmin,
      ErrorCode.PERMISSION_DENIED,
      '您没有权限查看此作业',
      { operatorId: ctx.operatorId, role: ctx.operatorRole, studentId: assignment.studentId, reviewerId: assignment.reviewerId }
    );

    const refreshed = await this.refreshStatuses([assignment]);
    return refreshed[0];
  }

  async listByStudent(studentId: string, ctx: SDKContext): Promise<Assignment[]> {
    throwIf(
      studentId !== ctx.operatorId && ctx.operatorRole !== 'admin',
      ErrorCode.PERMISSION_NOT_STUDENT,
      undefined,
      undefined,
      '学员只能查看自己的作业列表，请使用对应学员账号查询'
    );
    const all = await this.assignmentService.listAssignments();
    const mine = all.filter((a) => a.studentId === studentId);
    return this.refreshStatuses(mine);
  }

  async listByReviewer(reviewerId: string, ctx: SDKContext): Promise<Assignment[]> {
    throwIf(
      reviewerId !== ctx.operatorId && ctx.operatorRole !== 'admin',
      ErrorCode.PERMISSION_NOT_REVIEWER,
      undefined,
      undefined,
      '点评老师只能查看自己的点评队列，请使用对应点评账号查询'
    );
    const all = await this.assignmentService.listAssignments();
    const mine = all.filter((a) => a.reviewerId === reviewerId);
    return this.refreshStatuses(mine);
  }

  async listByBatch(batchId: string, ctx: SDKContext): Promise<Assignment[]> {
    throwIf(
      ctx.operatorRole !== 'admin',
      ErrorCode.PERMISSION_NOT_ADMIN,
      undefined,
      undefined,
      '按批次查看作业列表仅管理员可用，学员或点评人请使用对应身份查询'
    );
    const all = await this.assignmentService.listAssignments();
    const inBatch = all.filter((a) => a.batchId === batchId);
    return this.refreshStatuses(inBatch);
  }

  async listByQuery(query: AssignmentListQuery, ctx: SDKContext): Promise<Assignment[]> {
    if (query.studentId && ctx.operatorRole === 'student') {
      throwIf(
        query.studentId !== ctx.operatorId,
        ErrorCode.PERMISSION_NOT_STUDENT,
        '学员只能查询本人的作业',
        { requested: query.studentId, actual: ctx.operatorId }
      );
    }
    if (query.reviewerId && ctx.operatorRole === 'reviewer') {
      throwIf(
        query.reviewerId !== ctx.operatorId,
        ErrorCode.PERMISSION_NOT_REVIEWER,
        '点评老师只能查询本人的点评队列',
        { requested: query.reviewerId, actual: ctx.operatorId }
      );
    }
    const raw = await this.storage.listAssignmentsByQuery(query);
    return this.refreshStatuses(raw);
  }

  async listPaginated(query: AssignmentPageQuery, ctx: SDKContext): Promise<ListPage<Assignment>> {
    if (query.studentId && ctx.operatorRole === 'student') {
      throwIf(
        query.studentId !== ctx.operatorId,
        ErrorCode.PERMISSION_NOT_STUDENT
      );
    }
    if (query.reviewerId && ctx.operatorRole === 'reviewer') {
      throwIf(
        query.reviewerId !== ctx.operatorId,
        ErrorCode.PERMISSION_NOT_REVIEWER
      );
    }
    const raw = await this.storage.listAssignmentsByQuery(query);
    const all = await this.refreshStatuses(raw);

    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.max(1, Math.min(500, query.pageSize ?? 20));
    const total = all.length;
    const orderBy = query.orderBy ?? 'createdAt';
    const direction = query.orderDirection === 'asc' ? 1 : -1;
    all.sort((a, b) => {
      const av = (a as unknown as Record<string, number>)[orderBy] ?? 0;
      const bv = (b as unknown as Record<string, number>)[orderBy] ?? 0;
      return (av - bv) * direction;
    });
    const start = (page - 1) * pageSize;
    const items = all.slice(start, start + pageSize);
    return { items, total, page, pageSize, hasMore: start + pageSize < total };
  }

  async getProgressSummary(batchId?: string): Promise<ProgressSummary> {
    let assignments = await this.assignmentService.listAssignments();
    if (batchId) {
      assignments = assignments.filter((a) => a.batchId === batchId);
    }
    assignments = await this.refreshStatuses(assignments);

    const counter: Record<AssignmentStatus, number> = {
      draft: 0,
      submitted: 0,
      reviewing: 0,
      returned: 0,
      resubmitted: 0,
      reviewed: 0,
      read: 0,
      expired: 0,
      cancelled: 0,
    };

    let reviewerTimeoutCount = 0;
    let pendingForReview = 0;
    let totalScore = 0;
    let reviewedCount = 0;
    let totalReviewTime = 0;
    let timedReviews = 0;

    for (const a of assignments) {
      counter[a.status] = (counter[a.status] ?? 0) + 1;
      if (a.exception === AssignmentException.REVIEWER_TIMEOUT) reviewerTimeoutCount += 1;
      if (PENDING_REVIEW_STATUSES.includes(a.status)) pendingForReview += 1;

      if (a.status === AssignmentStatus.REVIEWED || a.status === AssignmentStatus.READ) {
        if (a.totalScore !== undefined) {
          totalScore += a.totalScore;
          reviewedCount += 1;
        }
        const anchor = a.reviewerAssignedAt ?? a.submittedAt;
        if (anchor && a.reviewedAt) {
          totalReviewTime += (a.reviewedAt - anchor) / 1000;
          timedReviews += 1;
        }
      }
    }

    return {
      batchId,
      total: assignments.length,
      draft: counter.draft,
      submitted: counter.submitted,
      reviewing: counter.reviewing,
      returned: counter.returned,
      resubmitted: counter.resubmitted,
      reviewed: counter.reviewed,
      read: counter.read,
      expired: counter.expired,
      reviewerTimeoutCount,
      pendingForReview,
      avgScore: reviewedCount > 0 ? Math.round((totalScore / reviewedCount) * 100) / 100 : undefined,
      avgReviewTimeSeconds: timedReviews > 0 ? Math.round(totalReviewTime / timedReviews) : undefined,
    };
  }

  async sendBulkReminders(
    filter: ReminderFilter,
    _ctx: SDKContext
  ): Promise<{ count: number; assignmentIds: string[] }> {
    let assignments = await this.assignmentService.listAssignments();

    if (filter.batchId) assignments = assignments.filter((a) => a.batchId === filter.batchId);
    if (filter.statuses && filter.statuses.length > 0) {
      assignments = assignments.filter((a) => filter.statuses!.includes(a.status));
    }
    if (filter.reviewerId) assignments = assignments.filter((a) => a.reviewerId === filter.reviewerId);
    if (filter.studentIds && filter.studentIds.length > 0) {
      assignments = assignments.filter((a) => filter.studentIds!.includes(a.studentId));
    }
    if (filter.daysSinceLastUpdate !== undefined) {
      const cutoff = now() - filter.daysSinceLastUpdate * 24 * 60 * 60 * 1000;
      assignments = assignments.filter((a) => a.updatedAt < cutoff);
    }

    assignments = await this.refreshStatuses(assignments);

    const eventType: CallbackEventType = 'reminder.sent' as CallbackEventType;
    for (const a of assignments) {
      await this.eventBus.emit({
        id: this.eventId(),
        type: eventType,
        timestamp: now(),
        assignmentId: a.id,
        batchId: a.batchId,
        payload: {
          studentId: a.studentId,
          reviewerId: a.reviewerId,
          status: a.status,
          exception: a.exception,
        },
      });
    }

    return { count: assignments.length, assignmentIds: assignments.map((a) => a.id) };
  }

  async listTimeoutAssignments(
    query: AssignmentListQuery & { sortBy?: 'timeoutAt' | 'assignedAt'; sortDirection?: 'asc' | 'desc' },
    ctx: SDKContext
  ): Promise<Assignment[]> {
    throwIf(
      ctx.operatorRole !== 'admin',
      ErrorCode.PERMISSION_NOT_ADMIN,
      undefined,
      undefined,
      '查看超时作业列表仅管理员可用'
    );
    const fullQuery: AssignmentListQuery = { ...query, onlyTimeout: true };
    const raw = await this.storage.listAssignmentsByQuery(fullQuery);
    const refreshed = await this.refreshStatuses(raw);
    const result = refreshed.filter((a) => a.exception === AssignmentException.REVIEWER_TIMEOUT);
    const sortBy = query.sortBy === 'assignedAt' ? 'reviewerAssignedAt' : 'reviewerTimeoutAt';
    const dir = query.sortDirection === 'asc' ? 1 : -1;
    result.sort((a, b) => {
      const av = (a as unknown as Record<string, number>)[sortBy] ?? 0;
      const bv = (b as unknown as Record<string, number>)[sortBy] ?? 0;
      return (av - bv) * dir;
    });
    return result;
  }

  async getReviewerTimeoutSummary(
    batchId: string | undefined,
    ctx: SDKContext
  ): Promise<ReviewerTimeoutSummary[]> {
    throwIf(
      ctx.operatorRole !== 'admin',
      ErrorCode.PERMISSION_NOT_ADMIN,
      undefined,
      undefined,
      '查看点评人超时统计仅管理员可用'
    );
    let assignments = await this.assignmentService.listAssignments();
    if (batchId) assignments = assignments.filter((a) => a.batchId === batchId);
    assignments = await this.refreshStatuses(assignments);
    return this.reviewerService.getTimeoutSummary(assignments);
  }

  private eventId(): string {
    return `evt_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }
}
