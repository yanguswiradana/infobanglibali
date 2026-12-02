# WEB-04 Search, index and discovery

Decision: Hybrid Intelligent Search approved by project user 2026-12-02; client sign-off pending.

P0: PostgreSQL full-text search and pg_trgm behind a search adapter; title/body search, autocomplete, typo tolerance, safe highlights, suggestions, category/region/date filters, relevance and chronological ordering, paginated news index. Published-only access, parameterized queries, escaped output, rate limits, bounded queries, cache invalidation, privacy-limited logs and abuse-resistant popularity metrics. Discovery uses latest, popular, trending, editorial picks and category/region/tag relevance without reader accounts. P1 synonyms, semantic ranking and trending searches; P2 grounded AI assistant. Indonesian/Balinese relevance corpus, ranking weights, extension availability and load profile require validation; proposed p95 API target <=300ms under agreed load, not benchmarked. No implementation or tests yet.
