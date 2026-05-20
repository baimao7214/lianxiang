# LianXiang

> A knowledge graph engine that actually understands relationships, not just keywords.

I got tired of traditional RAG systems that treat knowledge as flat text chunks. You ask "how does React's state management compare to Vue's?" and you get back a bunch of loosely related paragraphs with no structure. LianXiang builds an actual knowledge graph from your documents, then uses that graph structure to reason about relationships — not just find similar text.

**Status:** Actively building. Core pipeline works end-to-end. UI is functional but rough. Lots of optimization ahead.

---

## What it does

**Feed it documents** → It extracts entities and relationships using a 3-stage LLM pipeline, builds a knowledge graph in Neo4j, and indexes everything in a vector database.

**Ask it questions** → Instead of just similarity search, it traverses the knowledge graph to find structural relationships, combines that with vector search and full-text search, then uses multiple AI agents to reason about the answer.

**See your knowledge** → Interactive 3D visualization of the knowledge graph. Click on "React" and see all its relationships — what it uses, what it's part of, what it contrasts with — rendered as a navigable graph.

---

## The interesting parts

### 3-Stage Entity Extraction

Most entity extraction just throws a prompt at GPT and hopes for the best. We do three passes:

```
Stage 1 (High Recall)  → "Extract EVERYTHING that might be an entity"
Stage 2 (High Precision) → "Now tell me which of these are actually real entities"
Stage 3 (Relations)     → "Given these verified entities, what are the relationships?"
```

This costs more tokens (obviously), but the accuracy is noticeably better. Entity disambiguation handles cases where "React", "React.js", and "ReactJS" should all point to the same node.

### Graph-Augmented RAG

Regular RAG: `question → vector search → stuff into prompt → LLM generates`

LianXiang RAG: `question → query understanding → 3-way parallel retrieval (graph + vector + full-text) → RRF fusion → reranking → context assembly → LLM generates`

The graph traversal part is the key difference. When you ask about "React vs Vue state management", the system finds the actual graph paths: `React → USES → Redux`, `Vue → USES → Pinia`, then `Redux → CONTRASTS → Pinia`. That structural context makes the answer way more grounded than text similarity alone.

### Multi-Agent Orchestration

Complex questions don't go to a single LLM call. They get decomposed by a Planner agent, searched by parallel Searcher agents, reasoned about by a Reasoner agent, and validated by a Validator agent. Each agent has a different role, temperature setting, and model choice.

There's also a debate mode — a Critic agent tries to poke holes in the reasoning, and a Reviser fixes them. Loops up to 3 times until the Critic is satisfied (or we hit the limit and just go with what we have).

---

## Tech stack

| Layer | Tech | Why |
|-------|------|-----|
| Frontend | Next.js 15 + React 19 | Server components, streaming SSR |
| 3D Viz | Three.js + React Three Fiber | GPU instanced rendering for 10k+ nodes |
| API | tRPC + Zod | End-to-end type safety, no codegen |
| AI | Vercel AI SDK + LangChain | Streaming, tool use, structured output |
| Graph DB | Neo4j | Native graph traversal, Cypher queries |
| Vector DB | Qdrant | Fast ANN search, filtering support |
| Relational DB | PostgreSQL | Metadata, user data, audit logs |
| Task Queue | BullMQ + Redis | Async ingestion, retry logic |

---

## Project structure

```
src/
├── app/                    # Next.js App Router
│   ├── layout.tsx          # Root layout
│   └── globals.css         # Tailwind + theme vars
├── server/
│   ├── graph/
│   │   └── builder.ts      # 3-stage entity extraction & graph construction
│   ├── rag/
│   │   └── pipeline.ts     # Graph-augmented RAG query pipeline
│   ├── agents/
│   │   └── orchestrator.ts # Multi-agent planning, search, reasoning, validation
│   ├── ingestion/
│   │   └── parser.ts       # Document parsing, chunking, embedding pipeline
│   └── db/
│       ├── neo4j.ts        # Neo4j client with batch operations
│       └── qdrant.ts       # Qdrant vector DB client
├── lib/
│   └── llm/
│       └── embeddings.ts   # Embedding service with caching & batch support
└── types/
    ├── graph.ts            # Knowledge graph types
    ├── rag.ts              # RAG pipeline types
    └── ingestion.ts        # Data ingestion types
```

