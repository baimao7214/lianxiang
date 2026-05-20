/**
 * 文档摄取管道
 *
 * 支持多种数据源（PDF、Markdown、网页、Git）的统一解析，
 * 分块处理后写入向量数据库和知识图谱。
 */

import { graphBuilder } from "@/server/graph/builder";
import { embeddingService } from "@/lib/llm/embeddings";
import { qdrantClient } from "@/server/db/qdrant";
import type { UnifiedDocument, DocumentChunk, SourceType } from "@/types/ingestion";

// ---- 文档解析器 ----

interface DocumentParser {
  supportedTypes: SourceType[];
  parse(source: string, options?: Record<string, unknown>): Promise<UnifiedDocument>;
}

class MarkdownParser implements DocumentParser {
  supportedTypes: SourceType[] = ["markdown"];

  async parse(source: string): Promise<UnifiedDocument> {
    const content = source;
    const title = content.match(/^#\s+(.+)/m)?.[1] ?? "Untitled";

    return {
      id: await this.contentHash(content),
      sourceType: "markdown",
      sourceUri: "inline",
      title,
      content,
      metadata: {
        wordCount: content.split(/\s+/).length,
        language: content.match(/[一-鿿]/) ? "zh" : "en",
      },
    };
  }

  private async contentHash(content: string): Promise<string> {
    const buffer = new TextEncoder().encode(content);
    const hash = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
}

class WebParser implements DocumentParser {
  supportedTypes: SourceType[] = ["web"];

  async parse(url: string): Promise<UnifiedDocument> {
    const response = await fetch(url);
    const html = await response.text();

    // 简易 HTML 转文本（生产环境用 cheerio）
    const content = html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);

    return {
      id: await this.contentHash(content),
      sourceType: "web",
      sourceUri: url,
      title: titleMatch?.[1] ?? url,
      content,
      metadata: {
        wordCount: content.split(/\s+/).length,
      },
    };
  }

  private async contentHash(content: string): Promise<string> {
    const buffer = new TextEncoder().encode(content);
    const hash = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
}

// ---- 分块器 ----

interface ChunkerOptions {
  maxChunkSize: number;  // tokens
  minChunkSize: number;
  overlap: number;
  preserveStructure: boolean;
}

const DEFAULT_CHUNK_OPTIONS: ChunkerOptions = {
  maxChunkSize: 1500,
  minChunkSize: 100,
  overlap: 200,
  preserveStructure: true,
};

class HybridChunker {
  /**
   * 基于 Markdown 标题的结构化分块
   */
  structuralChunk(content: string): string[] {
    const sections = content.split(/(?=^#{1,3}\s)/m).filter(Boolean);
    return sections;
  }

  /**
   * 滑动窗口分块（兜底策略）
   */
  slidingWindowChunk(
    content: string,
    chunkSize: number = 1500,
    overlap: number = 200
  ): string[] {
    const chunks: string[] = [];
    const words = content.split(/\s+/);
    let start = 0;

    while (start < words.length) {
      const end = Math.min(start + chunkSize, words.length);
      chunks.push(words.slice(start, end).join(" "));
      start = end - overlap;
      if (start >= words.length) break;
    }

    return chunks;
  }

  /**
   * 混合分块策略
   */
  chunk(doc: UnifiedDocument, options: Partial<ChunkerOptions> = {}): DocumentChunk[] {
    const opts = { ...DEFAULT_CHUNK_OPTIONS, ...options };

    // 优先结构化分块
    let rawChunks = this.structuralChunk(doc.content);

    // 对过大的块二次切分
    rawChunks = rawChunks.flatMap((c) => {
      const estimatedTokens = c.split(/\s+/).length * 1.3;
      return estimatedTokens > opts.maxChunkSize
        ? this.slidingWindowChunk(c, opts.maxChunkSize, opts.overlap)
        : [c];
    });

    // 过滤过小的块
    rawChunks = rawChunks.filter(
      (c) => c.split(/\s+/).length >= opts.minChunkSize / 1.3
    );

    return rawChunks.map((content, index) => ({
      id: `${doc.id}_chunk_${index}`,
      documentId: doc.id,
      content,
      index,
      metadata: {
        wordCount: content.split(/\s+/).length,
      },
    }));
  }
}

// ---- 摄取管道 ----

const parsers: DocumentParser[] = [new MarkdownParser(), new WebParser()];
const chunker = new HybridChunker();

export class IngestionPipeline {
  /**
   * 完整摄取流程：解析 → 分块 → 嵌入 → 图谱构建
   */
  async ingest(
    source: string,
    sourceType: SourceType
  ): Promise<{
    documentId: string;
    chunkCount: number;
    entitiesCreated: number;
    entitiesMerged: number;
    relationsCreated: number;
  }> {
    // 1. 解析文档
    const parser = parsers.find((p) => p.supportedTypes.includes(sourceType));
    if (!parser) throw new Error(`Unsupported source type: ${sourceType}`);
    const doc = await parser.parse(source);

    // 2. 分块
    const chunks = chunker.chunk(doc);

    // 3. 确保 Qdrant Collection 存在
    await qdrantClient.ensureCollection("document_chunks");

    // 4. 批量嵌入并写入 Qdrant
    const embeddings = await embeddingService.embedBatch(
      chunks.map((c) => c.content)
    );

    await qdrantClient.upsert("document_chunks", {
      points: chunks.map((chunk, i) => ({
        id: chunk.id,
        vector: embeddings[i],
        payload: {
          content: chunk.content,
          document_id: chunk.documentId,
          chunk_index: chunk.index,
          word_count: chunk.metadata.wordCount,
        },
      })),
    });

    // 5. 图谱构建（每个块独立抽取）
    let entitiesCreated = 0;
    let entitiesMerged = 0;
    let relationsCreated = 0;

    for (const chunk of chunks) {
      const result = await graphBuilder.buildFromChunk(chunk.content, doc.id);
      entitiesCreated += result.entitiesCreated;
      entitiesMerged += result.entitiesMerged;
      relationsCreated += result.relationsCreated;
    }

    return {
      documentId: doc.id,
      chunkCount: chunks.length,
      entitiesCreated,
      entitiesMerged,
      relationsCreated,
    };
  }
}

export const ingestionPipeline = new IngestionPipeline();
