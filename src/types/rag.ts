/**
 * RAG 管道类型定义
 */

export type QueryType =
  | "factual"
  | "comparative"
  | "causal"
  | "procedural"
  | "exploratory"
  | "aggregative";

export type RetrievalStrategy =
  | "graph_only"
  | "vector_only"
  | "hybrid"
  | "agent_multi";

export interface QueryPlan {
  query_type: QueryType;
  entities: {
    name: string;
    type: string;
    role: "subject" | "object" | "context";
  }[];
  intent: string;
  sub_queries: string[];
  strategy: RetrievalStrategy;
}

export interface FusedResult {
  id: string;
  content: string;
  source: "graph" | "vector" | "fulltext";
  score: number;
  metadata: Record<string, unknown>;
  fusedScore?: number;
}

export interface Source {
  index: number;
  content: string;
  source: string;
  score: number;
  metadata: Record<string, unknown>;
}
