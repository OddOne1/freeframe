# Local AI for transcripts

Two things, both on your own server. No transcript leaves it.

- **Search by meaning.** SocialSnippet search also shows passages and clips that
  mean something close to the query, in any language, below the keyword hits.
- **Clip picking.** A language model reads the candidate clips of a file and
  suggests the ones that fit the project's "clip directions". Its picks are
  added beside the keyword suggestions, so the same moment can appear twice,
  once from each. It is off per project until the owner turns it on in the
  SocialSnippet settings.

In projects with SocialSnippet on, a second list under the results, "Other
project files", finds passages in the transcripts of files outside SocialSnippet,
by exact words and by meaning. A result opens the file at that moment. The exact
words work without the AI.

## Switching it on

In `.env.prod`:

```
AI_ENABLED=true
COMPOSE_PROFILES=ai
```

then `docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build`.
The first start downloads about 3.5 GB of models from Hugging Face. After that
`AI_OFFLINE=true` stops the servers contacting it. See `.env.example` for CPU
and memory settings.

Files transcribed earlier are indexed by themselves, a few at a time. Owners can
see how far it has got at `GET /projects/{id}/snippet/ai`.

## What runs

| Service | What it does |
| --- | --- |
| `ai_embed` | llama.cpp with Qwen3-Embedding-0.6B (Apache 2.0) |
| `ai_llm` | llama.cpp with Qwen3.5-4B (Apache 2.0) |
| `ai_worker` | indexes and judges whatever changed, once a minute |

Vectors are stored as bytes in Postgres and compared with numpy, so the
database image does not change.

## Measured

On 4 CPU threads, no GPU, with short made-up English and German passages. Real
transcripts have not been tried.

- Search: the best hit was the right passage for 11 of 11 queries. At the cut-off
  of 0.40, 11 of 13 relevant passages showed, along with 7 unrelated ones, and
  nothing showed for four off-topic queries.
- Clip picking: 12 to 20 seconds per candidate. A long file has up to 60
  candidates, so it can take about 20 minutes. Stories and opinions scored 9 of
  10, small talk and logistics 0 to 2.
- Memory: about 2 GB for `ai_embed` and 6 GB for `ai_llm`.
- Titles came out in the wrong language until the prompt named it.

## Tools considered

Fit is a judgement from 1 to 10 for this app. Only the chosen ones were run.

| Tool | Licence | Fit | Why |
| --- | --- | --- | --- |
| llama.cpp | MIT | 9 | Runs on CPU, small, forces JSON answers. Chosen. |
| Ollama | MIT | 7 | Easier model handling, one more layer. |
| Hugging Face TEI | Apache 2.0 | 6 | Embeddings only. |
| LocalAI | MIT | 6 | Broader than needed. |
| vLLM | Apache 2.0 | 3 | Built for GPUs. |
| Qwen3-Embedding-0.6B | Apache 2.0 | 9 | Small, multilingual. Chosen. |
| BGE-M3 | MIT | 8 | Good alternative, larger. |
| multilingual-e5 | MIT | 7 | Older. |
| EmbeddingGemma | Gemma terms | 2 | Licence is not open source. |
| Qwen3.5-4B | Apache 2.0 | 8 | Fits in memory on CPU. Chosen. |
| Gemma 4 E4B | Apache 2.0 | 7 | Worth comparing on real transcripts. |
| numpy over Postgres | BSD | 8 | Enough at this size. Chosen. |
| pgvector | PostgreSQL | 7 | Needs another database image. |
| Qdrant | Apache 2.0 | 5 | Another service to run. |
| OpenShorts | MIT core | 4 | A separate app; its default model is a cloud one. |
| FunClip | MIT | 3 | Built for Mandarin first. |
| Clips Kitty | AGPL 3.0 | 3 | A Windows desktop app. |
| SupoClip | noncommercial | 1 | Licence is not open source. |

None of the ready-made clippers can use FreeFrame's transcripts, speakers and
permissions without being rebuilt around them.
