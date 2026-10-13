# Phase 6 agent log

Agents run as `omp` (model `deepseek/deepseek-v4.1-flash`, `--thinking max`) inside herdr worktrees
(`~/.herdr/worktrees/design-tools/<branch-slug>`, created with `herdr worktree create --base main`). Each worktree
symlinked `catalog/corpus` to the main checkout. An agent is closed once its branch is merged: the corpus symlink is
removed, then `herdr worktree remove --workspace <id>` ends the agent and deletes the worktree. The branch is kept.

| agent | brief | branch @ tip | outcome | merged | closed |
| --- | --- | --- | --- | --- | --- |
| s01 | 01 sitemaps | `phase6/sitemaps` @ 1a1d40a | 784 domains, 3.17 M URLs | 2026-10-07 (fast-forward) | 2026-10-07 |
| p02 | 02 patterns + adapter + guesser | `phase6/patterns` @ 24f2f68 | 8 hand + 60 auto patterns, 19,152 sitemap items; one fix round (non-UI auto patterns → skip, guesser rules) | 2026-10-07 (f3e0cd4) | 2026-10-07 |
| r051 | 05 review queue 1–28 | `phase6/review-r1` @ 84e5fa0 | 4 patterns, 24 skips | 2026-10-07 | 2026-10-07 |
| r056 | 05 review queue 141–168 | `phase6/review-r6` @ 6027eb3 | 5 patterns, 23 skips | 2026-10-07 | 2026-10-07 |
| r054 | 05 review queue 85–112 | `phase6/review-r4` @ 404430a | 3 patterns, 25 skips | 2026-10-07 | 2026-10-07 |
| r055 | 05 review queue 113–140 | `phase6/review-r5` @ 4f77864 | 3 patterns, 25 skips | 2026-10-07 | 2026-10-07 |
| h05a | 05 hand sites (14) | `phase6/review-hand-a` @ 7cb9db7 | 6 patterns, 8 skips | 2026-10-07 | 2026-10-07 |
| h05b | 05 hand sites (14) | `phase6/review-hand-b` @ a80ffcb | 8 patterns, 6 skips | 2026-10-07 | 2026-10-07 |
| r052 | 05 review queue 29–56 | `phase6/review-r2` @ 4f5f3b5 | 4 patterns, 24 skips | 2026-10-07 | 2026-10-07 |
| r053 | 05 review queue 57–84 | `phase6/review-r3` @ 9a89143 | 3 patterns, 25 skips | 2026-10-07 | 2026-10-07 |
| l04 | 04 list_pages + gallery examples | `phase6/list-pages` @ cee2721 | list_pages tool, Gallery examples group, pages:N, auto ×0.92; one fix round (gallery = page examples, skip answers, fallback test site) | 2026-10-07 | 2026-10-07 |
| g07 | 07 get_content sections | `phase6/get-content` @ f2b96f8 | query/section/outline; 2.3–8.4 KB answers instead of ~80 KB; one fix round (heading bonus, code 0.3×, word forms, alias groups, CJK penalty) | 2026-10-07 | 2026-10-07 |
| s08 | 08 small component sites | `phase6/small-sites` @ 0920c14 | 9 skipped sites mapped (~1,785 items: anchors, render, host repair, tailark); two fix rounds on item names (positional rule, 0 repeated names, 0 id changes) | 2026-10-07 | 2026-10-07 |
| a03 | 03 21st.dev metadata | `phase6/api-21st` @ 4021874 | 7,394 components (title + description) from allowed component pages, 251 category pages; fetch crashed once on an uncaught timeout, fixed with tests | 2026-10-07 | 2026-10-07 |

Still running: none. All Phase 6 agents are merged and closed; step 06 (wire the 21st.dev adapter, index size, eval) is the coordinator's.

All 05 batches merged: `catalog/patterns/` holds 274 files (44 hand · 60 auto · 170 skip).

