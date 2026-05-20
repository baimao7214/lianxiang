# LianXiang

Something I've been hacking on — a knowledge graph system that reads your docs, figures out how everything connects, and lets you ask questions against that structure instead of just keyword matching.

The basic idea: most RAG systems treat documents as bags of text chunks. You ask a question, they find similar chunks, stuff them into a prompt, and hope the LLM figures it out. It works okay for simple stuff, but the moment you ask something that requires understanding *relationships* — "how does X compare to Y", "what depends on Z", "why did we choose A over B" — it falls apart because the chunks don't carry structural context.

LianXiang builds an actual graph. Entities become nodes, relationships become edges, and queries traverse that graph to find connected knowledge. Still early days, but the results are promising.

---

## How it works

The pipeline has three main stages:

**1. Ingest** — Feed it Markdown files, web pages, or whatever. It chunks the content, then runs each chunk through a 3-stage LLM extraction process: first pass catches everything (high recall), second pass filters out noise (high precision), third pass extracts relationships between the verified entities. Entities get deduplicated across documents — if "React" appears in 5 different docs, it's one node with all the connections merged.

**2. Query** — Ask a question in natural language. A lightweight LLM figures out what kind of question it is and what entities are involved. Then three retrieval strategies run in parallel: graph traversal (follow edges from the mentioned entities), vector search (semantic similarity), and full-text search (keyword matching). Results get fused using Reciprocal Rank Fusion, with a 1.5x boost for graph results since structural relationships are usually more valuable than surface-level text similarity.

**3. Reason** — For complex questions, multiple agents collaborate. A Planner breaks the question into sub-tasks, Searcher agents run the retrieval, a Reasoner synthesizes the evidence, and a Validator checks for hallucinations. There's also a debate mode where a Critic agent tries to find flaws in the reasoning and a Reviser patches them — loops up to 3 times until the Critic gives up or gets convinced.

---

## The graph extraction pipeline

This is the part I spent the most time on. Getting good entity extraction from LLMs is harder than it looks.

```typescript
// Three passes, each with a different job
const rawEntities = await recallExtraction(chunk);      // temperature 0.3, catch everything
const refined = await precisionRefine(chunk, rawEntities); // temperature 0.1, filter noise
const relations = await relationExtraction(chunk, refined); // temperature 0.2, build triples
```

The recall pass deliberately over-extracts. You'd be surprised how often LLMs miss obvious entities if you ask them to "only extract important ones" — turns out "important" is subjective and the LLM's judgment isn't always aligned with what matters for your use case. So we cast a wide net first, then tighten.

Entity disambiguation was tricky. "React", "React.js", "ReactJS", and sometimes just "React" in a different context (like "react to this event") all need different handling. The system does exact name matching first, then alias matching, then vector similarity on entity descriptions, and finally asks the LLM to verify ambiguous cases. Similarity threshold is set to 0.92 — anything below that gets treated as a new entity.

---

## The RAG pipeline

```
User question
    ↓
Query Understanding (gpt-4o-mini, ~500 tokens)
    ↓  extracts: entities, intent, query type, strategy
    ↓
┌───────────────┬───────────────┬───────────────┐
│  Graph Search  │ Vector Search │ Full-text     │
│  (Neo4j Cypher)│ (Qdrant ANN)  │ (PostgreSQL)  │
└───────┬───────┴───────┬───────┴───────┬───────┘
        └───────────────┼───────────────┘
                        ↓
              RRF Fusion (graph 1.5x boost)
                        ↓
              Context Assembly (token budget: 8000)
                        ↓
              Stream Generation (gpt-4o)
```

The graph search is what makes this different. When you ask "React vs Vue state management", the system doesn't just find text chunks that mention both — it actually traverses the graph: `React → USES → Redux`, `Vue → USES → Pinia`, then looks for `CONTRASTS` or `DEPENDS_ON` edges between those state management libraries. That structural context gets injected into the prompt alongside the raw text, and the LLM has a much better foundation to work from.

Token cost is real though. Each chunk extraction runs 3 LLM calls, and entity disambiguation adds more. For a 100-page document, initial ingestion runs about $15-25 in API costs. Queries are cheaper — $0.02-0.05 each. The multi-agent pipeline for complex questions adds another $0.05-0.10 per question. It's not cheap, but the quality difference is noticeable.

---

## Multi-agent system

For simple factual questions ("what is React?"), a single RAG call works fine. But for complex ones ("compare the state management approaches of React and Vue, considering their ecosystem maturity and TypeScript support"), I wanted something more robust.

The orchestrator decomposes the question, assigns sub-tasks to specialized agents, and manages the flow:

- **Planner** (gpt-4o, temp 0.2) — Analyzes the question, decides strategy, creates sub-tasks
- **Searcher** (gpt-4o-mini, temp 0.1) — Runs the 3-way retrieval
- **Reasoner** (gpt-4o, temp 0.3) — Synthesizes evidence into a structured answer
- **Validator** (gpt-4o, temp 0.1) — Checks factual accuracy, logical consistency, completeness
- **Critic** (gpt-4o, temp 0.4) — Tries to find counter-arguments or gaps

Each agent runs with different temperature settings — lower for tasks that need precision (validation), higher for tasks that benefit from creativity (reasoning). The debate loop between Critic and Reviser is probably overkill for most questions, but it's fun to watch and occasionally catches real issues.

---

## Tech stuff

| Component | Choice | Notes |
|-----------|--------|-------|
| Framework | Next.js 15 | App Router, React Server Components, Turbopack |
| Graph DB | Neo4j 5 | Cypher queries, APOC procedures, GDS for clustering |
| Vector DB | Qdrant | Fast, good filtering, easy to self-host |
| Relational DB | PostgreSQL 16 | Metadata, full-text search with zhparser |
| Task queue | BullMQ | Async ingestion with retry and backoff |
| AI | Vercel AI SDK + OpenAI | Streaming, structured output, tool use |
| 3D Viz | Three.js + R3F | Instanced rendering for large graphs |
| State | Zustand | Lightweight, no boilerplate |
| API | tRPC | End-to-end types, no codegen step |

---

## Running it

```bash
git clone https://github.com/baimao7214/lianxiang.git
cd lianxiang
pnpm install

# Start Neo4j, Qdrant, PostgreSQL, Redis
docker compose up -d

# Copy and edit environment config
cp .env.example .env.local
# Add your OPENAI_API_KEY

# Start dev server
pnpm dev
```

The `demo.html` file is a standalone interactive demo you can open directly in a browser — no build step needed. It shows the full UI with mock data: dashboard, graph explorer, chat interface, and agent trace visualization.

---

## What's done

- Document parsing and chunking (Markdown, web pages)
- 3-stage entity extraction with disambiguation
- Knowledge graph construction and querying
- Graph-augmented RAG pipeline
- Multi-agent orchestration with debate mode
- Interactive graph visualization (Canvas prototype)
- Full demo UI

## What I'm working on

- PDF and DOCX parsing
- Git repository ingestion (code understanding)
- Upgrading the graph viz to Three.js with GPU instancing
- Incremental graph updates (only re-process what changed)
- Real-time agent status streaming via WebSocket
- Production deployment setup

---

## License

MIT — do whatever you want with it.
