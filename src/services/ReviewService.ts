import {
  AssignmentStatus,
  AssignmentException,
} from '../types';
import type {
  Assignment,
  ReviewAssignmentParams,
  ReturnAssignmentParams,
  SDKContext,
  ScoringResult,
} from '../types';
import { now } from '../utils/id';
import { throwIf, ErrorCode } from '../utils/result';
import { AssignmentService } from './AssignmentService';
import { TemplateService } from './TemplateService';
import { ReviewerService } from './ReviewerService';

const REVIEWABLE_STATUSES: AssignmentStatus[] = [
  AssignmentStatus.SUBMITTED,
  AssignmentStatus.RESUBMITTED,
  AssignmentStatus.REVIEWING,
];

export class ReviewService {
  constructor(
    private readonly assignmentService: AssignmentService,
    private readonly templateService: TemplateService,
    private readonly reviewerService: ReviewerService
  ) {}

  async reviewAssignment(
    params: ReviewAssignmentParams,
    ctx: SDKContext
  ): Promise<Assignment> {
    const assignment = await this.assignmentService.getAssignment(params.assignmentId);

    throwIf(
      !REVIEWABLE_STATUSES.includes(assignment.status),
      ErrorCode.STATUS_CONFLICT,
      `Cannot review: assignment status is ${assignment.status}`
    );
    throwIf(
      !!assignment.reviewerId && assignment.reviewerId !== params.reviewerId,
      ErrorCode.PERMISSION_DENIED,
      `Reviewer ${params.reviewerId} is not assigned to this assignment`
    );

    this.validateScores(assignment, params.scores);

    let comment = params.overallComment ?? '';
    if (params.templateId) {
      const templateContent = await this.templateService.applyTemplate(params.templateId);
      comment = comment ? `${templateContent}\n${comment}` : templateContent;
    }

    const totalScore = this.calculateTotalScore(assignment, params.scores);

    assignment.status = AssignmentStatus.REVIEWED;
    assignment.scores = params.scores;
    assignment.totalScore = totalScore;
    assignment.overallComment = comment || undefined;
    assignment.reviewedAt = now();
    assignment.history.push(
      this.assignmentService.makeHistory('reviewed', ctx.operatorId, `Score: ${totalScore}`)
    );

    if (assignment.reviewerId) {
      await this.reviewerService.decrementLoad(assignment.reviewerId);
    }

    await this.assignmentService.saveAssignment(assignment);
    return assignment;
  }

  async returnAssignment(
    params: ReturnAssignmentParams,
    ctx: SDKContext
  ): Promise<Assignment> {
    const assignment = await this.assignmentService.getAssignment(params.assignmentId);

    throwIf(
      !REVIEWABLE_STATUSES.includes(assignment.status),
      ErrorCode.STATUS_CONFLICT,
      `Cannot return: assignment status is ${assignment.status}`
    );
    throwIf(
      !!assignment.reviewerId && assignment.reviewerId !== params.reviewerId,
      ErrorCode.PERMISSION_DENIED,
      `Reviewer ${params.reviewerId} is not assigned to this assignment`
    );
    throwIf(
      assignment.resubmitCount >= assignment.maxResubmits,
      ErrorCode.RESUBMIT_LIMIT_EXCEEDED,
      `Max resubmits (${assignment.maxResubmits}) already reached`
    );

    assignment.status = AssignmentStatus.RETURNED;
    assignment.overallComment = params.reason;
    if (params.newDeadline !== undefined) {
      assignment.deadline = params.newDeadline;
    }
    assignment.history.push(
      this.assignmentService.makeHistory('returned', ctx.operatorId, params.reason)
    );

    if (assignment.reviewerId) {
      await this.reviewerService.decrementLoad(assignment.reviewerId);
    }

    await this.assignmentService.saveAssignment(assignment);
    return assignment;
  }

  async markAsRead(
    assignmentId: string,
    ctx: SDKContext
  ): Promise<Assignment> {
    const assignment = await this.assignmentService.getAssignment(assignmentId);

    throwIf(
      assignment.studentId !== ctx.operatorId,
      ErrorCode.PERMISSION_DENIED,
      'Only the student can mark as read'
    );
    throwIf(
      assignment.status !== AssignmentStatus.REVIEWED,
      ErrorCode.STATUS_CONFLICT,
      `Can only mark reviewed assignments as read, current status: ${assignment.status}`
    );

    assignment.status = AssignmentStatus.READ;
    assignment.readAt = now();
    assignment.history.push(
      this.assignmentService.makeHistory('read', ctx.operatorId, 'Student read the review result')
    );

    await this.assignmentService.saveAssignment(assignment);
    return assignment;
  }

