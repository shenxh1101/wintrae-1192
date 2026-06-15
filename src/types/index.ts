export enum AssignmentStatus {
  DRAFT = 'draft',
  SUBMITTED = 'submitted',
  REVIEWING = 'reviewing',
  RETURNED = 'returned',
  RESUBMITTED = 'resubmitted',
  REVIEWED = 'reviewed',
  READ = 'read',
  EXPIRED = 'expired',
  CANCELLED = 'cancelled',
}

export enum AssignmentException {
  NONE = 'none',
  OVERDUE = 'overdue',
  REVIEWER_TIMEOUT = 'reviewer_timeout',
  RESUBMIT_EXCEEDED = 'resubmit_exceeded',
  ATTACHMENT_TOO_LARGE = 'attachment_too_large',
  INVALID_SCORE = 'invalid_score',
}

export enum ReviewerLoadBalanceStrategy {
  ROUND_ROBIN = 'round_robin',
  LEAST_LOADED = 'least_loaded',
  RANDOM = 'random',
  MANUAL = 'manual',
}

export interface User {
  id: string;
  name: string;
  role: 'student' | 'reviewer' | 'admin';
  metadata?: Record<string, unknown>;
}

export interface Attachment {
  id: string;
  name: string;
  url: string;
  type: string;
  size: number;
  uploadedBy: string;
  uploadedAt: number;
}

export interface ScoringItemConfig {
  id: string;
  name: string;
  description?: string;
  maxScore: number;
  weight: number;
  required: boolean;
}

export interface ScoringResult {
  itemId: string;
  score: number;
  comment?: string;
}

export interface CommentTemplate {
  id: string;
  name: string;
  content: string;
  category?: string;
  createdBy: string;
  createdAt: number;
}

export interface Assignment {
  id: string;
  batchId: string;
  studentId: string;
  title: string;
  content: string;
  attachments: Attachment[];
  status: AssignmentStatus;
  exception: AssignmentException;
  reviewerId?: string;
  deadline: number;
  resubmitCount: number;
  maxResubmits: number;
  scoringConfig: ScoringItemConfig[];
  scores?: ScoringResult[];
  totalScore?: number;
  overallComment?: string;
  readAt?: number;
  createdAt: number;
  submittedAt?: number;
  reviewedAt?: number;
  updatedAt: number;
  history: AssignmentHistoryRecord[];
}

export interface AssignmentHistoryRecord {
  timestamp: number;
  action: string;
  operatorId: string;
  detail?: string;
}

export interface Batch {
  id: string;
  name: string;
  description?: string;
  liveSessionId?: string;
  createdBy: string;
  defaultScoringConfig: ScoringItemConfig[];
  defaultDeadlineOffset: number;
  defaultMaxResubmits: number;
  assignments: string[];
  createdAt: number;
}

export interface ReviewerProfile {
  id: string;
  name: string;
  capacity: number;
  currentLoad: number;
  categories: string[];
  enabled: boolean;
}

export interface ProgressSummary {
  batchId?: string;
  total: number;
  draft: number;
  submitted: number;
  reviewing: number;
  returned: number;
  resubmitted: number;
  reviewed: number;
  read: number;
  expired: number;
  avgScore?: number;
  avgReviewTimeSeconds?: number;
}

export interface SDKConfig {
  storage?: IStorage;
  maxAttachmentSize?: number;
  defaultDeadlineOffset?: number;
  defaultMaxResubmits?: number;
  reviewerStrategy?: ReviewerLoadBalanceStrategy;
  callbackTimeoutMs?: number;
}

export interface SDKResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface IStorage {
  getAssignment(id: string): Promise<Assignment | undefined>;
  saveAssignment(assignment: Assignment): Promise<void>;
  listAssignments(filters?: Partial<Assignment>): Promise<Assignment[]>;

  getBatch(id: string): Promise<Batch | undefined>;
  saveBatch(batch: Batch): Promise<void>;
  listBatches(): Promise<Batch[]>;

  getReviewer(id: string): Promise<ReviewerProfile | undefined>;
  saveReviewer(reviewer: ReviewerProfile): Promise<void>;
  listReviewers(category?: string): Promise<ReviewerProfile[]>;

  getTemplate(id: string): Promise<CommentTemplate | undefined>;
  saveTemplate(template: CommentTemplate): Promise<void>;
  listTemplates(category?: string): Promise<CommentTemplate[]>;
}

export enum CallbackEventType {
  ASSIGNMENT_SUBMITTED = 'assignment.submitted',
  ASSIGNMENT_RETURNED = 'assignment.returned',
  ASSIGNMENT_REVIEWED = 'assignment.reviewed',
  ASSIGNMENT_READ = 'assignment.read',
  ASSIGNMENT_EXPIRED = 'assignment.expired',
  BATCH_CREATED = 'batch.created',
  REVIEWER_ASSIGNED = 'reviewer.assigned',
  REMINDER_SENT = 'reminder.sent',
}

export interface CallbackEvent {
  type: CallbackEventType;
  timestamp: number;
  assignmentId?: string;
  batchId?: string;
  payload?: Record<string, unknown>;
}

export type CallbackHandler = (event: CallbackEvent) => void | Promise<void>;

export interface SubmitAssignmentParams {
  batchId: string;
  studentId: string;
  title: string;
  content: string;
  attachments?: Array<Omit<Attachment, 'id' | 'uploadedAt'>>;
  deadline?: number;
  maxResubmits?: number;
  scoringConfig?: ScoringItemConfig[];
}

export interface CreateBatchParams {
  name: string;
  description?: string;
  liveSessionId?: string;
  createdBy: string;
  defaultScoringConfig?: ScoringItemConfig[];
  defaultDeadlineOffset?: number;
  defaultMaxResubmits?: number;
}

export interface AssignReviewerParams {
  assignmentId: string;
  reviewerId?: string;
  category?: string;
}

export interface ReviewAssignmentParams {
  assignmentId: string;
  reviewerId: string;
  scores: ScoringResult[];
  overallComment?: string;
  templateId?: string;
}

export interface ReturnAssignmentParams {
  assignmentId: string;
  reviewerId: string;
  reason: string;
  newDeadline?: number;
}

export interface ResubmitAssignmentParams {
  assignmentId: string;
  content?: string;
  attachments?: Array<Omit<Attachment, 'id' | 'uploadedAt'>>;
  extraAttachments?: Array<Omit<Attachment, 'id' | 'uploadedAt'>>;
}

export interface ReminderFilter {
  batchId?: string;
  statuses?: AssignmentStatus[];
  reviewerId?: string;
  studentIds?: string[];
  daysSinceLastUpdate?: number;
}

export interface SDKContext {
  operatorId: string;
  operatorRole: User['role'];
  traceId?: string;
}
