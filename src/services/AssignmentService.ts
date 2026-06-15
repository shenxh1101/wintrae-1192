import {
  AssignmentStatus,
  AssignmentException,
} from '../types';
import type {
  Assignment,
  AssignmentHistoryRecord,
  Attachment,
  IStorage,
  ResubmitAssignmentParams,
  SDKContext,
  SubmitAssignmentParams,
  User,
} from '../types';
import { generateId, now } from '../utils/id';
import { throwIf, requireDefined, SDKError, ErrorCode } from '../utils/result';
import type { BatchService } from './BatchService';

export class AssignmentService {
  constructor(
    private readonly storage: IStorage,
    private readonly batchService: BatchService,
    private readonly maxAttachmentSize: number,
    private readonly defaultDeadlineOffset: number,
    private readonly defaultMaxResubmits: number
  ) {}

  async submitAssignment(
    params: SubmitAssignmentParams,
    ctx: SDKContext
  ): Promise<Assignment> {
    throwIf(!params.batchId, ErrorCode.INVALID_PARAMS, 'batchId 不能为空');
    throwIf(!params.studentId, ErrorCode.INVALID_PARAMS, 'studentId 不能为空');
    throwIf(!params.title, ErrorCode.INVALID_PARAMS, '作业标题不能为空');
    throwIf(!params.content, ErrorCode.INVALID_PARAMS, '作业内容不能为空');

    if (ctx.operatorRole === 'student') {
      throwIf(
        params.studentId !== ctx.operatorId,
        ErrorCode.PERMISSION_OPERATOR_MISMATCH,
        '提交作业的 studentId 与当前登录账号不一致',
        { declared: params.studentId, actual: ctx.operatorId }
      );
    }

    const batch = await this.batchService.getBatch(params.batchId);

    const attachments = this.buildAttachments(params.attachments ?? [], params.studentId);
    const scoringConfig = params.scoringConfig ?? batch.defaultScoringConfig;
    this.batchService.validateScoringConfig(scoringConfig);

    const deadline = params.deadline ?? now() + (batch.defaultDeadlineOffset ?? this.defaultDeadlineOffset);
    const maxResubmits = params.maxResubmits ?? batch.defaultMaxResubmits ?? this.defaultMaxResubmits;

    const assignment: Assignment = {
      id: generateId('asm'),
      batchId: params.batchId,
      studentId: params.studentId,
      title: params.title,
      content: params.content,
      attachments,
      status: AssignmentStatus.SUBMITTED,
      exception: AssignmentException.NONE,
      deadline,
      resubmitCount: 0,
      maxResubmits,
      scoringConfig,
      createdAt: now(),
      submittedAt: now(),
      updatedAt: now(),
      history: [
        this.makeHistoryWithRole('submitted', ctx.operatorId, ctx.operatorRole, '首次提交作业'),
      ],
    };

    await this.storage.saveAssignment(assignment);
    await this.batchService.addAssignmentToBatch(params.batchId, assignment.id);

    return assignment;
  }

  async resubmitAssignment(
    params: ResubmitAssignmentParams,
    ctx: SDKContext
  ): Promise<Assignment> {
    const assignment = await this.getAssignment(params.assignmentId);

    throwIf(
      assignment.status !== AssignmentStatus.RETURNED,
      ErrorCode.STATUS_CONFLICT,
      `当前状态「${assignment.status}」无法重交`,
      undefined,
      '只有被退回的作业可以执行重交'
    );
    throwIf(
      assignment.resubmitCount >= assignment.maxResubmits,
      ErrorCode.RESUBMIT_LIMIT_EXCEEDED,
      undefined,
      { current: assignment.resubmitCount, max: assignment.maxResubmits }
    );

    if (ctx.operatorRole === 'student') {
      throwIf(
        assignment.studentId !== ctx.operatorId,
        ErrorCode.PERMISSION_NOT_STUDENT,
        '重交作业只能由作业本人执行',
        { assignmentStudent: assignment.studentId, operatorId: ctx.operatorId }
      );
    }

    this.checkDeadline(assignment);

    if (params.content !== undefined) {
      assignment.content = params.content;
    }

    if (params.attachments !== undefined) {
      assignment.attachments = this.buildAttachments(params.attachments, ctx.operatorId);
    } else if (params.extraAttachments) {
      const extras = this.buildAttachments(params.extraAttachments, ctx.operatorId);
      assignment.attachments = [...assignment.attachments, ...extras];
    }

    assignment.status = AssignmentStatus.RESUBMITTED;
    assignment.resubmitCount += 1;
    assignment.exception = AssignmentException.NONE;
    assignment.updatedAt = now();
    assignment.history.push(
      this.makeHistoryWithRole(
        'resubmitted',
        ctx.operatorId,
        ctx.operatorRole,
        `第 ${assignment.resubmitCount} 次重交`
      )
    );

    await this.storage.saveAssignment(assignment);
    return assignment;
  }

