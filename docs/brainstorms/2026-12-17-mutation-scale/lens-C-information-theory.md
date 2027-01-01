# Lens C · One recoverable copy of each source change

**A complete source archive can cut both Pipelines byte meters more than tenfold even against the best compact control.** My highest-leverage move is to put a verified reference to an existing immutable source cut through Pipelines. The archive carries every change once. The reference establishes exactly which changes a consumer can reconstruct. This works even for content that arrives encrypted or already compressed.

The unit is one committed source mutation, including every historical version, explicit relationship operation and tombstone. A replay reproduces the original member at its namespace, branch, owner, generation and sequence. We compare at equal retention, privacy and time to a recoverable cut. The ten designs below are proposals. The linked local measurements and arithmetic models have distinct labels.

## What the bytes tell us

The [local workerd experiment](../../../poc/mutation-parquet/envelope/results.json) compared 5,000 changes with 100-member owner records. Its [decoder](../../../poc/mutation-parquet/envelope/codec.mjs) reproduced each member exactly. The best measured forms depend on which fields carry new information.

| Synthetic input | Original bytes | Best encoded input per change | Winning representation |
|---|---:|---:|---|
| High-entropy content | 700 | 403.16 | Compressed columns and literal content |
| Empty content | 314.85 | 17.79 | Compressed columns and empty content |
| Repeated address text | 700 | 29.54 | Compressed columns including text |

The first fixture has about 385 literal content bytes per change. A tenfold target against its strongest control leaves 40.32 bytes for the whole change. The decoder gains the necessary side information from a private archive that already owns the content. This shifts the design question to which facts the decoder already possesses and how cheaply the log identifies them.

## Ten mechanisms

### 1. Certify an entire source cut with one record

The archive writer embeds an ordered inventory of source positions and byte ranges in its existing immutable object. The manifest names the tenant, branch, cut number, member count, byte length, format version, object digest, previous manifest digest and digest of the expanded members. The verifier opens the object by digest, expands each source range, hashes length-delimited original members and advances the durable replay cursor after a match. A single digest identifies hundreds of independently verifiable changes. Consumers reconstruct any historical prefix from the same retained object.

**Model.** A compact ASCII example fits 329 bytes with three 64-character hexadecimal digests. This expression reproduces the count.

```js
const hex = 'a'.repeat(64)
JSON.stringify({ v: 1, realm: 'tenant-42', branch: 'main', cut: '00000000000000000042',
  count: 500, object: hex, previous: hex, members: hex, size: 201820 }).length
```

At 500 members that is 0.658 input bytes and 0.660 NDJSON output bytes per change. At 95% coverage, the remaining 5% travel in the best measured inline representation. Under the same distribution of full owner records, the blended output falls from 403.17 to 20.79 bytes on the high-entropy fixture, from 17.80 to 1.52 on empty content, and from 29.55 to 2.10 on repeated text. Those are **19.4×, 11.7× and 14.0×** reductions respectively. The input meter clears the same 10× target.

### 2. Make the current projection reversible

The private writer records a source ordinal for each winning document and outgoing edge. Beside the winning rows it stores the overwritten versions, original edge order, omitted fields and exact serialization differences. A compact permutation maps sorted rows back into commit order. An edit that wins one edge and loses the document contributes the missing document bytes once. This converts the [existing sorted projection](../../../poc/mutation-parquet/sort/OWNERS.md) into a building block for full history. The archive retains each referenced segment for the entire replay window, independent of subsequent compaction.

### 3. Give each schema a reusable vocabulary

The schema publisher creates a versioned dictionary of field paths, type names, verb spellings, common URL prefixes and literal JSON punctuation. A source records the dictionary digest once per cut. Integers select recurring phrases, and length-prefixed literals preserve novel spellings and whitespace. The decoder owns a copy of every referenced dictionary under the same retention policy. A sparse owner with three edits gets the vocabulary learned across prior cuts immediately. Dictionary admission uses the aggregate bytes saved after charging for distribution and retention.

### 4. Encode sequence by position

