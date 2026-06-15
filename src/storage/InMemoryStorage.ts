import type {
  Assignment,
  Batch,
  ReviewerProfile,
  CommentTemplate,
  IStorage,
} from '../types';

export class InMemoryStorage implements IStorage {
  private assignments: Map<string, Assignment> = new Map();
  private batches: Map<string, Batch> = new Map();
  private reviewers: Map<string, ReviewerProfile> = new Map();
  private templates: Map<string, CommentTemplate> = new Map();

  async getAssignment(id: string): Promise<Assignment | undefined> {
    return this.assignments.get(id);
  }

  async saveAssignment(assignment: Assignment): Promise<void> {
    this.assignments.set(assignment.id, { ...assignment });
  }

  async listAssignments(filters?: Partial<Assignment>): Promise<Assignment[]> {
    const all = Array.from(this.assignments.values());
    if (!filters) return all;
    return all.filter((a) => {
      for (const [key, value] of Object.entries(filters)) {
        if (value !== undefined && (a as unknown as Record<string, unknown>)[key] !== value) {
          return false;
        }
      }
      return true;
    });
  }

  async getBatch(id: string): Promise<Batch | undefined> {
    return this.batches.get(id);
  }

  async saveBatch(batch: Batch): Promise<void> {
    this.batches.set(batch.id, { ...batch });
  }

  async listBatches(): Promise<Batch[]> {
    return Array.from(this.batches.values());
  }

  async getReviewer(id: string): Promise<ReviewerProfile | undefined> {
    return this.reviewers.get(id);
  }

  async saveReviewer(reviewer: ReviewerProfile): Promise<void> {
    this.reviewers.set(reviewer.id, { ...reviewer });
  }

  async listReviewers(category?: string): Promise<ReviewerProfile[]> {
    const all = Array.from(this.reviewers.values()).filter((r) => r.enabled);
    if (!category) return all;
    return all.filter((r) => r.categories.includes(category));
  }

  async getTemplate(id: string): Promise<CommentTemplate | undefined> {
    return this.templates.get(id);
  }

  async saveTemplate(template: CommentTemplate): Promise<void> {
    this.templates.set(template.id, { ...template });
  }

  async listTemplates(category?: string): Promise<CommentTemplate[]> {
    const all = Array.from(this.templates.values());
    if (!category) return all;
    return all.filter((t) => t.category === category);
  }
}