  async attachFile(
    assignmentId: string,
    attachment: Omit<Attachment, 'id' | 'uploadedAt'>,
    ctx: SDKContext
  ): Promise<Assignment> {
    const assignment = await this.getAssignment(assignmentId);

    if (ctx.operatorRole === 'student') {
      throwIf(
        assignment.studentId !== ctx.operatorId,
        ErrorCode.PERMISSION_NOT_STUDENT,
        '只有作业本人可以上传附件',
        { assignmentStudent: assignment.studentId, operatorId: ctx.operatorId }
      );
    }

    const built = this.buildAttachments([attachment], ctx.operatorId)[0];
    assignment.attachments.push(built);
    assignment.updatedAt = now();
    assignment.history.push(
      this.makeHistoryWithRole(
        'attach',
        ctx.operatorId,
        ctx.operatorRole,
        `上传附件：${attachment.name}`
      )
    );
    await this.storage.saveAssignment(assignment);
    return assignment;
  }

  async getAssignment(id: string): Promise<Assignment> {
    const assignment = await this.storage.getAssignment(id);
    return requireDefined(assignment, ErrorCode.NOT_FOUND, `作业 ${id} 不存在或已被删除`);
  }

  async listAssignments(filters?: Partial<Assignment>): Promise<Assignment[]> {
    return this.storage.listAssignments(filters);
  }

  async saveAssignment(assignment: Assignment): Promise<void> {
    assignment.updatedAt = now();
    await this.storage.saveAssignment(assignment);
  }

  setReviewerAssignedAt(assignment: Assignment): Assignment {
    if (!assignment.reviewerAssignedAt) {
      assignment.reviewerAssignedAt = now();
    }
    return assignment;
  }

  checkDeadline(assignment: Assignment): void {
    if (assignment.status === AssignmentStatus.EXPIRED) {
      throw new SDKError(ErrorCode.DEADLINE_EXCEEDED, '该作业已被标记为过期，无法再操作');
    }
    if (now() > assignment.deadline) {
      throw new SDKError(
        ErrorCode.DEADLINE_EXCEEDED,
        `已超过截止时间（${new Date(assignment.deadline).toLocaleString()}）`
      );
    }
  }

  isExpired(assignment: Assignment): boolean {
    if (assignment.status === AssignmentStatus.EXPIRED) return true;
    return now() > assignment.deadline;
  }

  private buildAttachments(
    raw: Array<Omit<Attachment, 'id' | 'uploadedAt'>>,
    uploadedBy: string
  ): Attachment[] {
    return raw.map((a) => {
      throwIf(
        a.size > this.maxAttachmentSize,
        ErrorCode.ATTACHMENT_TOO_LARGE,
        `附件「${a.name}」大小超过限制`,
        { size: a.size, limit: this.maxAttachmentSize },
        `单个附件最大 ${(this.maxAttachmentSize / 1024 / 1024).toFixed(0)}MB，请压缩后重新上传`
      );
      return {
        ...a,
        id: generateId('att'),
        uploadedBy,
        uploadedAt: now(),
      };
    });
  }

  makeHistory(action: string, operatorId: string, detail?: string): AssignmentHistoryRecord {
    return { timestamp: now(), action, operatorId, detail };
  }

  makeHistoryWithRole(
    action: string,
    operatorId: string,
    operatorRole: User['role'],
    detail?: string
  ): AssignmentHistoryRecord {
    return { timestamp: now(), action, operatorId, operatorRole, detail };
  }
}
