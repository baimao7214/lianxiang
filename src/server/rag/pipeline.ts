/**
 * 图增强 RAG 查询管道
 *
 * 实现三路并行检索（图谱 + 向量 + 全文），
 * 通过 RRF 融合后重排序，最终组装上下文生成回答。
 */

import { openai } from "@ai-sdk/openai";
import { generateObject, streamText } from "ai";
import { z } from "zod";
import { neo4jClient } from "@/server/db/neo4j";
import { qdrantClient } from "@/server/db/qdrant";
import { embeddingService } from "@/lib/llm/embeddings";
import type { QueryPlan, RetrievalStrategy, FusedResult, Source } from "@/types/rag";

// ---- Query Understanding ----

const QueryPlanSchema = z.object({
  query_type: z.enum(["factual", "comparative", "causal", "procedural", "exploratory", "aggregative"]),
  entities: z.array(
    z.object({
      name: z.string(),
      type: z.string(),
      role: z.enum(["subject", "object", "context"]),
    })
  ),
  intent: z.string(),
  sub_queries: z.array(z.string()),
  strategy: z.enum(["graph_only", "vector_only", "hybrid", "agent_multi"]),
});

export class RAGPipeline {
  /**
   * 阶段 1: 查询理解
   */
  async parseQuery(query: string): Promise<QueryPlan> {
    const { object } = await generateObject({
      model: openai("gpt-4o-mini"),
      schema: QueryPlanSchema,
      prompt: `分析以下用户问题，输出结构化的查询计划。

用户问题: ${query}

可用的实体类型: Person, Organization, Technology, Concept, CodeModule, APIEndpoint, Database, Framework
可用的关系类型: USES, PART_OF, DEPENDS_ON, CREATES, IMPLEMENTS, EXTENDS, CONTRASTS, MIGRATES_TO, AUTHORED_BY, BELONGS_TO`,
      temperature: 0.1,
    });
    return object as QueryPlan;
  }

  /**
   * 阶段 2: 三路并行检索
   */
  async retrieve(query: string, plan: QueryPlan): Promise<{
    graphResults: FusedResult[];
    vectorResults: FusedResult[];
    fullTextResults: FusedResult[];
  }> {
    const entityNames = plan.entities.map((e) => e.name);

    const [graphResults, vectorResults, fullTextResults] = await Promise.all([
      this.graphRetrieve(entityNames, plan),
      this.vectorRetrieve(query, entityNames),
      this.fullTextRetrieve(query),
    ]);

    return { graphResults, vectorResults, fullTextResults };
  }

  /**
   * 图谱检索：实体查询 + 路径搜索
   */
  private async graphRetrieve(
    entityNames: string[],
    plan: QueryPlan
  ): Promise<FusedResult[]> {
    const results: FusedResult[] = [];

    for (const name of entityNames) {
      // 直接实体查询 + 1 跳邻居
      const cypher = `
        MATCH (e:Entity)-[r:RELATES]-(neighbor:Entity)
        WHERE e.name = $name OR $name IN e.aliases
        RETURN e, r, neighbor
        LIMIT 20
      `;
      const rows = await neo4jClient.query(cypher, { name });

      for (const row of rows) {
        results.push({
          id: `graph-${row.e.id}-${row.neighbor.id}`,
          content: `${row.e.name} --[${row.r.type}]--> ${row.neighbor.name}`,
          source: "graph",
          score: row.r.weight ?? 0.5,
          metadata: {
            sourceEntity: row.e.name,
            targetEntity: row.neighbor.name,
            relationType: row.r.type,
          },
        });
      }
    }

    // 多实体比较查询：找路径
    if (entityNames.length >= 2 && plan.query_type === "comparative") {
      const pathCypher = `
        MATCH path = shortestPath(
          (a:Entity)-[*1..3]-(b:Entity)
        )
        WHERE (a.name = $source OR $source IN a.aliases)
          AND (b.name = $target OR $target IN b.aliases)
        RETURN path
        LIMIT 5
      `;
      const paths = await neo4jClient.query(pathCypher, {
        source: entityNames[0],
        target: entityNames[1],
      });

      for (const p of paths) {
        results.push({
          id: `graph-path-${Date.now()}`,
          content: `路径: ${JSON.stringify(p.path)}`,
          source: "graph",
          score: 0.8,
          metadata: { pathLength: p.path?.length ?? 0 },
        });
      }
    }

    return results;
  }

