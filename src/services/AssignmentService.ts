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
} from '../types';
import { generateId, now } from '../utils/id';
import { throwIf, requireDefined, SDKError, ErrorCode } from '../utils/result';
import { BatchService } from './BatchService';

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
    throwIf(!params.batchId, ErrorCode.INVALID_PARAMS, 'batchId is required');
    throwIf(!params.studentId, ErrorCode.INVALID_PARAMS, 'studentId is required');
    throwIf(!params.title, ErrorCode.INVALID_PARAMS, 'title is required');
    throwIf(!params.content, ErrorCode.INVALID_PARAMS, 'content is required');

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
        this.makeHistory('submitted', ctx.operatorId, 'Initial submission'),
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
      `Cannot resubmit: assignment status is ${assignment.status}, expected returned`
    );
    throwIf(
      assignment.resubmitCount >= assignment.maxResubmits,
      ErrorCode.RESUBMIT_LIMIT_EXCEEDED,
      `Max resubmits (${assignment.maxResubmits}) exceeded`
    );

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
    assignment.updatedAt = now();
    assignment.history.push(
      this.makeHistory('resubmitted', ctx.operatorId, `Resubmission #${assignment.resubmitCount}`)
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
    const built = this.buildAttachments([attachment], ctx.operatorId)[0];
    assignment.attachments.push(built);
    assignment.updatedAt = now();
    assignment.history.push(
      this.makeHistory('attach', ctx.operatorId, `Attached file: ${attachment.name}`)
    );
    await this.storage.saveAssignment(assignment);
    return assignment;
  }

  async getAssignment(id: string): Promise<Assignment> {
    const assignment = await this.storage.getAssignment(id);
    return requireDefined(assignment, ErrorCode.NOT_FOUND, `Assignment ${id} not found`);
  }

  async listAssignments(filters?: Partial<Assignment>): Promise<Assignment[]> {
    return this.storage.listAssignments(filters);
  }

  async saveAssignment(assignment: Assignment): Promise<void> {
    assignment.updatedAt = now();
    await this.storage.saveAssignment(assignment);
  }

  checkDeadline(assignment: Assignment): void {
    if (assignment.status === AssignmentStatus.EXPIRED) {
      throw new SDKError(ErrorCode.DEADLINE_EXCEEDED, 'Assignment has expired');
    }
    if (now() > assignment.deadline) {
      throw new SDKError(ErrorCode.DEADLINE_EXCEEDED, 'Submission deadline has passed');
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
        `Attachment ${a.name} exceeds size limit (${this.maxAttachmentSize} bytes)`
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
}