---

## Getting started

### Prerequisites

- Node.js >= 20
- pnpm >= 9
- Docker (for Neo4j, Qdrant, PostgreSQL, Redis)

### Quick start

```bash
git clone https://github.com/baimao7214/lianxiang.git
cd lianxiang
pnpm install

# Start the databases
docker compose up -d

# Set up environment
cp .env.example .env.local
# Edit .env.local with your OpenAI API key

# Run the dev server
pnpm dev
```

Open `http://localhost:3000`.

### Ingest your first document

```bash
# From the CLI
pnpm ingest --source ./my-docs --type directory

# Or via the web UI (coming soon)
```

---

## How the graph building works (simplified)

```typescript
// Every document goes through this pipeline
const result = await ingestionPipeline.ingest(source, sourceType);

// Which internally does:
// 1. Parse → Unified Document Model
// 2. Chunk → HybridChunker (structural + sliding window)
// 3. Embed → batch embedding via OpenAI
// 4. For each chunk:
//    a. Recall extraction (high temperature, catch everything)
//    b. Precision refinement (low temperature, filter noise)
//    c. Relation extraction (build triples)
//    d. Entity disambiguation (vector similarity + LLM verification)
//    e. Graph write (MERGE into Neo4j)
```

The `GraphBuilder` class in `src/server/graph/builder.ts` handles the LLM extraction pipeline. The `IngestionPipeline` in `src/server/ingestion/parser.ts` orchestrates the full flow.

---

## How queries work (simplified)

```typescript
const { answer, sources, queryPlan } = await ragPipeline.query("How does React handle state?");

// Internally:
// 1. QueryParser (gpt-4o-mini) → extracts entities, intent, strategy
// 2. Three-way parallel retrieval:
//    - Graph: Cypher queries for entity neighborhoods & paths
//    - Vector: Qdrant semantic search
//    - Full-text: PostgreSQL tsvector search
// 3. RRF fusion with graph boost (1.5x weight for graph results)
// 4. Context assembly → prioritized by token budget
// 5. Stream generation via gpt-4o
```

---

## Token consumption

Let's be real about costs. This system uses a lot of tokens by design:

| Operation | Tokens per call | Frequency |
|-----------|----------------|-----------|
| Entity extraction (per chunk) | ~3,000 in + 1,500 out | Every document chunk |
| Query understanding | ~500 in + 300 out | Every question |
| Reasoning agent | ~2,000 in + 1,000 out | Complex questions |
| Validation agent | ~1,000 in + 500 out | Complex questions |
| Debate rounds | ~3,000 in + 1,500 out per round | When Critic isn't satisfied |

For a 100-page document: roughly $15-25 in API costs for the initial ingestion. Running queries is cheaper — about $0.02-0.05 per question depending on complexity.

---

## What's working

- [x] Document parsing (Markdown, web pages)
- [x] 3-stage entity extraction with disambiguation
- [x] Knowledge graph construction in Neo4j
- [x] Vector indexing in Qdrant
- [x] Graph-augmented RAG pipeline
- [x] Multi-agent orchestration (Planner → Searcher → Reasoner → Validator)
- [x] Debate mode (Critic ↔ Reviser loop)
- [x] Interactive 3D graph visualization (Canvas-based prototype)
- [x] Demo UI with dashboard, chat, graph explorer, and agent trace views

## What's next

- [ ] PDF parsing with OCR support
- [ ] Git repository ingestion (AST analysis)
- [ ] Three.js GPU-instanced rendering (replacing Canvas prototype)
- [ ] Incremental graph updates (detect what changed, only rebuild affected subgraph)
- [ ] WebSocket real-time agent status streaming
- [ ] User auth and multi-tenant knowledge bases
- [ ] Performance benchmarks (current: ~3s first token, target: <2s)
- [ ] Production deployment (Docker + Vercel)

---

## Demo

Open `demo.html` in your browser for a full interactive demo of the UI. It includes:

- **Dashboard** with real-time graph preview and activity feed
- **Knowledge Graph explorer** with interactive node selection and relationship display
- **RAG Chat** with inline agent execution traces and source citations
- **Data Sources** management with ingestion status tracking
- **Agent System** overview showing all 8 agents and their collaboration timeline

The demo uses mock data but demonstrates the actual UI/UX design that the real system produces.

---

## License

MIT