  /**
   * 向量语义检索
   */
  private async vectorRetrieve(
    query: string,
    entityNames: string[]
  ): Promise<FusedResult[]> {
    const queryEmbedding = await embeddingService.embed(query);

    const searchResults = await qdrantClient.search("document_chunks", {
      vector: queryEmbedding,
      limit: 20,
      score_threshold: 0.7,
      with_payload: true,
    });

    return searchResults.map((r) => ({
      id: `vector-${r.id}`,
      content: (r.payload as any)?.content ?? "",
      source: "vector" as const,
      score: r.score,
      metadata: {
        documentId: (r.payload as any)?.document_id,
        chunkIndex: (r.payload as any)?.chunk_index,
      },
    }));
  }

  /**
   * 全文关键词检索
   */
  private async fullTextRetrieve(query: string): Promise<FusedResult[]> {
    const results = await neo4jClient.query(
      `CALL db.index.fulltext.queryNodes("entity_fulltext", $query)
       YIELD node, score
       WHERE score > 0.3
       RETURN node, score
       ORDER BY score DESC
       LIMIT 20`,
      { query }
    );

    return results.map((r) => ({
      id: `fts-${r.node.id}`,
      content: `${r.node.name}: ${r.node.description}`,
      source: "fulltext" as const,
      score: r.score,
      metadata: { entityName: r.node.name, entityType: r.node.type },
    }));
  }

  /**
   * 阶段 3: RRF 融合
   */
  fuseResults(
    graphResults: FusedResult[],
    vectorResults: FusedResult[],
    fullTextResults: FusedResult[],
    k: number = 60
  ): FusedResult[] {
    const scoreMap = new Map<string, number>();
    const resultMap = new Map<string, FusedResult>();

    const allSets = [
      graphResults.map((r) => ({ ...r, score: r.score * 1.5 })), // 图谱结果加权
      vectorResults,
      fullTextResults,
    ];

    for (const results of allSets) {
      results.forEach((result, rank) => {
        const rrfScore = 1 / (k + rank + 1);
        scoreMap.set(result.id, (scoreMap.get(result.id) ?? 0) + rrfScore);
        if (!resultMap.has(result.id)) {
          resultMap.set(result.id, result);
        }
      });
    }

    return Array.from(scoreMap.entries())
      .map(([id, score]) => ({
        ...resultMap.get(id)!,
        fusedScore: score,
      }))
      .sort((a, b) => (b as any).fusedScore - (a as any).fusedScore)
      .slice(0, 15);
  }

  /**
   * 阶段 4: 上下文组装 + 流式生成
   */
  async generateAnswer(
    query: string,
    context: FusedResult[]
  ): Promise<ReadableStream> {
    const contextText = context
      .map((r, i) => `[${i + 1}] ${r.content} (来源: ${r.source}, 置信度: ${r.score.toFixed(2)})`)
      .join("\n");

    const result = streamText({
      model: openai("gpt-4o"),
      messages: [
        {
          role: "system",
          content: `你是一个知识问答助手。基于以下知识库内容回答问题。
回答要求：
1. 基于提供的内容回答，不要编造
2. 使用 [1][2] 标注引用来源
3. 如果信息不足，明确说明
4. 结构清晰，必要时分点说明`,
        },
        {
          role: "user",
          content: `问题: ${query}\n\n知识库内容：\n${contextText}`,
        },
      ],
      temperature: 0.1,
    });

    return result.toDataStreamResponse().body!;
  }

  /**
   * 完整查询流程
   */
  async query(question: string): Promise<{
    answer: ReadableStream;
    sources: Source[];
    queryPlan: QueryPlan;
    tokenUsage: { prompt: number; completion: number };
  }> {
    const plan = await this.parseQuery(question);
    const { graphResults, vectorResults, fullTextResults } = await this.retrieve(question, plan);
    const fused = this.fuseResults(graphResults, vectorResults, fullTextResults);

    const sources: Source[] = fused.slice(0, 6).map((r, i) => ({
      index: i + 1,
      content: r.content,
      source: r.source,
      score: r.score,
      metadata: r.metadata,
    }));

    const answer = await this.generateAnswer(question, fused);

    return {
      answer,
      sources,
      queryPlan: plan,
      tokenUsage: { prompt: 0, completion: 0 }, // TODO: 从 streamText 结果获取
    };
  }
}

export const ragPipeline = new RAGPipeline();
