/**
 * Qdrant 向量数据库客户端
 */

import { QdrantClient as Qdrant } from "@qdrant/js-client-rest";

class QdrantClientWrapper {
  private client: Qdrant;

  constructor() {
    this.client = new Qdrant({
      url: process.env.QDRANT_URL ?? "http://localhost:6333",
      apiKey: process.env.QDRANT_API_KEY || undefined,
    });
  }

  /**
   * 确保 Collection 存在
   */
  async ensureCollection(
    name: string,
    vectorSize: number = 1536,
    distance: "Cosine" | "Euclid" | "Dot" = "Cosine"
  ): Promise<void> {
    const collections = await this.client.getCollections();
    const exists = collections.collections.some((c) => c.name === name);

    if (!exists) {
      await this.client.createCollection(name, {
        vectors: { size: vectorSize, distance },
        optimizers_config: { indexing_threshold: 20000 },
      });
    }
  }

  /**
   * 向量搜索
   */
  async search(
    collection: string,
    params: {
      vector: number[];
      limit?: number;
      score_threshold?: number;
      filter?: unknown;
      with_payload?: boolean;
    }
  ) {
    return this.client.search(collection, {
      vector: params.vector,
      limit: params.limit ?? 20,
      score_threshold: params.score_threshold,
      filter: params.filter as any,
      with_payload: params.with_payload ?? true,
    });
  }

  /**
   * 批量写入向量
   */
  async upsert(
    collection: string,
    params: {
      points: {
        id: string;
        vector: number[];
        payload?: Record<string, unknown>;
      }[];
    }
  ) {
    return this.client.upsert(collection, {
      wait: true,
      points: params.points,
    });
  }

  async close(): Promise<void> {
    // Qdrant client 无需显式关闭
  }
}

export const qdrantClient = new QdrantClientWrapper();
