import type {
  IStorage,
  ReviewerProfile,
  ReviewerLoadBalanceStrategy,
  Assignment,
  AssignReviewerParams,
  ReassignReviewerParams,
  SDKContext,
  ReviewerTimeoutSummary,
} from '../types';
import { AssignmentException } from '../types';
import { throwIf, requireDefined, ErrorCode } from '../utils/result';
import { now } from '../utils/id';

export class ReviewerService {
  private roundRobinCounter = 0;

  constructor(
    private readonly storage: IStorage,
    private readonly strategy: ReviewerLoadBalanceStrategy
  ) {}

  async registerReviewer(
    profile: Omit<ReviewerProfile, 'currentLoad' | 'enabled'> & { enabled?: boolean },
    _ctx: SDKContext
  ): Promise<ReviewerProfile> {
    throwIf(!profile.id, ErrorCode.INVALID_PARAMS, '点评人 ID 不能为空');
    throwIf(!profile.name, ErrorCode.INVALID_PARAMS, '点评人姓名不能为空');
    throwIf(profile.capacity <= 0, ErrorCode.INVALID_PARAMS, '点评容量必须大于 0');

    const reviewer: ReviewerProfile = {
      id: profile.id,
      name: profile.name,
      capacity: profile.capacity,
      currentLoad: 0,
      categories: profile.categories ?? [],
      enabled: profile.enabled ?? true,
      timeoutCount: 0,
      completedReviewCount: 0,
      avgReviewSeconds: undefined,
    };

    await this.storage.saveReviewer(reviewer);
    return reviewer;
  }

  async getReviewer(id: string): Promise<ReviewerProfile> {
    const reviewer = await this.storage.getReviewer(id);
    return requireDefined(reviewer, ErrorCode.NOT_FOUND, `点评人 ${id} 不存在或已停用`);
  }

  async listReviewers(category?: string): Promise<ReviewerProfile[]> {
    return this.storage.listReviewers(category);
  }

  async assignReviewer(
    assignment: Assignment,
    params: AssignReviewerParams,
    _ctx: SDKContext
  ): Promise<Assignment> {
    let reviewerId: string;

    if (params.reviewerId) {
      const reviewer = await this.getReviewer(params.reviewerId);
      throwIf(!reviewer.enabled, ErrorCode.REVIEWER_DISABLED, `点评人「${reviewer.name}」已被停用`);
      throwIf(
        reviewer.currentLoad >= reviewer.capacity,
        ErrorCode.REVIEWER_CAPACITY_FULL,
        `点评人「${reviewer.name}」当前负载已满`,
        { current: reviewer.currentLoad, capacity: reviewer.capacity }
      );
      reviewerId = reviewer.id;
    } else {
      reviewerId = await this.pickReviewer(params.category);
    }

    if (assignment.reviewerId && assignment.reviewerId !== reviewerId) {
      await this.decrementLoad(assignment.reviewerId);
    }

    assignment.reviewerId = reviewerId;
    await this.incrementLoad(reviewerId);
    return assignment;
  }

  async reassignReviewer(
    assignment: Assignment,
    params: ReassignReviewerParams,
    ctx: SDKContext
  ): Promise<Assignment> {
    throwIf(
      ctx.operatorRole !== 'admin',
      ErrorCode.PERMISSION_NOT_ADMIN,
      undefined,
      undefined,
      '点评人改派仅管理员可执行'
    );

    const oldReviewerId = assignment.reviewerId;
    let newReviewerId: string;

    if (params.newReviewerId) {
      const reviewer = await this.getReviewer(params.newReviewerId);
      throwIf(!reviewer.enabled, ErrorCode.REVIEWER_DISABLED, `点评人「${reviewer.name}」已被停用`);
      newReviewerId = reviewer.id;
    } else {
      newReviewerId = await this.pickReviewer(params.category);
    }

    if (oldReviewerId && oldReviewerId !== newReviewerId) {
      await this.decrementLoad(oldReviewerId);
    }
    if (!oldReviewerId || oldReviewerId !== newReviewerId) {
      await this.incrementLoad(newReviewerId);
    }

    assignment.reviewerId = newReviewerId;
    assignment.reviewerAssignedAt = now();
    assignment.reviewerTimeoutAt = undefined;

    return assignment;
  }

  async incrementLoad(reviewerId: string): Promise<void> {
    const reviewer = await this.getReviewer(reviewerId);
    reviewer.currentLoad += 1;
    await this.storage.saveReviewer(reviewer);
  }

