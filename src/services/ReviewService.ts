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
  AssignmentHistoryRecord,
} from '../types';
import { now } from '../utils/id';
import { throwIf, ErrorCode } from '../utils/result';
import type { AssignmentService } from './AssignmentService';
import type { TemplateService } from './TemplateService';
import type { ReviewerService } from './ReviewerService';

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
      `当前作业状态为「${assignment.status}」，无法执行点评操作`,
      undefined,
      '请让学员先提交作业，或在退回后等待学员重交再继续点评'
    );

    this.enforceReviewerIdentity(assignment, params.reviewerId, ctx, '点评作业');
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
    assignment.exception = AssignmentException.NONE;
    assignment.history.push(
      this.assignmentService.makeHistoryWithRole(
        'reviewed',
        ctx.operatorId,
        ctx.operatorRole,
        `打分完成：总分 ${totalScore}`
      )
    );

    if (assignment.reviewerId) {
      await this.reviewerService.decrementLoad(assignment.reviewerId);
      await this.reviewerService.updateReviewStats(assignment.reviewerId, assignment);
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
      `当前作业状态为「${assignment.status}」，无法执行退回操作`,
      undefined,
      '只有待点评或点评中的作业可以退回给学员修改'
    );

    this.enforceReviewerIdentity(assignment, params.reviewerId, ctx, '退回作业');

    throwIf(
      assignment.resubmitCount >= assignment.maxResubmits,
      ErrorCode.RESUBMIT_LIMIT_EXCEEDED,
      `该作业已达到最大重交次数（${assignment.maxResubmits} 次），无法继续退回`
    );

    assignment.status = AssignmentStatus.RETURNED;
    assignment.overallComment = params.reason;
    if (params.newDeadline !== undefined) {
      assignment.deadline = params.newDeadline;
    }
    assignment.history.push(
      this.assignmentService.makeHistoryWithRole(
        'returned',
        ctx.operatorId,
        ctx.operatorRole,
        `退回原因：${params.reason}`
      )
    );

    if (assignment.reviewerId) {
      await this.reviewerService.decrementLoad(assignment.reviewerId);
    }

    await this.assignmentService.saveAssignment(assignment);
    return assignment;
  }

  async markReviewing(
    assignmentId: string,
    ctx: SDKContext
  ): Promise<Assignment> {
    const assignment = await this.assignmentService.getAssignment(assignmentId);

    throwIf(
      ctx.operatorRole !== 'reviewer' && ctx.operatorRole !== 'admin',
      ErrorCode.PERMISSION_NOT_REVIEWER,
      undefined,
      undefined,
      '只有点评老师或管理员可以标记开始处理'
    );

    throwIf(
      assignment.status !== AssignmentStatus.SUBMITTED && assignment.status !== AssignmentStatus.RESUBMITTED,
      ErrorCode.STATUS_CONFLICT,
      `当前状态「${assignment.status}」无法标记为处理中`,
      undefined,
      '请选择处于待点评状态的作业'
    );

    if (ctx.operatorRole === 'admin') {
      throwIf(
        !assignment.reviewerId,
        ErrorCode.PERMISSION_NOT_ASSIGNED_REVIEWER,
        '管理员代处理前需要先为作业分配点评人',
        undefined,
        '请先执行分配点评人操作，或使用点评老师账号登录'
      );
    } else {
      throwIf(
        !assignment.reviewerId || assignment.reviewerId !== ctx.operatorId,
        ErrorCode.PERMISSION_NOT_ASSIGNED_REVIEWER,
        undefined,
        { assignmentReviewer: assignment.reviewerId ?? '未分配', operatorId: ctx.operatorId }
      );
    }

    assignment.status = AssignmentStatus.REVIEWING;
    assignment.history.push(
      this.assignmentService.makeHistoryWithRole(
        'reviewing',
        ctx.operatorId,
        ctx.operatorRole,
        ctx.operatorRole === 'admin' ? '管理员代处理' : '点评人开始处理'
      )
    );

    await this.assignmentService.saveAssignment(assignment);
    return assignment;
  }

  async markAsRead(
    assignmentId: string,
    ctx: SDKContext
  ): Promise<Assignment> {
    const assignment = await this.assignmentService.getAssignment(assignmentId);

    throwIf(
      ctx.operatorRole === 'reviewer',
      ErrorCode.PERMISSION_NOT_STUDENT,
      undefined,
      undefined,
      '点评人无需标记已读，请使用学员账号确认点评结果'
    );

    throwIf(
      ctx.operatorRole === 'student' && assignment.studentId !== ctx.operatorId,
      ErrorCode.PERMISSION_NOT_STUDENT,
      '只能确认自己的作业点评结果',
      { assignmentStudent: assignment.studentId, operatorId: ctx.operatorId }
    );

    throwIf(
      assignment.status !== AssignmentStatus.REVIEWED,
      ErrorCode.STATUS_CONFLICT,
      `当前状态「${assignment.status}」无法标记已读`,
      undefined,
      '只有点评完成的作业可以标记已读'
    );

    assignment.status = AssignmentStatus.READ;
    assignment.readAt = now();
    assignment.history.push(
      this.assignmentService.makeHistoryWithRole(
        'read',
        ctx.operatorId,
        ctx.operatorRole,
        '学员已确认查看点评结果'
      )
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
        this.assignmentService.makeHistoryWithRole(
          'expired',
          'system',
          'admin',
          '作业超过截止时间，系统自动标记为过期'
        )
      );
      await this.assignmentService.saveAssignment(assignment);
    }

    return assignment;
  }

  async batchCheckAndMarkExpired(ids: string[]): Promise<Assignment[]> {
    if (ids.length === 0) return [];
    const result: Assignment[] = [];
    for (const id of ids) {
      result.push(await this.checkAndMarkExpired(id));
    }
    return result;
  }

  async detectReviewerTimeout(
    assignment: Assignment,
    thresholdMs: number
  ): Promise<Assignment> {
    if (assignment.status === AssignmentStatus.REVIEWED || assignment.status === AssignmentStatus.READ) {
      return assignment;
    }
    if (assignment.exception === AssignmentException.REVIEWER_TIMEOUT) {
      return assignment;
    }
    if (!assignment.reviewerId) return assignment;

    const anchor = assignment.reviewerAssignedAt ?? assignment.submittedAt;
    if (!anchor) return assignment;

    if (now() - anchor >= thresholdMs && REVIEWABLE_STATUSES.includes(assignment.status)) {
      assignment.exception = AssignmentException.REVIEWER_TIMEOUT;
      assignment.reviewerTimeoutAt = now();
      assignment.history.push(
        this.assignmentService.makeHistoryWithRole(
          'reviewer_timeout',
          'system',
          'admin',
          `点评超时：已超过 ${Math.round(thresholdMs / 3600000)} 小时未处理`
        ) as AssignmentHistoryRecord
      );
      await this.assignmentService.saveAssignment(assignment);
    }
    return assignment;
  }

  async clearReviewerTimeout(
    assignmentId: string,
    ctx: SDKContext,
    reason?: string
  ): Promise<Assignment> {
    throwIf(
      ctx.operatorRole !== 'admin',
      ErrorCode.PERMISSION_NOT_ADMIN,
      undefined,
      undefined,
      '只有管理员可以清除点评超时标记'
    );
    const assignment = await this.assignmentService.getAssignment(assignmentId);
    assignment.exception = AssignmentException.NONE;
    assignment.reviewerTimeoutAt = undefined;
    assignment.history.push(
      this.assignmentService.makeHistoryWithRole(
        'clear_timeout',
        ctx.operatorId,
        ctx.operatorRole,
        reason ?? '管理员手动清除点评超时标记'
      )
    );
    await this.assignmentService.saveAssignment(assignment);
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
          suggestion: '系统将自动转派其他点评人，或联系管理员人工介入',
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

  private enforceReviewerIdentity(
    assignment: Assignment,
    declaredReviewerId: string,
    ctx: SDKContext,
    actionName: string
  ): void {
    if (ctx.operatorRole === 'admin') {
      throwIf(
        !declaredReviewerId,
        ErrorCode.INVALID_PARAMS,
        `管理员代${actionName}时必须显式指定 reviewerId`
      );
      throwIf(
        !assignment.reviewerId || assignment.reviewerId !== declaredReviewerId,
        ErrorCode.PERMISSION_NOT_ASSIGNED_REVIEWER,
        `管理员代${actionName}指定的点评人与作业已分配的点评人不一致`,
        {
          declared: declaredReviewerId,
          assigned: assignment.reviewerId ?? '未分配',
        },
        '请先正确分配点评人，或确认指定的 reviewerId 无误'
      );
      return;
    }

    throwIf(
      ctx.operatorRole !== 'reviewer',
      ErrorCode.PERMISSION_NOT_REVIEWER,
      undefined,
      undefined,
      `${actionName}需要使用点评人或管理员账号`
    );

    throwIf(
      declaredReviewerId !== ctx.operatorId,
      ErrorCode.PERMISSION_OPERATOR_MISMATCH,
      `请求声明的点评人 ID 与当前登录账号不一致`,
      { declared: declaredReviewerId, actual: ctx.operatorId }
    );

    throwIf(
      !assignment.reviewerId,
      ErrorCode.PERMISSION_NOT_ASSIGNED_REVIEWER,
      '该作业尚未分配点评人，暂无法处理',
      undefined,
      '请联系管理员先完成点评人分配'
    );

    throwIf(
      assignment.reviewerId !== ctx.operatorId,
      ErrorCode.PERMISSION_NOT_ASSIGNED_REVIEWER,
      `您不是这份作业的指定点评人，无法${actionName}`,
      { assignmentReviewer: assignment.reviewerId, operatorId: ctx.operatorId }
    );
  }

  private validateScores(assignment: Assignment, scores: ScoringResult[]): void {
    const configMap = new Map(assignment.scoringConfig.map((c) => [c.id, c]));

    for (const result of scores) {
      const config = configMap.get(result.itemId);
      throwIf(
        !config,
        ErrorCode.INVALID_SCORE,
        `存在未定义的评分项：${result.itemId}`,
        undefined,
        `请从作业的评分配置中选择，已配置项：${assignment.scoringConfig.map((c) => c.id).join(', ')}`
      );
      const cfg = config!;
      throwIf(
        result.score < 0 || result.score > cfg.maxScore,
        ErrorCode.INVALID_SCORE,
        `「${cfg.name}」的分数 ${result.score} 超出范围`,
        undefined,
        `合法范围是 [0, ${cfg.maxScore}]`
      );
    }

    const requiredItems = assignment.scoringConfig.filter((c) => c.required);
    const scoredIds = new Set(scores.map((s) => s.itemId));
    const missing = requiredItems.filter((c) => !scoredIds.has(c.id));
    throwIf(
      missing.length > 0,
      ErrorCode.INVALID_SCORE,
      `缺少必填评分项：${missing.map((c) => c.name).join('、')}`
    );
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
