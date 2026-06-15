import type {
  CommentTemplate,
  IStorage,
  SDKContext,
} from '../types';
import { generateId, now } from '../utils/id';
import { throwIf, requireDefined, ErrorCode } from '../utils/result';

export class TemplateService {
  constructor(private readonly storage: IStorage) {}

  async createTemplate(
    params: {
      name: string;
      content: string;
      category?: string;
    },
    ctx: SDKContext
  ): Promise<CommentTemplate> {
    throwIf(!params.name, ErrorCode.INVALID_PARAMS, '模板名称不能为空');
    throwIf(!params.content, ErrorCode.INVALID_PARAMS, '模板内容不能为空');

    const template: CommentTemplate = {
      id: generateId('tpl'),
      name: params.name,
      content: params.content,
      category: params.category,
      createdBy: ctx.operatorId,
      createdAt: now(),
    };

    await this.storage.saveTemplate(template);
    return template;
  }

  async getTemplate(id: string): Promise<CommentTemplate> {
    const template = await this.storage.getTemplate(id);
    return requireDefined(template, ErrorCode.NOT_FOUND, `评语模板 ${id} 不存在`);
  }

  async listTemplates(category?: string): Promise<CommentTemplate[]> {
    return this.storage.listTemplates(category);
  }

  async applyTemplate(
    templateId: string,
    variables?: Record<string, string>
  ): Promise<string> {
    const template = await this.getTemplate(templateId);
    let content = template.content;
    if (variables) {
      for (const [key, value] of Object.entries(variables)) {
        content = content.split(`{{${key}}}`).join(value);
      }
    }
    return content;
  }
}
