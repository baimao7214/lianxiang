/**
 * 知识图谱核心类型定义
 */

export type EntityType =
  | "Person"
  | "Organization"
  | "Technology"
  | "Concept"
  | "CodeModule"
  | "APIEndpoint"
  | "Database"
  | "Framework";

export type RelationType =
  | "USES"
  | "PART_OF"
  | "DEPENDS_ON"
  | "CREATES"
  | "IMPLEMENTS"
  | "EXTENDS"
  | "CONTRASTS"
  | "MIGRATES_TO"
  | "AUTHORED_BY"
  | "BELONGS_TO";

export interface GraphNode {
  id: string;
  name: string;
  type: EntityType;
  description: string;
  aliases: string[];
  confidence: number;
  sourceDocIds: string[];
  createdAt: Date;
  updatedAt: Date;
}

export interface GraphEdge {
  id: string;
  type: RelationType;
  sourceId: string;
  targetId: string;
  weight: number;
  evidence: string[];
  confidence: number;
  createdAt: Date;
}

export interface SubGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface GraphStats {
  entityCount: number;
  relationCount: number;
  typeDistribution: Record<EntityType, number>;
  avgConnections: number;
}
