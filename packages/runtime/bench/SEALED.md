# Sealed segment experiment

A private publisher uploads the full ordered journal interval under `segments/<sha256>.ndjson` and sends one small reference per object to the existing private Pipelines binding. The reader starts with actual sink notices in `inbox/`, retrieves each private object and authenticates its contents. Both paths still require the external roster, the contiguous source audit, one published cut and exact authorized queries.

The hypothesis is that at sufficient batch size, reduced Pipelines volume can outweigh extra private storage, PUTs, GETs, verification and latency. Small or infrequent mutations can lose. Do not delay a flush to pad the batch. Use identical age, size, workload, compaction, retention, recovery and verification settings in both arms.

## Wire and integration

The owner supplies a single route with strictly adjacent decimal UInt64 positions and matching digest links. The body is canonical UTF-8 NDJSON with one LF after every version, including the last. Each notice has one `payload` string containing canonical JSON with exactly these fields.

| Field | Meaning |
| --- | --- |
| `schema` | `segment/ndjson-v1` |
| `route` | SHA-256 of the canonical route key including tenant, environment, namespace, branch, variant, logical owner, generation, writer epoch and internal object ID |
| `first`, `last`, `count` | Inclusive decimal positions as strings and exact row count as a number |
| `prev`, `digest` | Digest preceding the first version and digest of the last version |
| `bytes`, `sha` | Exact byte count and lowercase SHA-256 over the entire object |

The SHA authenticates contents relative to a trusted notice. Authority comes from the private producer binding and independently obtained owner heads. Never expose a bucket path or arbitrary URL selector. Isolate each experiment's stream, sink and log prefix from unrelated work.

```ts
import {sendSealed,expandSealed,sealedMeter} from '../src/sealed.ts'

const write = sealedMeter()
await sendSealed(env.INDEX, env.STREAM, orderedRows, write)

const scan = sealedMeter()
for await (const text of decodedSinkFiles) {
  const versions = await expandSealed(env.INDEX, text, scan)
  // Feed versions through the same scope, route, replay and gap audit as full rows.
}
```

Use a fresh send meter per delivery and one shared scan meter across all sink files. Preserve attempts even when an operation throws. A segment holds at most 4,096 rows and 8 MiB. A send or scan admits at most 32,768 rows and 16 MiB of segment data. A scan admits up to 512 segment GETs, including duplicates. The intake layer separately bounds sink bytes, file count and Worker subrequests.

Use a dedicated scan-only deployment. Checkpoints that cover only inbox identities cannot justify skipping the referenced segment checks. Reject mixed full-record and segment payloads. Keep the ordinary local directory archive in full-record mode. The tests use real local workerd and R2 with a simulated stream.

## Failure and rollback

1. An interrupted upload leaves the owner journal pending. Retry the same interval. On a conditional PUT collision, re-read and hash the actual stored bytes before reuse. A lost send reply can produce duplicate notices.
2. An acknowledged send with no observed notice remains unaudited. Reconcile missing owner intervals from the immutable journal. Repaired batches may overlap previous batches. Verify every occurrence before accepting equal digests for repeat positions.
3. For a missing referenced object, reconstruct the exact interval from the authoritative retained journal and compare every notice field before conditional recreation. A differently split interval alone cannot repair that specific reference. Quarantine conflicting bytes or malformed notices and keep the previous root. Never overwrite an existing segment to resolve a mismatch.
4. Preserve inbox, segments and source journals for active pins and recovery. This module does no pruning. To revert, stop the candidate producer, replay the journal through a separate full-record sink and rebuild an isolated projection. Compare all authorized reads and owner cuts before selecting that root. Keep earlier pins addressable and avoid sending full records to the sealed sink.

## Reproduce the size comparison

Run `node --test test/sealed.test.ts` from the runtime package. The final test prints these deterministic serialized byte counts. Both stream columns count a JSON object with one payload string plus LF per message. The private log column is extra uncompressed R2 data before retries.

| Fixture rows | Full stream bytes | Notice stream bytes | Private log bytes |
| ---: | ---: | ---: | ---: |
| 1 | 800 | 420 | 669 |
| 10 | 7,129 | 423 | 5,918 |
| 100 | 70,581 | 426 | 58,570 |
| 1,000 | 706,883 | 429 | 586,872 |
| 4,096 | 2,901,947 | 430 | 2,410,416 |

The fixture starts with one Unicode document and link and repeatedly changes the same owner. At one row, combined serialization grows from 800 to 1,089 bytes. At 100 rows the stream carries 426 bytes while the private copy requires 58,570 additional bytes and a conditional write. The larger batches exercise the codec directly. The normal owner flush limit is 100 rows.

The table measures serialization only. Charge attempted operations, duplicate delivery, orphan retention, repeated scans, verification and compaction. Separate billing measurements and matched sustained trials are required for dollar, throughput or latency conclusions.