Follow-ups noted in review: dycomps.oimmi.com was skipped because its sitemap locs have no host (a real block library,
worth a urls_from look); whole-site template shops are inconsistent (themefisher, uideck, wrappixel, bootstrapmade got
patterns; frameplate and sleek.design were skipped).

## Brief 09–12 (2026-10-07, evening)

| agent | brief | branch @ tip | outcome | merged | closed |
| --- | --- | --- | --- | --- | --- |
| t09a | 09 Scrapling probe, set A (31 walled/dead) | `phase6/scrapling-a` @ b3f5048 | 4 truly walled (uiverse, land-book, ui8, saasframe) + 5 reachable by curl; 16 dead | 2026-10-07 | 2026-10-07 |
| t09b | 09 Scrapling probe, set B (18 small) | `phase6/scrapling-b` @ 42c81e6 | 4 redirect-target sites (no Scrapling needed), 14 unchanged | 2026-10-07 | 2026-10-07 |
| f10 | 10 redirects + revived sites | `phase6/redirects` @ 1b66a21 | 7 patterns (+7,624 items after dropping 120 uuid-named mobbin screens), raivcoo skip (uuid names) | 2026-10-07 | 2026-10-07 |
| r12-105 | 12 design sitemap sites rows 105–130 | `phase6/design-105` @ e479d69 | 6 patterns (+3,442: grainient 1,481, gradientora 1,066, youworkforthem 823 …), 20 skips | 2026-10-07 | 2026-10-07 |
| r12-53 | 12 design sitemap sites rows 53–78 | `phase6/design-53` @ 2ad4722 | 8 patterns (+2,770: uidesigndaily 1,505, webpo 788, icon.museum 247 …), 18 skips | 2026-10-07 | 2026-10-07 |
| r12-27 | 12 design sitemap sites rows 27–52 | `phase6/design-27` @ 5653acd | 13 patterns (+7,237), 13 skips | 2026-10-07 | 2026-10-07 |
| r12-79 | 12 design sitemap sites rows 79–104 | `phase6/design-79` | 9 patterns (+6,462: fonts.google.com 2,219, typewolf 1,139 …) | 2026-10-07 | 2026-10-07 |
| r12-1 | 12 design sitemap sites rows 1–26 | `phase6/design-1` @ 7addd1b | 14 patterns (+11,178: admiretheweb 2,982, bestwebsite.gallery 2,641 …), 12 skips | 2026-10-07 | 2026-10-07 |
| r12-131 | 12 design sitemap sites rows 131–154 | `phase6/design-131` @ 92f643b | 9 patterns (+1,543: getdesign.md 633, designmd.ai 400, m3.material.io 248 …), 15 skips | 2026-10-07 | 2026-10-07 |
| b13 | 13 real-browser test (Claude Code, Opus 5.5 medium, user's Search browser) | `phase6/real-browser` @ 58510d0 | real browser no better than Scrapling: Turnstile checkbox on saasframe/colorkit; same reach on land-book/ui8/uiverse/mobbin; savee 30 saves/board; shadcnblocks 286 hero blocks found | 2026-10-07 | 2026-10-07 |
| w11 | 11 Scrapling opt-in backend + paginate + uiverse.io | `phase6/scrapling-backend` @ 3e2857c | uiverse.io 6,013 items (100 % element); hosts file with land-book/ui8/saasframe disabled; challenge-rule fix; 173 tests pass on main | 2026-10-07 | 2026-10-07 |

Still running: none. Briefs 09–13 merged and closed.
| u14 | 14 registry page urls (shadcnblocks) | `phase6/registry-urls` @ c524b95 | sitemap pages fill url-less registry items; shadcnblocks 4,132 urls attached (registry items with a url 1,097 → 5,229); survey: 15,253 more fillable, shadcn.io 7,843 next | 2026-10-07 | 2026-10-07 |

2026-10-10: brief 15 (registry page urls for the other registries, `attach_only`) launched.
| u15a | 15 registry urls: shadcn.io, reui.io, shadcncraft.com | `phase6/registry-urls-a` @ 9fc1ce8 | 9,748 urls attached (shadcn.io 7,841 · reui 1,647 · shadcncraft 260), 0 new items | 2026-10-10 | 2026-10-10 |
| u15b | 15 registry urls: 28 smaller registries | `phase6/registry-urls-b` @ 18c1af3 | 1,335 urls attached, 0 new items; ui-layouts 6 dead sitemap urls excluded | 2026-10-10 | 2026-10-10 |

Still running: none. Brief 15 merged and closed (MCP-PLAN 6.10).

2026-10-10: brief 16 (registry url templates).
| u16a | 16 engine `tools/registry-urls.mjs` + pilots (Claude Code Opus 5.5 high; first started as omp, stopped before any commit) | `phase6/registry-tpl-a` @ f71cb8d | engine, build fill, 204 tests; pilots +248 urls; follow-up: html-first Accept, sitemap carve-out for blind/soft templates | 2026-10-10 | 2026-10-10 |
| u16b | 16 batch b (19 sites) | `phase6/registry-tpl-b` @ 0323627 | 15 templates, 4 skips; expected 6,138 (shadcn-ui-blocks → .com 3,903) | 2026-10-10 | 2026-10-10 |
| u16c | 16 batch c (18 sites) | `phase6/registry-tpl-c` @ 7acbfd4 | 18 configs + soralabs pattern; expected ~825 (+258 tailark after the carve-out); found the two engine gaps | 2026-10-10 | 2026-10-10 |
| u16d | 16 batch d (18 sites) | `phase6/registry-tpl-d` @ 9160fa5 | 16 configs + 2 patterns; expected 2,449 (icons.pqoqubbw → lucide-animated 467) | 2026-10-10 | 2026-10-10 |

Still running: none. Brief 16 merged and closed; full `--verify --all` run by the coordinator.

2026-10-10: brief 17 (Phase 4 tool surface, `briefs/phase-4/17-tool-surface.md`) launched.
| u17 | 17 Phase 4 tool surface (Claude Code Opus 5.5 high) | `phase4/tool-surface` @ f5cb64f | schemas + structuredContent, get_install_command, get_component paging/examples, list_components filters, follow_url; 222 tests | 2026-10-10 | 2026-10-10 |

Still running: none.

2026-10-11: brief 18 (Phase 2B site metadata tooling, `briefs/phase-2b/18-site-metadata-tooling.md`) launched.
| u18 | 18 Phase 2B tooling: crawl, schema, prompt, queue/batch kit, check, build merge + hint fallback (Claude Code Opus 5.5 high) | `phase2b/metadata-tooling` @ c141efe | schema, prompt (3.8k tok), crawl + 52-entry pilot, queue/batch kit + RUN.md, check, build merge + hint fallback (642→729), 3 smoke records; 258 tests; full run ≈ 8.2M unique tokens | 2026-10-11 | 2026-10-11 |

Still running: none. Brief 18 merged and closed (MCP-PLAN 2B.1).

2026-10-11/12: 2B extraction run (coordinator). Headless omp sessions (tools/metadata-run.mjs) for batches 1–83, herdr omp agents (tools/metadata-herdr.sh, workspace `run`, 8 tabs) for 84–259; worktree `phase2b/run`. All closed; records on `phase2b/records`.
2026-10-12: brief 19 (ranking after the records, `briefs/phase-2b/19-ranking-after-records.md`) launched.
| u19 | 19 ranking after the 2B records: judged eval (tuning + held-out) and ranking fixes (Claude Code Opus 5.5 high) | `phase2b/ranking` @ f4a0936 | judged eval 83 q (1,541 grades), 7 ranking rules; old eval 1.000/0.785, held-out 0.838/0.715/0.739; 264 tests | 2026-10-12 | 2026-10-12 |
| u19 (19b) | 19b navigational queries: exact name / domain / former name first, typo-tolerant, two guards; fresh held-out 35 q (Claude Code Opus 5.5 high, same session) | `phase2b/ranking-names` @ 232f1e4 | fresh held-out 0.943/0.789/0.852 → 0.971/0.876/0.890; old eval unchanged; 266 tests | 2026-10-12 | 2026-10-12 |

Still running: none. u19 closed.

2026-10-12: briefs 20 (Phase 5 + 7, `briefs/phase-5/20-resources-prompts-housekeeping.md`) and 21 (6.2 repo trees + 6.5 previews, `briefs/phase-6/21-repo-trees-previews.md`) launched in parallel, both Claude Code Opus 5.5 high.
| u20 | 20 Phase 5 resources/templates/prompts + Phase 7 hot reload, rebuild command, README, v2.0.0 | `phase5/resources-housekeeping` @ 5bf1ce6 | 3 templates (-32002 + closest ids), 3 prompts, completions, tools/reload.mjs, bun tools/rebuild.mjs (no-op byte-identical), tools/README.md, v2.0.0; 287 tests, eval identical | 2026-10-12 | 2026-10-12 (merged 48cb726) |
| u20 (20b) | 20b filter-only answers (category / element without a query) not in name order | `phase5/category-answers` @ 5b58617 | `rankFilters` in search.mjs: filters ranked by their taxonomy concepts, ≤ 2 items per entry per round; query path byte-identical; 295 tests | 2026-10-12 | 2026-10-12 |

u20 closed (worktree removed, branches kept).
| u21 | 21 repo-tree adapter (6.2) + registry repos + preview images (6.5) | `phase6/repo-trees` @ e24f69b | 273 trees cached; 1,390 repo-registry + 2,723 tree items, 14 repos deduped; previews 1,687 / 2,679; index 30.4 MB; eval unchanged, 5 hits judged blind; 316 tests | 2026-10-12 | 2026-10-12 (merged 704d069) |

Still running: none. u21 closed (worktree removed, branch kept).

2026-10-12 (evening): rest of Phase 6 — briefs 22 (repo item follow-ups), 23 (6.4 render at scale: engine, pilot, batch kit 23b; queue `sites/render-sites.tsv`), 24 (6.6 screenshots) launched in parallel, all Claude Code Opus 5.5 high. 6.7 re-probe stays with the coordinator after the merges.
| u22 | 22 repo items: imports followed in get_component, noisy repos + `repo_trees` overrides, repo registry install base | `phase6/repo-items-fixes` @ 821b6d6 | repo-imports.mjs (depth 3, ≤ 15 files, versions); survey + 3 rules + 8 overrides; no 404 install base; items 118,757; 338 tests; eval unchanged | 2026-10-12 | 2026-10-12 (merged; u22 closed) |
| u23 | 23 render at scale: measure, engine (scroll / paging / walls), pilot (7 over-cap at 5,000, ~20 rows), batch brief 23b | `phase6/render-scale` @ e02ec07 | engine (scroll, load_more, rendered + path paginate, walls any language, chunked eval, robots, --probe, max_items, tag_names); pilot 43 rows +37,439 items; 60-query eval widened (96 grade-2 ids); 357 tests | 2026-10-12 | 2026-10-12 (merged; u23 closed) |

2026-10-12: brief 23b render batches, wave 1 (omp + deepseek-v4.1-flash, --thinking max, one Chrome session each):
| r23-44 | 23b rows 44–83 (component-library, block-library) | `phase6/render-b44` @ e0d1d8c | 9 patterns, 31 skips | 2026-10-12 | 2026-10-13 (merged via phase6/render-batches 3c3aea6; closed) |
| r23-124 | 23b rows 124–163 (gallery, registry) | `phase6/render-b124` @ b935a77 | 17 patterns (+20,964 items), 23 skips | 2026-10-12 | 2026-10-13 (merged via phase6/render-batches 3c3aea6; closed) |
| r23-204 | 23b rows 204–243 (icon-set, font-foundry, tool, directory) | `phase6/render-b204` @ ace30f8 | 5 patterns (dafont, akveo, iconbuddy, reicon, framer), 35 skips | 2026-10-12 | 2026-10-13 (merged via phase6/render-batches 3c3aea6; closed) |

2026-10-12: 23b wave 2 (launched once u24's Chrome was closed and memory was 62 % free):
| r23-84 | 23b rows 84–123 (component-library, design-system, design-rules, course) | `phase6/render-b84` @ bcf35d5 | 27 patterns (3,977 items), 13 skips | 2026-10-12 | 2026-10-13 (merged via phase6/render-batches 3c3aea6; closed) |
| r23-164 | 23b rows 164–203 (gallery, template) | `phase6/render-b164` @ fa011cf | 15 patterns (9,937 items), 25 skips | 2026-10-12 | 2026-10-13 (merged via phase6/render-batches 3c3aea6; closed) |
| r23-244 | 23b rows 244–280 (asset-library, template) | `phase6/render-b244` @ ef9b58d | 12 patterns, 25 skips | 2026-10-12 | 2026-10-13 (merged via phase6/render-batches 3c3aea6; closed) |
| u24 | 24 screenshots: tools/screenshot.mjs (≤ 300, session catalog-shot), served by get_resource | `phase6/screenshots` @ d362e0a | 270 selected, 221 shot (1280×800 webp ≤ 127 kB), 15 walled skipped; get_resource embed + design://screenshot/{id} + manifest hot reload; 347 tests | 2026-10-12 | 2026-10-12 (merged; u24 closed) |

2026-10-13: 23b integrated by the coordinator (branch `phase6/render-batches`: six batch merges, sitemaps report, list_pages repo-skip fix, fonts test, 44 hits judged blind) → main 3c3aea6. All six r23 agents closed. Index 45.0 MB → brief 25.
2026-10-13: briefs 25 (index budget) and 26 (6.7 re-probe + catalog junk) launched in parallel, both Claude Code Opus 5.5 high.
| u25 | 25 search index ≤ 36 MB (lazy descriptions + cheapest exact encodings), answers byte-identical | `phase6/index-budget` @ 91caaa9 | 45.0 → 24.0 MB (schema 7: descriptions side file, digit-string postings, derived urls/install urls/names); 532 answers byte-identical (+ coordinator: 900 random answers identical), eval identical; 374 tests | 2026-10-13 | 2026-10-13 (merged d45caed; closed) |
| u26 | 26 re-probe (endpoints + previews), prune --apply, baseline table, 6.7 checks, gaps queue, catalog junk | `phase6/reprobe` @ faf3ae7 | polite probe/prune (robots, ≤ 2 req/s, keep what wasn't re-checked); previews 1,701 (none lost); unreadable 1,326 → 1,305, effective 1,121 → 1,109; blocklist (8 junk) + overrides `sites` (16 site entries); gaps queue 53; 383 tests. Coordinator at merge: renamed-id grades, 2 hits judged, atomicfusion skip | 2026-10-13 | 2026-10-13 (merged 09d5c8f; closed) |
2026-10-13: after 25, coordinator raised unsection.com and posts.design max_items 3,000 → 5,000 (items 217,917, index 24.3 MB, eval unchanged; 1 new hit graded blind).

Still running: none. Phase 6 (6.1–6.7) done.

2026-10-13 (session 21ea315a): Phase 8 (ready for use) — loose ends of Phase 6 split in two briefs, launched in parallel, both Claude Code Opus 5.5 high: 27 code (README discovery, agent-skill docs items, record type in the asset gate; `briefs/phase-8/27-loose-ends-code.md`) and 28 data (58 missing records, `_review.md` 386, gaps queue 53; `briefs/phase-8/28-loose-ends-data.md`). Reports go to `briefs/phase-8/reports/`.
2026-10-13: after the coordinator's audit (Claude Code shows structuredContent, not the text: no code/doc text reached the model), briefs 29 (ready for agents) and 30 (page metadata, Part 1 crawl only) launched, both Claude Code Opus 5.5 high.
| u27 | 27 code loose ends: README discovery, agent-skill docs items, record type in the asset gate | `phase8/loose-ends-code` @ fda61bf | tools/readme.mjs (tree → API → casings, symlink hop) in probe/fetch/prune/crawl/get_content, repo-gone 12 → 4; tools/repo-skills.mjs 1,764 skill docs items (coordinator: −725 for 10 non-design repos); asset gate from record type with 3 guards (1,699 items untagged); 400 tests; judged sets equal or better, 26 + 1 hits graded blind | 2026-10-13 | 2026-10-13 (merged 76537d6; closed) |
| u28 | 28 data loose ends: 58 missing records, `_review.md` 386, gaps queue 53 | `phase8/loose-ends-data` @ c2cd080 | 27 new records (DeepSeek, $0.23), 28 junk blocklisted, `_review.md` 386 → 0 (keep 360 · fix 11 · `_reviewed.json` + `metadata-check --decide`), gaps part 3 handed to 28b; 385 tests; headline MRR 0.896 → 0.888 (jahed.21st.dev over 21st.dev) | 2026-10-13 | 2026-10-13 (merged 13ccfc4; closed) |
| u29 | 29 ready for agents: text answers, items by id, example previews, access check, search diversity, e2e | `phase8/ready-for-agents` @ 440d4bc | text answers by default (structured opt-in), proven with claude -p; items open by id/url; example previews 59/100 embedded; round robin (repeated registry 26 → 1 of 40 queries); --all-code: 8,783 items code → gated; tools/e2e.mjs 6/8, $0.85; 413 tests. Coordinator at merge: paidByMeta (shadcnstore 214, bundui 87), grounding line in instructions | 2026-10-13 | 2026-10-13 (merged 96fae17; closed) |
| u30 | 30 page metadata: head crawl of 171,801 url-only items (Part 1), integration after the merges (Part 2) | `phase8/page-metadata` @ d2a9fca | tools/page-meta.mjs crawl 4.5 h: 168,650 answered, 153,363 described, 144,744 images, 300 gone; tools/page-info.mjs: 126,546 descriptions (+5,257 titles), 113,001 og images (side file, schema 8), 33 dead items out, page words as a separate field at 0.5, 1,448 safe tags (91 % judged); index 33.6 MB + 39 MB side file; 455 tests; e2e 8/8. DeepSeek credits ran out → judges by Claude/Haiku on the owner's answer | 2026-10-13 | 2026-10-13 (merged 0735f15; closed) |
2026-10-13: the owner's rule — per-site probing and interpretation goes to DeepSeek, not Opus. Brief 28's part 3 (gaps queue) handed off mid-run: u28 committed 6 skips + 15 social rows + 1 junk (519c13b) and marked 31 rows on 18 domains `todo-deepseek`; batch 28b (`briefs/phase-8/28b-gaps-batch.md`, method of 23b) launched.
| g28b | 28b gaps queue rows `todo-deepseek` (18 domains: designspells, typeui, thefwa, tailwindui, fontjoy, uxsnaps …) — omp deepseek-v4.1-flash, thinking max, Chrome session catalog-render-gaps | `phase8/gaps-deepseek` (from `phase8/loose-ends-data` @ 519c13b) @ 81f684e | thefwa.com pattern (20 cases) + 17 skips (walled 5: Vercel Security Checkpoint on every path incl. robots.txt; not a design resource 5; one-page demo 2; moved, blocked, dead, no names, not linkable 1 each); $0.07 | 2026-10-13 | 2026-10-13 (merged; fontjoy / iconcreator skips reworded; closed) |
| u31 | 31 readiness follow-ups: access check for unprobed registries (aceternity 277), avif / oversized previews through sips or magick, filters that relax | `phase8/readiness-followups` @ cbd3144 | `--unchecked`: 354 items code → gated (aceternity 160, efferd 117, shadcnexamples 66 behind a 404 JSON licence wall, shadcn.io 11); remote-code sample 40/40; previews embedded 58 → 79 of 100 (sips/magick, `DESIGN_RESOURCES_CONVERT=0` off); relaxed filters; 427 tests; e2e 8/8 $0.95 | 2026-10-13 | 2026-10-13 (merged 086a5b1; closed) |