  async markReviewing(
    assignmentId: string,
    ctx: SDKContext
  ): Promise<Assignment> {
    const assignment = await this.assignmentService.getAssignment(assignmentId);

    throwIf(
      assignment.status !== AssignmentStatus.SUBMITTED && assignment.status !== AssignmentStatus.RESUBMITTED,
      ErrorCode.STATUS_CONFLICT,
      `Cannot mark as reviewing: status is ${assignment.status}`
    );
    throwIf(
      !assignment.reviewerId || assignment.reviewerId !== ctx.operatorId,
      ErrorCode.PERMISSION_DENIED,
      'Only assigned reviewer can mark as reviewing'
    );

    assignment.status = AssignmentStatus.REVIEWING;
    assignment.history.push(
      this.assignmentService.makeHistory('reviewing', ctx.operatorId, 'Reviewer started reviewing')
    );

    await this.assignmentService.saveAssignment(assignment);
    return assignment;
  }

  async checkAndMarkExpired(assignmentId: string): Promise<Assignment> {
    const assignment = await this.assignmentService.getAssignment(assignmentId);
    if (assignment.status === AssignmentStatus.EXPIRED) return assignment;

    if (
      this.assignmentService.isExpired(assignment) &&
      assignment.status !== AssignmentStatus.REVIEWED &&
      assignment.status !== AssignmentStatus.READ
    ) {
      assignment.status = AssignmentStatus.EXPIRED;
      assignment.exception = AssignmentException.OVERDUE;
      assignment.history.push(
        this.assignmentService.makeHistory('expired', 'system', 'Assignment expired due to deadline')
      );
      await this.assignmentService.saveAssignment(assignment);
    }

    return assignment;
  }

  getExceptionDescription(exception: AssignmentException): { code: string; message: string; suggestion: string } {
    switch (exception) {
      case AssignmentException.OVERDUE:
        return {
          code: 'OVERDUE',
          message: '作业已超过截止时间',
          suggestion: '如未点评可申请延期，如已提交请联系助教处理',
        };
      case AssignmentException.REVIEWER_TIMEOUT:
        return {
          code: 'REVIEWER_TIMEOUT',
          message: '点评人处理超时',
          suggestion: '系统将自动转派其他点评人，或联系管理员',
        };
      case AssignmentException.RESUBMIT_EXCEEDED:
        return {
          code: 'RESUBMIT_EXCEEDED',
          message: '已达到最大退回重交次数',
          suggestion: '本次作业无法再次提交，如有异议请联系管理员',
        };
      case AssignmentException.ATTACHMENT_TOO_LARGE:
        return {
          code: 'ATTACHMENT_TOO_LARGE',
          message: '附件大小超过限制',
          suggestion: '压缩文件或拆分后重新上传',
        };
      case AssignmentException.INVALID_SCORE:
        return {
          code: 'INVALID_SCORE',
          message: '评分数据不合法',
          suggestion: '请检查各评分项分数是否在范围内',
        };
      case AssignmentException.NONE:
      default:
        return {
          code: 'NONE',
          message: '无异常',
          suggestion: '正常流程中',
        };
    }
  }

  private validateScores(assignment: Assignment, scores: ScoringResult[]): void {
    const configMap = new Map(assignment.scoringConfig.map((c) => [c.id, c]));

    for (const result of scores) {
      const config = configMap.get(result.itemId);
      throwIf(!config, ErrorCode.INVALID_SCORE, `Unknown scoring item: ${result.itemId}`);
      const cfg = config!;
      throwIf(
        result.score < 0 || result.score > cfg.maxScore,
        ErrorCode.INVALID_SCORE,
        `Score for ${cfg.name} must be in [0, ${cfg.maxScore}]`
      );
    }

    const requiredIds = assignment.scoringConfig.filter((c) => c.required).map((c) => c.id);
    const scoredIds = new Set(scores.map((s) => s.itemId));
    for (const id of requiredIds) {
      throwIf(!scoredIds.has(id), ErrorCode.INVALID_SCORE, `Required scoring item missing: ${id}`);
    }
  }

  private calculateTotalScore(assignment: Assignment, scores: ScoringResult[]): number {
    let total = 0;
    const configMap = new Map(assignment.scoringConfig.map((c) => [c.id, c]));
    for (const result of scores) {
      const config = configMap.get(result.itemId)!;
      const normalized = config.maxScore > 0 ? (result.score / config.maxScore) * 100 * config.weight : 0;
      total += normalized;
    }
    return Math.round(total * 100) / 100;
  }
}
