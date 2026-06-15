import {
  AssignmentStatus,
  CallbackEventType,
} from '../types';
import type {
  Assignment,
  ProgressSummary,
  ReminderFilter,
  SDKContext,
} from '../types';
import { now } from '../utils/id';
import { throwIf, ErrorCode } from '../utils/result';
import { EventBus } from '../core/EventBus';
import { AssignmentService } from './AssignmentService';
import { ReviewService } from './ReviewService';

export class QueryService {
  constructor(
    private readonly eventBus: EventBus,
    private readonly assignmentService: AssignmentService,
    private readonly reviewService: ReviewService
  ) {}

  async queryAssignment(id: string, ctx: SDKContext): Promise<Assignment> {
    const assignment = await this.assignmentService.getAssignment(id);

    const isStudent = assignment.studentId === ctx.operatorId;
    const isReviewer = assignment.reviewerId === ctx.operatorId;
    const isAdmin = ctx.operatorRole === 'admin';
    throwIf(
      !isStudent && !isReviewer && !isAdmin,
      ErrorCode.PERMISSION_DENIED,
      'You do not have permission to view this assignment'
    );

    await this.reviewService.checkAndMarkExpired(id);
    return this.assignmentService.getAssignment(id);
  }

  async listByStudent(studentId: string, ctx: SDKContext): Promise<Assignment[]> {
    throwIf(
      studentId !== ctx.operatorId && ctx.operatorRole !== 'admin',
      ErrorCode.PERMISSION_DENIED,
      'You can only view your own assignments'
    );
    const all = await this.assignmentService.listAssignments();
    return all.filter((a) => a.studentId === studentId);
  }

  async listByReviewer(reviewerId: string, ctx: SDKContext): Promise<Assignment[]> {
    throwIf(
      reviewerId !== ctx.operatorId && ctx.operatorRole !== 'admin',
      ErrorCode.PERMISSION_DENIED,
      'You can only view your own review queue'
    );
    const all = await this.assignmentService.listAssignments();
    return all.filter((a) => a.reviewerId === reviewerId);
  }

  async listByBatch(batchId: string, _ctx: SDKContext): Promise<Assignment[]> {
    const all = await this.assignmentService.listAssignments();
    return all.filter((a) => a.batchId === batchId);
  }

  async getProgressSummary(batchId?: string): Promise<ProgressSummary> {
    let assignments = await this.assignmentService.listAssignments();
    if (batchId) {
      assignments = assignments.filter((a) => a.batchId === batchId);
    }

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

    let totalScore = 0;
    let reviewedCount = 0;
    let totalReviewTime = 0;
    let timedReviews = 0;

    for (const a of assignments) {
      counter[a.status] = (counter[a.status] ?? 0) + 1;
      if (a.status === AssignmentStatus.REVIEWED || a.status === AssignmentStatus.READ) {
        if (a.totalScore !== undefined) {
          totalScore += a.totalScore;
          reviewedCount += 1;
        }
        if (a.submittedAt && a.reviewedAt) {
          totalReviewTime += (a.reviewedAt - a.submittedAt) / 1000;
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
      avgScore: reviewedCount > 0 ? Math.round((totalScore / reviewedCount) * 100) / 100 : undefined,
      avgReviewTimeSeconds: timedReviews > 0 ? Math.round(totalReviewTime / timedReviews) : undefined,
    };
  }

  async sendBulkReminders(
    filter: ReminderFilter,
    _ctx: SDKContext
  ): Promise<{ count: number; assignmentIds: string[] }> {
    let assignments = await this.assignmentService.listAssignments();

    if (filter.batchId) {
      assignments = assignments.filter((a) => a.batchId === filter.batchId);
    }
    if (filter.statuses && filter.statuses.length > 0) {
      assignments = assignments.filter((a) => filter.statuses!.includes(a.status));
    }
    if (filter.reviewerId) {
      assignments = assignments.filter((a) => a.reviewerId === filter.reviewerId);
    }
    if (filter.studentIds && filter.studentIds.length > 0) {
      assignments = assignments.filter((a) => filter.studentIds!.includes(a.studentId));
    }
    if (filter.daysSinceLastUpdate !== undefined) {
      const cutoff = now() - filter.daysSinceLastUpdate * 24 * 60 * 60 * 1000;
      assignments = assignments.filter((a) => a.updatedAt < cutoff);
    }

    const eventType: CallbackEventType = 'reminder.sent' as CallbackEventType;
    for (const a of assignments) {
      await this.eventBus.emit({
        type: eventType,
        timestamp: now(),
        assignmentId: a.id,
        batchId: a.batchId,
        payload: {
          studentId: a.studentId,
          reviewerId: a.reviewerId,
          status: a.status,
        },
      });
    }

    return {
      count: assignments.length,
      assignmentIds: assignments.map((a) => a.id),
    };
  }
}
