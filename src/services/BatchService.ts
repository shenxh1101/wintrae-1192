import type {
  Batch,
  CreateBatchParams,
  IStorage,
  ScoringItemConfig,
  SDKContext,
} from '../types';
import { generateId, now } from '../utils/id';
import { throwIf, requireDefined, ErrorCode } from '../utils/result';

export class BatchService {
  constructor(
    private readonly storage: IStorage,
    private readonly defaultDeadlineOffset: number,
    private readonly defaultMaxResubmits: number
  ) {}

  async createBatch(
    params: CreateBatchParams,
    _ctx: SDKContext
  ): Promise<Batch> {
    throwIf(!params.name, ErrorCode.INVALID_PARAMS, 'Batch name is required');
    throwIf(!params.createdBy, ErrorCode.INVALID_PARAMS, 'createdBy is required');

    const batch: Batch = {
      id: generateId('batch'),
      name: params.name,
      description: params.description,
      liveSessionId: params.liveSessionId,
      createdBy: params.createdBy,
      defaultScoringConfig: params.defaultScoringConfig ?? this.defaultScoringConfig(),
      defaultDeadlineOffset: params.defaultDeadlineOffset ?? this.defaultDeadlineOffset,
      defaultMaxResubmits: params.defaultMaxResubmits ?? this.defaultMaxResubmits,
      assignments: [],
      createdAt: now(),
    };

    await this.storage.saveBatch(batch);
    return batch;
  }

  async getBatch(id: string): Promise<Batch> {
    const batch = await this.storage.getBatch(id);
    return requireDefined(batch, ErrorCode.NOT_FOUND, `Batch ${id} not found`);
  }

  async listBatches(): Promise<Batch[]> {
    return this.storage.listBatches();
  }

  async addAssignmentToBatch(batchId: string, assignmentId: string): Promise<void> {
    const batch = await this.getBatch(batchId);
    if (!batch.assignments.includes(assignmentId)) {
      batch.assignments.push(assignmentId);
      await this.storage.saveBatch(batch);
    }
  }

  private defaultScoringConfig(): ScoringItemConfig[] {
    return [
      {
        id: generateId('sc'),
        name: '完整性',
        description: '作业内容是否完整覆盖所有要求',
        maxScore: 30,
        weight: 0.3,
        required: true,
      },
      {
        id: generateId('sc'),
        name: '正确性',
        description: '答案和思路是否正确',
        maxScore: 40,
        weight: 0.4,
        required: true,
      },
      {
        id: generateId('sc'),
        name: '规范性',
        description: '格式、书写是否规范',
        maxScore: 30,
        weight: 0.3,
        required: true,
      },
    ];
  }

  validateScoringConfig(config: ScoringItemConfig[]): void {
    throwIf(!Array.isArray(config) || config.length === 0, ErrorCode.INVALID_PARAMS, 'Scoring config must be non-empty array');

    const totalWeight = config.reduce((sum, item) => {
      throwIf(!item.id || !item.name, ErrorCode.INVALID_PARAMS, 'Each scoring item must have id and name');
      throwIf(item.maxScore <= 0, ErrorCode.INVALID_PARAMS, `Item ${item.name} maxScore must be positive`);
      throwIf(item.weight < 0 || item.weight > 1, ErrorCode.INVALID_PARAMS, `Item ${item.name} weight must be in [0, 1]`);
      return sum + item.weight;
    }, 0);

    throwIf(Math.abs(totalWeight - 1) > 0.001, ErrorCode.INVALID_PARAMS, 'Scoring weights must sum to 1');
  }
}
