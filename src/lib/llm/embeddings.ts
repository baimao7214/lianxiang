/**
 * 向量嵌入服务
 *
 * 封装 OpenAI Embedding API，支持批量处理和缓存。
 */

import OpenAI from "openai";

const openai = new OpenAI();

// 内存缓存（生产环境应使用 Redis）
const embeddingCache = new Map<string, number[]>();

class EmbeddingService {
  private model = "text-embedding-3-small";
  private dimensions = 1536;

  /**
   * 单条文本嵌入
   */
  async embed(text: string): Promise<number[]> {
    const cacheKey = this.hashText(text);
    const cached = embeddingCache.get(cacheKey);
    if (cached) return cached;

    const response = await openai.embeddings.create({
      model: this.model,
      input: text.replace(/\n/g, " "),
      dimensions: this.dimensions,
    });

    const vector = response.data[0].embedding;
    embeddingCache.set(cacheKey, vector);
    return vector;
  }

  /**
   * 批量嵌入（最多 2048 条）
   */
  async embedBatch(texts: string[]): Promise<number[][]> {
    const uncached: { index: number; text: string }[] = [];
    const results: number[][] = new Array(texts.length);

    // 检查缓存
    texts.forEach((text, i) => {
      const cacheKey = this.hashText(text);
      const cached = embeddingCache.get(cacheKey);
      if (cached) {
        results[i] = cached;
      } else {
        uncached.push({ index: i, text: text.replace(/\n/g, " ") });
      }
    });

    // 批量请求未缓存的
    if (uncached.length > 0) {
      const response = await openai.embeddings.create({
        model: this.model,
        input: uncached.map((t) => t.text),
        dimensions: this.dimensions,
      });

      response.data.forEach((item, i) => {
        const originalIndex = uncached[i].index;
        results[originalIndex] = item.embedding;
        embeddingCache.set(this.hashText(texts[originalIndex]), item.embedding);
      });
    }

    return results;
  }

  private hashText(text: string): string {
    // 简单哈希，生产环境应用 crypto
    let hash = 0;
    for (let i = 0; i < Math.min(text.length, 1000); i++) {
      const char = text.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash |= 0;
    }
    return `emb_${hash}_${text.length}`;
  }

  getCacheSize(): number {
    return embeddingCache.size;
  }
}

export const embeddingService = new EmbeddingService();
