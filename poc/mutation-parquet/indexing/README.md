# Exact private lookups with a lagging reverse index

**The local sparse query used 3 Parquet ranges instead of 97.** One was the existing reverse file, one contained a removal and one contained an addition. Every source had a pending update for the requested target with another verb. The [source replay oracle](run.mjs) verified all ten fields of every returned row.

Run these offline from `poc/mutation-parquet` with dependencies installed.

```sh
node --test indexing/*.test.mjs
node indexing/run.mjs | cmp - indexing/results.json
```

## What changed

[annotate](prune.mjs) adds a complete list of 32-bit SHA-256 prefixes for the canonical URL and verb of every outgoing row, including tombstones. A target with several equivalent raw spellings uses the same fingerprint. The winning edge identity still includes the original reference. A collision adds a candidate. Both projectors write hints on outgoing deltas in global mode. They hash each distinct URL and verb pair once and omit the whole hint above 64 pairs. A checksum binds the version, name of the immutable file, row count and list. This assumes a trusted writer that supplies every row sent to the encoder and a trusted private pin. The checksum detects accidents. It does not authenticate a malicious writer. Fingerprints can reveal target membership and must stay private.

[backlinks](../reverse.mjs) uses the same source pins and reverse root for coverage, pruning and row reconciliation. Only an exact URL with a verb can skip a pending file. Incompatible coverage, changed summaries, unknown versions and missing summaries all use ordinary reads. A missing selected object is an error. Index publication always processes the full list of pending files.

## Results

The [receipt](results.json) uses Node 22, 96 private namespaces with two indexed edges each and one 16–17-row outgoing delta each. Both paths use real Parquet encoding and decoding. Both call the same reader with `coalesce: true` and a 256 KiB limit. The control omits the hints. The in-memory adapter records each requested range and checks its totals against the reader’s counters. The counters model remote operations and bytes. No Cloudflare timing or cost is inferred.

| Query | Live rows | Parquet ranges | GETs with source pins | GETs acquiring all heads |
|---|---:|---:|---:|---:|
| Dataset + type | 96 | 97 → 3 | 98 → 4 | 194 → 100 |
| Absent target + type | 0 | 97 → 1 | 98 → 2 | 194 → 98 |
| Person + type in every delta | 192 | 97 → 97 | 98 → 98 | 194 → 194 |
| Dataset and descendants | 97 | 97 → 97 | 98 → 98 | 194 → 194 |

The query starts with all source pins. Pinned GETs include the reverse manifest. Cold GETs add one per source. Cold bytes add the serialized fixture descriptors, 45,600 bytes for the control versus 65,688 bytes with the optional hints. This simulation omits unrelated document partitions, authentication costs, and CPU for producing and checking the fingerprints. The control and candidate use the same contents, freshness and allowed sources.

For `N` pending files, a single reverse file and one reverse root, pinned GETs fall from `N + 2` to `candidate files + 2`. The 96-source shape delivers a 10× gain through seven candidate files. Queries that need all sources every time should measure a versioned catalog separately. A fully caught-up reverse index has no pending reads to eliminate.

[The tests](prune.test.mjs) exercise sparse, dense, missing and base queries, corrupt and swapped metadata, false positives, replaced coverage, restricted scopes, missing candidates and bounded hints.
