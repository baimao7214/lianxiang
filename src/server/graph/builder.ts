/**
 * 知识图谱构建引擎
 *
 * 负责从非结构化文本中提取实体和关系，
 * 通过三阶段抽取策略（宽抽取 → 精提炼 → 关系抽取）
 * 构建结构化的知识图谱。
 */

import { openai } from "@ai-sdk/openai";
import { generateObject } from "ai";
import { z } from "zod";
import { neo4jClient } from "@/server/db/neo4j";
import { qdrantClient } from "@/server/db/qdrant";
import { embeddingService } from "@/lib/llm/embeddings";
import type { GraphNode, GraphEdge, EntityType, RelationType } from "@/types/graph";

// ---- Schemas ----

const ExtractedEntitySchema = z.object({
  name: z.string(),
  type: z.enum([
    "Person",
    "Organization",
    "Technology",
    "Concept",
    "CodeModule",
    "APIEndpoint",
    "Database",
    "Framework",
  ]),
  description: z.string(),
  aliases: z.array(z.string()).default([]),
  evidence: z.string(),
});

const ExtractedRelationSchema = z.object({
  source: z.string(),
  target: z.string(),
  type: z.enum([
    "USES",
    "PART_OF",
    "DEPENDS_ON",
    "CREATES",
    "IMPLEMENTS",
    "EXTENDS",
    "CONTRASTS",
    "MIGRATES_TO",
    "AUTHORED_BY",
    "BELONGS_TO",
  ]),
  evidence: z.string(),
  weight: z.number().min(0).max(1),
  bidirectional: z.boolean().default(false),
});

const ExtractionResultSchema = z.object({
  entities: z.array(ExtractedEntitySchema),
  relations: z.array(ExtractedRelationSchema),
});

// ---- Prompts ----

const RECALL_EXTRACTION_PROMPT = `你是一个专业的知识图谱构建助手。请从以下文本中提取所有可能的实体。

实体类型包括：
- Person（人物）、Organization（组织）、Technology（技术）
- Concept（概念）、CodeModule（代码模块）、APIEndpoint（API 端点）
- Database（数据库）、Framework（框架）

要求：
1. 宁多勿少，不要遗漏任何实体
2. 保留实体的原始名称
3. 为每个实体提供简短描述
4. 标注实体在原文中的证据片段`;

const PRECISION_REFINE_PROMPT = `你是知识图谱质量审核员。请验证以下实体列表，去除过于泛化或无明确指代的实体。

应该去除的：过于泛化的词（如"系统"、"方法"）、临时性描述词、重复实体。
保留置信度评分（0-1）。`;

const RELATION_EXTRACTION_PROMPT = `你是知识图谱关系抽取专家。基于已验证的实体和原始文本，抽取实体之间的关系。

关系类型：USES | PART_OF | DEPENDS_ON | CREATES | IMPLEMENTS | EXTENDS | CONTRASTS | MIGRATES_TO | AUTHORED_BY | BELONGS_TO

要求：关系必须有文本证据支撑，不要臆造关系。`;

// ---- Builder Class ----

export class GraphBuilder {
  /**
   * 阶段 1: 宽抽取 — 最大化召回率
   */
  async recallExtraction(chunk: string): Promise<z.infer<typeof ExtractedEntitySchema>[]> {
    const { object } = await generateObject({
      model: openai("gpt-4o"),
      schema: z.object({ entities: z.array(ExtractedEntitySchema) }),
      prompt: `${RECALL_EXTRACTION_PROMPT}\n\n文本内容：\n${chunk}`,
      temperature: 0.3,
    });
    return object.entities;
  }

  /**
   * 阶段 2: 精提炼 — 去除噪声实体
   */
  async precisionRefine(
    chunk: string,
    entities: z.infer<typeof ExtractedEntitySchema>[]
  ): Promise<{ entity: z.infer<typeof ExtractedEntitySchema>; keep: boolean; confidence: number }[]> {
    const { object } = await generateObject({
      model: openai("gpt-4o"),
      schema: z.object({
        results: z.array(
          z.object({
            name: z.string(),
            keep: z.boolean(),
            confidence: z.number(),
            reason: z.string(),
          })
        ),
      }),
      prompt: `${PRECISION_REFINE_PROMPT}\n\n原始文本：\n${chunk}\n\n实体列表：\n${JSON.stringify(entities, null, 2)}`,
      temperature: 0.1,
    });

    return entities.map((entity) => {
      const verdict = object.results.find((r) => r.name === entity.name);
      return {
        entity,
        keep: verdict?.keep ?? false,
        confidence: verdict?.confidence ?? 0,
      };
    });
  }

  /**
   * 阶段 3: 关系抽取
   */
  async relationExtraction(
    chunk: string,
    entities: z.infer<typeof ExtractedEntitySchema>[]
  ): Promise<z.infer<typeof ExtractedRelationSchema>[]> {
    const { object } = await generateObject({
      model: openai("gpt-4o"),
      schema: z.object({ relations: z.array(ExtractedRelationSchema) }),
      prompt: `${RELATION_EXTRACTION_PROMPT}\n\n原始文本：\n${chunk}\n\n已验证实体：\n${JSON.stringify(entities, null, 2)}`,
      temperature: 0.2,
    });
    return object.relations;
  }

