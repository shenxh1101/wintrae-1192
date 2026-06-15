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
    throwIf(!params.name, ErrorCode.INVALID_PARAMS, '批次名称不能为空');
    throwIf(!params.createdBy, ErrorCode.INVALID_PARAMS, 'createdBy 不能为空');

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
    return requireDefined(batch, ErrorCode.NOT_FOUND, `批次 ${id} 不存在或已被删除`);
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
    throwIf(
      !Array.isArray(config) || config.length === 0,
      ErrorCode.INVALID_PARAMS,
      '评分配置必须是非空数组'
    );

    const totalWeight = config.reduce((sum, item) => {
      throwIf(
        !item.id || !item.name,
        ErrorCode.INVALID_PARAMS,
        '每个评分项必须包含 id 和 name'
      );
      throwIf(
        item.maxScore <= 0,
        ErrorCode.INVALID_PARAMS,
        `「${item.name}」的满分必须大于 0`
      );
      throwIf(
        item.weight < 0 || item.weight > 1,
        ErrorCode.INVALID_PARAMS,
        `「${item.name}」的权重必须在 [0, 1] 区间内`
      );
      return sum + item.weight;
    }, 0);

    throwIf(
      Math.abs(totalWeight - 1) > 0.001,
      ErrorCode.INVALID_PARAMS,
      `各评分项权重之和必须为 1，当前为 ${totalWeight.toFixed(3)}`
    );
  }
}
