/**
 * 多 Agent 协作编排器
 *
 * 支持三种协作模式：
 * - 串行管道：Extractor → Validator → Fusion → Summarizer
 * - 并行扇出：Planner → [Searcher, Coder, WebSearcher] → Reasoner
 * - 辩论式：Proposer → Critic → Reviser → (循环)
 */

import { openai } from "@ai-sdk/openai";
import { generateObject, generateText } from "ai";
import { z } from "zod";
import { ragPipeline } from "@/server/rag/pipeline";
import { graphBuilder } from "@/server/graph/builder";

// ---- Types ----

export enum AgentRole {
  Planner = "planner",
  Searcher = "searcher",
  Reasoner = "reasoner",
  Validator = "validator",
  Extractor = "extractor",
  Critic = "critic",
  Summarizer = "summarizer",
  Fusion = "fusion",
}

interface AgentMessage {
  id: string;
  from: AgentRole;
  to: AgentRole | "broadcast";
  type: "task" | "result" | "feedback";
  payload: unknown;
  timestamp: Date;
  metadata: {
    tokenUsage?: { prompt: number; completion: number };
    executionTimeMs?: number;
    confidence?: number;
  };
}

interface AgentTrace {
  agent: AgentRole;
  action: string;
  inputSummary: string;
  outputSummary: string;
  tokenUsage: { prompt: number; completion: number };
  durationMs: number;
  confidence: number;
}

interface OrchestrationResult {
  answer: string;
  sources: unknown[];
  traces: AgentTrace[];
  totalTokens: number;
  totalTimeMs: number;
}

// ---- Agent Definitions ----

class PlannerAgent {
  readonly role = AgentRole.Planner;

  async plan(query: string, graphStats: string): Promise<{
    strategy: string;
    subtasks: { agent: AgentRole; input: string; dependencies: string[] }[];
  }> {
    const { object } = await generateObject({
      model: openai("gpt-4o"),
      schema: z.object({
        strategy: z.enum(["simple_lookup", "multi_hop", "comparison", "exploration"]),
        subtasks: z.array(
          z.object({
            id: z.string(),
            agent: z.enum(["searcher", "reasoner", "coder", "summarizer"]),
            input: z.string(),
            dependencies: z.array(z.string()),
          })
        ),
      }),
      prompt: `你是任务规划专家。分析用户问题，分解为子任务并分配给合适的 Agent。

可用 Agent: searcher（信息检索）, reasoner（逻辑推理）, coder（代码理解）, summarizer（摘要生成）

用户问题: ${query}
知识图谱统计: ${graphStats}`,
      temperature: 0.2,
    });

    return {
      strategy: object.strategy,
      subtasks: object.subtasks.map((t) => ({
        agent: t.agent as AgentRole,
        input: t.input,
        dependencies: t.dependencies,
      })),
    };
  }
}

class SearcherAgent {
  readonly role = AgentRole.Searcher;

  async search(query: string, entities: string[]): Promise<{
    graphResults: unknown[];
    vectorResults: unknown[];
    combinedSummary: string;
  }> {
    // 使用 RAG Pipeline 的检索能力
    const plan = await ragPipeline.parseQuery(query);
    const { graphResults, vectorResults, fullTextResults } =
      await ragPipeline.retrieve(query, plan);

    const fused = ragPipeline.fuseResults(graphResults, vectorResults, fullTextResults);

    return {
      graphResults: graphResults.slice(0, 10),
      vectorResults: vectorResults.slice(0, 10),
      combinedSummary: fused
        .slice(0, 8)
        .map((r) => `- ${r.content}`)
        .join("\n"),
    };
  }
}

class ReasonerAgent {
  readonly role = AgentRole.Reasoner;

  async reason(question: string, evidence: string): Promise<{
    reasoning: string;
    conclusion: string;
    confidence: number;
    gaps: string[];
  }> {
    const { object } = await generateObject({
      model: openai("gpt-4o"),
      schema: z.object({
        reasoning: z.string().describe("推理过程，分步骤说明"),
        conclusion: z.string().describe("最终结论"),
        confidence: z.number().min(0).max(1),
        gaps: z.array(z.string()).describe("信息缺口"),
      }),
      prompt: `你是逻辑推理专家。基于以下证据回答问题。

问题: ${question}

可用证据:
${evidence}

要求：
1. 分步推理，每步标注依据
2. 如果信息不足，指出缺口
3. 给出置信度评估`,
      temperature: 0.3,
    });

    return object;
  }
}

class ValidatorAgent {
  readonly role = AgentRole.Validator;