  /**
   * 完整构建管道：三阶段抽取 → 消歧 → 写入图谱
   */
  async buildFromChunk(chunk: string, documentId: string): Promise<{
    entitiesCreated: number;
    entitiesMerged: number;
    relationsCreated: number;
  }> {
    // 三阶段抽取
    const rawEntities = await this.recallExtraction(chunk);
    const refinedEntities = await this.precisionRefine(chunk, rawEntities);
    const validEntities = refinedEntities
      .filter((r) => r.keep && r.confidence >= 0.7)
      .map((r) => r.entity);

    const relations = await this.relationExtraction(chunk, validEntities);

    // 实体消歧与融合
    let entitiesCreated = 0;
    let entitiesMerged = 0;

    for (const entity of validEntities) {
      const existing = await this.findSimilarEntity(entity);
      if (existing) {
        await this.mergeEntity(existing, entity, documentId);
        entitiesMerged++;
      } else {
        await this.createEntity(entity, documentId);
        entitiesCreated++;
      }
    }

    // 写入关系
    let relationsCreated = 0;
    for (const rel of relations) {
      await this.createRelation(rel);
      relationsCreated++;
    }

    return { entitiesCreated, entitiesMerged, relationsCreated };
  }

  // ---- Graph Operations ----

  private async findSimilarEntity(
    entity: z.infer<typeof ExtractedEntitySchema>
  ): Promise<GraphNode | null> {
    // 精确名称匹配
    const exactMatch = await neo4jClient.query<GraphNode>(
      `MATCH (e:Entity {name: $name}) RETURN e LIMIT 1`,
      { name: entity.name }
    );
    if (exactMatch.length > 0) return exactMatch[0];

    // 别名匹配
    const aliasMatch = await neo4jClient.query<GraphNode>(
      `MATCH (e:Entity) WHERE $name IN e.aliases RETURN e LIMIT 1`,
      { name: entity.name }
    );
    if (aliasMatch.length > 0) return aliasMatch[0];

    // 向量相似度匹配（用于实体消歧）
    const embedding = await embeddingService.embed(entity.description);
    const vectorMatches = await qdrantClient.search("entity_descriptions", {
      vector: embedding,
      limit: 1,
      score_threshold: 0.92,
    });

    if (vectorMatches.length > 0 && vectorMatches[0].score > 0.92) {
      const matchId = vectorMatches[0].id as string;
      const nodeById = await neo4jClient.query<GraphNode>(
        `MATCH (e:Entity {id: $id}) RETURN e`,
        { id: matchId }
      );
      if (nodeById.length > 0) return nodeById[0];
    }

    return null;
  }

  private async createEntity(
    entity: z.infer<typeof ExtractedEntitySchema>,
    documentId: string
  ): Promise<void> {
    const id = crypto.randomUUID();
    const embedding = await embeddingService.embed(entity.description);

    await neo4jClient.query(
      `CREATE (e:Entity {
        id: $id, name: $name, type: $type, description: $description,
        aliases: $aliases, confidence: $confidence,
        source_doc_ids: $source_doc_ids,
        created_at: datetime(), updated_at: datetime()
      })`,
      {
        id,
        name: entity.name,
        type: entity.type,
        description: entity.description,
        aliases: entity.aliases,
        confidence: 1.0,
        source_doc_ids: [documentId],
      }
    );

    await qdrantClient.upsert("entity_descriptions", {
      points: [
        {
          id,
          vector: embedding,
          payload: {
            name: entity.name,
            type: entity.type,
            description: entity.description,
          },
        },
      ],
    });
  }

  private async mergeEntity(
    existing: GraphNode,
    incoming: z.infer<typeof ExtractedEntitySchema>,
    documentId: string
  ): Promise<void> {
    const mergedAliases = [
      ...new Set([
        ...((existing as any).aliases ?? []),
        ...incoming.aliases,
        existing.name !== incoming.name ? existing.name : null,
      ].filter(Boolean)),
    ];

    await neo4jClient.query(
      `MATCH (e:Entity {id: $id})
       SET e.aliases = $aliases,
           e.source_doc_ids = e.source_doc_ids + $docId,
           e.updated_at = datetime()`,
      {
        id: existing.id,
        aliases: mergedAliases,
        docId: documentId,
      }
    );
  }

  private async createRelation(
    rel: z.infer<typeof ExtractedRelationSchema>
  ): Promise<void> {
    await neo4jClient.query(
      `MATCH (a:Entity {name: $source})
       MATCH (b:Entity {name: $target})
       MERGE (a)-[r:RELATES {type: $type}]->(b)
       ON CREATE SET r.weight = $weight, r.evidence = [$evidence], r.created_at = datetime()
       ON MATCH SET r.evidence = r.evidence + $evidence, r.weight = (r.weight + $weight) / 2`,
      {
        source: rel.source,
        target: rel.target,
        type: rel.type,
        weight: rel.weight,
        evidence: rel.evidence,
      }
    );
  }
}

export const graphBuilder = new GraphBuilder();
