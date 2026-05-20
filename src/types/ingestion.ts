/**
 * 数据摄取类型定义
 */

export type SourceType = "file" | "web" | "git" | "api" | "markdown" | "media";

export interface UnifiedDocument {
  id: string;
  sourceType: SourceType;
  sourceUri: string;
  title: string;
  content: string;
  metadata: {
    author?: string;
    createdAt?: Date;
    language?: string;
    pageCount?: number;
    wordCount?: number;
    tags?: string[];
    custom?: Record<string, unknown>;
  };
}

export interface DocumentChunk {
  id: string;
  documentId: string;
  content: string;
  index: number;
  metadata: {
    wordCount: number;
  };
}

export interface IngestionJob {
  id: string;
  sourceType: SourceType;
  sourceUri: string;
  status: "pending" | "processing" | "completed" | "failed";
  progress: number;
  result?: {
    documentId: string;
    chunkCount: number;
    entitiesCreated: number;
    relationsCreated: number;
  };
  error?: string;
  createdAt: Date;
  completedAt?: Date;
}
