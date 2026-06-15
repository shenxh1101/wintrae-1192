import type {
  IStorage,
  ReviewerProfile,
  ReviewerLoadBalanceStrategy,
  Assignment,
  AssignReviewerParams,
  SDKContext,
} from '../types';
import { throwIf, requireDefined, ErrorCode } from '../utils/result';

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
    throwIf(!profile.id, ErrorCode.INVALID_PARAMS, 'Reviewer id is required');
    throwIf(!profile.name, ErrorCode.INVALID_PARAMS, 'Reviewer name is required');
    throwIf(profile.capacity <= 0, ErrorCode.INVALID_PARAMS, 'Capacity must be positive');

    const reviewer: ReviewerProfile = {
      id: profile.id,
      name: profile.name,
      capacity: profile.capacity,
      currentLoad: 0,
      categories: profile.categories ?? [],
      enabled: profile.enabled ?? true,
    };

    await this.storage.saveReviewer(reviewer);
    return reviewer;
  }

  async getReviewer(id: string): Promise<ReviewerProfile> {
    const reviewer = await this.storage.getReviewer(id);
    return requireDefined(reviewer, ErrorCode.NOT_FOUND, `Reviewer ${id} not found`);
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
      throwIf(!reviewer.enabled, ErrorCode.REVIEWER_UNAVAILABLE, `Reviewer ${reviewer.id} is disabled`);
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

  private async pickReviewer(category?: string): Promise<string> {
    const reviewers = await this.storage.listReviewers(category);
    const available = reviewers.filter((r) => r.enabled && r.currentLoad < r.capacity);

    throwIf(available.length === 0, ErrorCode.REVIEWER_UNAVAILABLE, 'No available reviewer found');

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