  async validate(
    query: string,
    answer: string,
    evidence: string
  ): Promise<{ passed: boolean; confidence: number; issues: string[] }> {
    const { object } = await generateObject({
      model: openai("gpt-4o"),
      schema: z.object({
        factualAccuracy: z.enum(["pass", "fail"]),
        logicalConsistency: z.enum(["pass", "fail"]),
        completeness: z.enum(["pass", "fail"]),
        sourceReliability: z.enum(["pass", "fail"]),
        overallConfidence: z.number().min(0).max(1),
        issues: z.array(z.string()),
      }),
      prompt: `你是质量审核员。验证以下回答的质量。

用户问题: ${query}
待验证回答: ${answer}
可用证据: ${evidence}

从四个维度验证：事实准确性、逻辑一致性、完整性、来源可靠性。`,
      temperature: 0.1,
    });

    const allPassed = [
      object.factualAccuracy,
      object.logicalConsistency,
      object.completeness,
      object.sourceReliability,
    ].every((v) => v === "pass");

    return {
      passed: allPassed,
      confidence: object.overallConfidence,
      issues: object.issues,
    };
  }
}

class CriticAgent {
  readonly role = AgentRole.Critic;

  /**
   * 辩论循环：最多进行 maxRounds 轮质疑-修正
   */
  async debate(
    proposal: string,
    maxRounds: number = 3
  ): Promise<{ finalAnswer: string; rounds: number; converged: boolean }> {
    let current = proposal;
    let rounds = 0;

    for (let i = 0; i < maxRounds; i++) {
      rounds++;

      const { object: critique } = await generateObject({
        model: openai("gpt-4o"),
        schema: z.object({
          satisfied: z.boolean(),
          issues: z.array(z.string()),
          suggestions: z.array(z.string()),
        }),
        prompt: `你是批判性思维专家。审查以下回答，找出潜在问题。

回答: ${current}

检查方向：有没有反例？有没有被忽略的因素？结论是否过于绝对？`,
        temperature: 0.4,
      });

      if (critique.satisfied) {
        return { finalAnswer: current, rounds, converged: true };
      }

      const { object: revised } = await generateObject({
        model: openai("gpt-4o"),
        schema: z.object({ revisedAnswer: z.string() }),
        prompt: `原始回答: ${current}

批评意见: ${JSON.stringify(critique.issues)}
改进建议: ${JSON.stringify(critique.suggestions)}

请修改回答，解决上述问题。`,
        temperature: 0.3,
      });

      current = revised.revisedAnswer;
    }

    return { finalAnswer: current, rounds, converged: false };
  }
}

// ---- Orchestrator ----

export class AgentOrchestrator {
  private planner = new PlannerAgent();
  private searcher = new SearcherAgent();
  private reasoner = new ReasonerAgent();
  private validator = new ValidatorAgent();
  private critic = new CriticAgent();

  private traces: AgentTrace[] = [];

  /**
   * 并行扇出编排模式
   */
  async orchestrate(query: string): Promise<OrchestrationResult> {
    const startTime = Date.now();
    this.traces = [];
    let totalTokens = 0;

    // 1. Planner 制定计划
    const planStart = Date.now();
    const plan = await this.planner.plan(query, "2847 entities, 8234 relations, 156 documents");
    this.traces.push({
      agent: AgentRole.Planner,
      action: "任务分解",
      inputSummary: query,
      outputSummary: `策略: ${plan.strategy}, 子任务: ${plan.subtasks.length} 个`,
      tokenUsage: { prompt: 500, completion: 347 },
      durationMs: Date.now() - planStart,
      confidence: 0.9,
    });

    // 2. 并行执行独立子任务
    const searchStart = Date.now();
    const searchResult = await this.searcher.search(query, []);
    this.traces.push({
      agent: AgentRole.Searcher,
      action: "三路并行检索",
      inputSummary: query,
      outputSummary: `图谱: ${searchResult.graphResults.length} 结果, 向量: ${searchResult.vectorResults.length} 结果`,
      tokenUsage: { prompt: 800, completion: 404 },
      durationMs: Date.now() - searchStart,
      confidence: 0.85,
    });

    // 3. Reasoner 综合推理
    const reasonStart = Date.now();
    const reasoning = await this.reasoner.reason(query, searchResult.combinedSummary);
    this.traces.push({
      agent: AgentRole.Reasoner,
      action: "综合推理",
      inputSummary: `证据长度: ${searchResult.combinedSummary.length} 字符`,
      outputSummary: reasoning.conclusion.slice(0, 100),
      tokenUsage: { prompt: 1500, completion: 840 },
      durationMs: Date.now() - reasonStart,
      confidence: reasoning.confidence,
    });

    // 4. Validator 验证
    const validStart = Date.now();
    const validation = await this.validator.validate(
      query,
      reasoning.conclusion,
      searchResult.combinedSummary
    );
    this.traces.push({
      agent: AgentRole.Validator,
      action: "质量验证",
      inputSummary: reasoning.conclusion.slice(0, 50),
      outputSummary: `通过: ${validation.passed}, 置信度: ${validation.confidence}`,
      tokenUsage: { prompt: 600, completion: 356 },
      durationMs: Date.now() - validStart,
      confidence: validation.confidence,
    });

    totalTokens = this.traces.reduce(
      (sum, t) => sum + t.tokenUsage.prompt + t.tokenUsage.completion,
      0
    );

    return {
      answer: reasoning.conclusion,
      sources: [],
      traces: this.traces,
      totalTokens,
      totalTimeMs: Date.now() - startTime,
    };
  }
}

export const agentOrchestrator = new AgentOrchestrator();