  async decrementLoad(reviewerId: string): Promise<void> {
    const reviewer = await this.getReviewer(reviewerId);
    reviewer.currentLoad = Math.max(0, reviewer.currentLoad - 1);
    await this.storage.saveReviewer(reviewer);
  }

  async updateReviewStats(reviewerId: string, reviewedAssignment: Assignment): Promise<void> {
    const reviewer = await this.getReviewer(reviewerId);
    const anchor = reviewedAssignment.reviewerAssignedAt ?? reviewedAssignment.submittedAt;
    if (anchor && reviewedAssignment.reviewedAt) {
      const duration = (reviewedAssignment.reviewedAt - anchor) / 1000;
      const prevCount = reviewer.completedReviewCount ?? 0;
      const prevTotal = (reviewer.avgReviewSeconds ?? 0) * prevCount;
      reviewer.completedReviewCount = prevCount + 1;
      reviewer.avgReviewSeconds = Math.round((prevTotal + duration) / Math.max(1, reviewer.completedReviewCount));
    }
    await this.storage.saveReviewer(reviewer);
  }

  async incrementTimeoutCount(reviewerId: string): Promise<void> {
    const reviewer = await this.getReviewer(reviewerId);
    reviewer.timeoutCount = (reviewer.timeoutCount ?? 0) + 1;
    await this.storage.saveReviewer(reviewer);
  }

  async getTimeoutSummary(assignments: Assignment[]): Promise<ReviewerTimeoutSummary[]> {
    const reviewerMap = new Map<string, ReviewerTimeoutSummary>();
    const reviewerDurations = new Map<string, number[]>();

    for (const a of assignments) {
      if (!a.reviewerId) continue;
      if (!reviewerMap.has(a.reviewerId)) {
        reviewerMap.set(a.reviewerId, {
          reviewerId: a.reviewerId,
          totalAssigned: 0,
          timeoutCount: 0,
          totalReviewed: 0,
        });
        reviewerDurations.set(a.reviewerId, []);
      }
      const s = reviewerMap.get(a.reviewerId)!;
      s.totalAssigned += 1;
      if (a.exception === AssignmentException.REVIEWER_TIMEOUT) {
        s.timeoutCount += 1;
      }
      if (a.reviewedAt) {
        s.totalReviewed += 1;
        const anchor = a.reviewerAssignedAt ?? a.submittedAt;
        if (anchor && a.reviewedAt) {
          reviewerDurations.get(a.reviewerId)!.push((a.reviewedAt - anchor) / 1000);
        }
      }
    }

    const reviewers = await Promise.all(
      Array.from(reviewerMap.keys()).map((id) =>
        this.storage.getReviewer(id).catch(() => undefined)
      )
    );
    const reviewerProfiles = new Map<string, ReviewerProfile>();
    for (const r of reviewers) if (r) reviewerProfiles.set(r.id, r);

    for (const s of reviewerMap.values()) {
      const p = reviewerProfiles.get(s.reviewerId);
      if (p) {
        s.reviewerName = p.name;
        s.timeoutCount = Math.max(s.timeoutCount, p.timeoutCount ?? 0);
      }
      const durations = reviewerDurations.get(s.reviewerId) ?? [];
      if (durations.length > 0) {
        const sum = durations.reduce((acc, d) => acc + d, 0);
        s.avgReviewSeconds = Math.round(sum / durations.length);
      } else if (p?.avgReviewSeconds !== undefined) {
        s.avgReviewSeconds = p.avgReviewSeconds;
      }
      if (s.totalAssigned > 0) {
        s.timeoutRate = Math.round((s.timeoutCount / s.totalAssigned) * 10000) / 100;
      }
    }
    return Array.from(reviewerMap.values()).sort((a, b) => b.timeoutCount - a.timeoutCount);
  }

  private async pickReviewer(category?: string): Promise<string> {
    const reviewers = await this.storage.listReviewers(category);
    const available = reviewers.filter((r) => r.enabled && r.currentLoad < r.capacity);

    throwIf(
      available.length === 0,
      ErrorCode.REVIEWER_UNAVAILABLE,
      category ? `「${category}」分类下暂无可用点评人` : undefined,
      { category },
      '请稍后重试，或联系管理员补充该分类下的点评人名额'
    );

    switch (this.strategy) {
      case 'least_loaded':
        available.sort((a, b) => a.currentLoad - b.currentLoad);
        return available[0].id;

      case 'random':
        return available[Math.floor(Math.random() * available.length)].id;

      case 'round_robin':
      default:
        const idx = this.roundRobinCounter % available.length;
        this.roundRobinCounter += 1;
        return available[idx].id;
    }
  }
}