The source writes one starting sequence, generation and count per contiguous interval. The member's ordinal supplies the remaining sequence information. Long owner-prefixed IDs use suffixes. A sparse exception column holds foreign IDs, intentional gaps in selected subsets and generation transitions. A compact permutation restores original order when successive updates share a key. This gives ordered source history a shorter representation while preserving the exact positions needed for duplicate detection, partial replay and comparison with the authoritative outbox.

### 5. Anchor exact byte patches to retained versions

The encoder compares the original UTF-8 document with its nearest retained ancestor. It emits copy spans and literal runs together with the parent digest and result digest. The relationship stream separately records each explicit operation, preserving the distinction between an omitted relationship, deletion and restoration. After a bounded amount of reconstruction work, the next version becomes a full anchor. A ten-byte correction to a large document costs roughly the changed text plus offsets and verification data. Replaying a version also reproduces formatting and field order.

### 6. Reuse content across batches inside a tenant

The archive divides large bodies at content-defined boundaries and hashes each chunk with a tenant-specific key. The cut dictionary maps short local integers to previously retained chunks. Consecutive references into one old object collapse into a single span. An inserted header changes the chunks around that header while distant boundaries line up again. Repeated attachments, imports and copied templates now contribute mostly references. Every cut carries a dependency inventory so retention follows all reachable chunks within the tenant's authorization boundary.

### 7. Put shared event context in one retained block

The source exploits the separation of requests, telemetry and mutations. An action block carries shared actor, session, trace identity, request provenance and time origin exactly once. Each mutation supplies its step and overrides. The block lives with the source archive and carries its own retention grant. The combined events view joins by action identity, while replay reconstructs complete mutation members even after shorter-lived telemetry expires. This turns a long action spanning hundreds of writes into one context record and a sequence of small decisions.

### 8. Preserve bulk operations as deterministic instructions

The importer records the exact input snapshot digest, versioned parser and transform, selection order, owner sequence intervals and every externally supplied value. It runs a deterministic transform over that snapshot. Exceptions carry their literal original member bytes. The replay engine compares the expanded digest with the committed one. A hypothetical 1,000-byte instruction covering 10,000 reproducible updates costs 0.1 bytes per mutation before exceptions and retained dependencies. A bulk taxonomy correction becomes one independently checkable operation with a fully addressable history of individual changes.

### 9. Let the decoder's retained inventory set the price

Every archive generation publishes a compact certificate of the exact dictionaries, anchors, source files and transform versions available through a named retention date. The encoder compares three representations per block against that inventory. It prices literals, deltas and references including every newly required dependency. The winner carries its decoder version and expanded digest. This gives the same mutation different optimal forms for a long-lived audit archive and a portable standalone export. Each recipient receives the smallest form it can independently reconstruct.

### 10. Record the byte savings with a replay witness

A verifier restores each proposed representation into a fresh tenant-scoped reader using only the declared dependencies. It compares every original position and member, including superseded versions and edge tombstones, with the source cut. The receipt records both byte meters, newly retained bytes, object operations, expanded digest and elapsed time to verified recovery. The next encoder learns which representations actually save bytes for that tenant. Repeated validation produces an auditable cost per recoverable change and a precise point for releasing older dependencies.

## Why the first move wins

[Basin pricing](https://developers.cloudflare.com/basin/platform/pricing/) charges $0.04/GB for SQL transforms and $0.03/GB for uncompressed JSON delivery above the respective allowances. The high-entropy control costs approximately $0.02822 per million changes at marginal rates. [R2 Standard writes](https://developers.cloudflare.com/r2/pricing/) at $4.50 per million cost $0.045 per million changes at one extra PUT per 100. That arithmetic makes reuse of an existing archival write central to the design. We count added storage, reads, writes and verification compute separately from Pipelines byte savings.

The first comparison takes identical retained source cuts, feeds compact inline changes through one path and manifests through the other, and restores both from scratch. The decisive result is tenfold lower measured input and output per recovered change, with matching historical bytes, retention and freshness. A manifest that achieves this for fresh high-entropy data also compounds every improvement in the representation of the underlying archive.
