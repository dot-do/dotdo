# Local archive inventory in a Node worker

[Local service](../src/archive.ts) · [Scheduler](../test/archive-thread.ts) · [Worker](../test/archive-thread-runner.ts) · [Integrity tests](../test/archive-thread.test.ts) · [Timing screen](../test/archive-thread-screen.ts)

**Rejected in two paired screens.** Moving the full checksum pass off the main thread increased warm p95 timer lateness both times. The experiment lives under `test/`. The serving code has no switch for it. The local service and hosted Worker remain unchanged.

## Integrity and lifecycle

The test wrapper diverts only `GET /inventory`. The local host records the private directory's device and inode at binding setup. The first scan starts a Node worker with a fixed entry point, the host-supplied directory identity and the [descriptor limit](ARCHIVE.md). Worker calls contain only an increasing request number. No request supplies a worker path, file name, key list, environment or JavaScript. The worker checks the directory before and after each scan. Do not replace or reconfigure the private root while serving it.

Each admitted call discovers and sorts the current matching names, invokes the existing [two-pass inventory](../src/archive-inventory.ts) and transfers its own JSON bytes. This rehashes every file, even with `DOTDO_ARCHIVE_HANDLES` enabled, and stats every observed path again. Every inventory has its own discovery point. A new delivery can wait for the next cut. A disappeared file is absent at discovery, invalidating a dependent checkpoint. A file removed during observation fails the scan. Existing limits remain 8,192 files and 16 MiB per file. Publication, delivery, member reads, checkpoint acceptance and projection are unchanged. The checksum work remains linear in file count and bytes.

The host serializes requests, including different roots, using one worker per loaded scheduler. Switching bindings waits for the previous worker to exit, so frequent switches can repeatedly pay startup cost. There are at most four outstanding requests including the active scan. Queueing and startup count toward a 25-second deadline. Expired observations are unusable. Actual termination may have to wait for the filesystem. The idle worker is unreferenced and terminates after three seconds of inactivity. Node tracks unmanaged descriptors on worker exit. An idle local server can still shut down immediately.

| Outcome | Service result |
|---|---|
| Complete current inventory | 200 with sorted names |
| Changed, unreadable or corrupt input | 409 |
| File count or individual size exceeds budget | 413 |
| Queue full, worker failure, invalid reply or expired scan | 503 |

The caller must obtain a new successful inventory before accepting progress. Neither worker failure nor overload can substitute a prior list. The next request can start a replacement. Running both modes together, as the isolated comparison does, gives each JavaScript isolate its own descriptor counter. Allow headroom for both when testing.

## Reproduction

Run these commands from `packages/runtime` on Node 22.23.3 with built sibling dependencies. The last command creates a dedicated temporary fixture and never accesses the network.

```sh
node --test --test-concurrency=1 test/archive-thread.test.ts
DOTDO_ARCHIVE_HANDLES=32 node --test --test-concurrency=1 test/archive.test.ts test/advance.test.ts test/replay.test.ts
node test/archive-thread-screen.ts --local
```

The paired screen uses 3,000 identical immutable files for both modes. Each holds up to 3,072 open descriptor slots. One cold call per mode precedes ten alternating warm pairs. OS file cache may be warm from generation. Each observation includes discovery, hashing, the second identity pass, response creation and JSON consumption. A fixed 10 ms timer counts every elapsed deadline, including ticks delayed past the response. Pooled warm p95 uses nearest rank. A missed tick was at least 10 ms late. Wall and process CPU medians are calculated per scan. CPU includes worker-thread work. File creation, between-pair pauses, corruption tests and idle cleanup are outside the timed intervals.

The decision rule was set before the run. Every integrity check must pass. To warrant an end-to-end timing trial, pooled warm p95 scheduling lateness must improve by at least 25%, with no more than 25% regression in either warm median CPU or wall time. The screen cannot establish request latency, throughput or billed cost.

## Measurements on 17 December 2026

macOS arm64, Node 22.23.3, 3,104,676 bytes per scan. Each file contains one canonical synthetic row. Both trials generated the same sorted inventory with SHA-256 `6d60e52f95e28e051c1f09f8980825e9d70ec893a57c60682e52d60663fe1024` over the names, each followed by LF. The first trial used a temporary branch inside the local archive service. I removed that integration and repeated the comparison using the committed test-only wrapper. The second trial is the directly reproducible implementation.

| Trial | Mode | First wall / CPU ms | Warm median wall / CPU ms | Timer ticks | Warm p95 / max lateness ms | Missed |
|---|---|---:|---:|---:|---:|---:|
| 1 | Inline | 109.766 / 124.134 | 48.386 / 47.836 | 45 | 1.175 / 3.980 | 0 |
| 1 | Thread | 134.376 / 155.384 | 49.949 / 48.705 | 45 | 2.735 / 2.993 | 0 |
| 2 | Inline | 120.406 / 129.139 | 47.552 / 47.081 | 43 | 1.050 / 1.494 | 0 |
| 2 | Thread | 138.429 / 163.478 | 47.200 / 46.322 | 42 | 1.567 / 1.793 | 0 |

The existing inline inventory yields after 32 file hashes or 1 MiB, and after each 64 entries during the final stat pass. Neither mode missed a timer deadline by a whole interval. Warm wall and CPU medians moved little. Startup took longer in the worker arm. The timer samples are sparse, and these tests do not reproduce a slow disk or stalls under concurrent application traffic. No conclusion about the cause of W5's tail follows. Do not advance this design on the present evidence.

Both modes detected same-size backdated corruption in place and by replacement. Both rediscovered the correct bytes after repair and showed the missing key after removal. Seven isolation and lifecycle tests passed on the final wrapper. Ten baseline archive, advancement and replay tests passed using the original service. During a separate 32-handle lifecycle check on the initial implementation, process descriptors went from 13 to 47 to 13 after the idle timeout. A compiled JavaScript smoke process exited in 90 ms without waiting out the timer. The partitioned Worker bundle remained `2afbb29d59620e46136d073492fab347a3f47d7a4c592e6314320b8cd48c3bdd`.

<details>
<summary>Warm observations, milliseconds rounded to three decimals</summary>

Inline runs first on odd pairs. Each list gives individual fixed-deadline lateness values. The table above uses unrounded measurements.

| Trial | Pair | Inline wall / CPU | Thread wall / CPU | Inline lateness | Thread lateness |
|---:|---:|---:|---:|---|---|
| 1 | 1 | 46.258 / 54.540 | 50.175 / 65.029 | 0.598, 0.689, 0.575, 0.844 | 0.566, 2.614, 0.946, 2.993, 0.191 |
| 1 | 2 | 49.967 / 44.985 | 47.177 / 45.113 | 0.452, 0.563, 0.610, 0.651 | 0.593, 2.646, 2.692, 2.735 |
| 1 | 3 | 44.541 / 47.042 | 56.199 / 50.759 | 0.035, 0.061, 0.126, 0.231 | 0.228, 2.277, 0.331, 1.081, 2.151 |
| 1 | 4 | 45.383 / 44.784 | 52.539 / 51.771 | 0.100, 0.992, 1.140, 1.111 | 0.438, 0.522, 0.656, 1.085, 2.556 |
| 1 | 5 | 45.559 / 44.283 | 45.612 / 45.892 | 0.286, 0.256, 0.399, 0.433 | 1.492, 0.861, 0.899, 2.933 |
| 1 | 6 | 60.885 / 50.880 | 46.428 / 45.381 | 0.477, 2.515, 0.727, 0.625, 0.789, 0.900 | 0.139, 0.420, 2.481, 1.758 |
| 1 | 7 | 50.360 / 48.629 | 49.583 / 48.139 | 0.555, 0.437, 0.587, 0.689, 0.374 | 0.435, 2.485, 2.552, 2.600 |
| 1 | 8 | 58.437 / 49.500 | 51.285 / 62.811 | 3.980, 0.672, 0.722, 0.410, 0.463 | 0.568, 2.617, 0.680, 1.059, 1.299 |
| 1 | 9 | 46.805 / 46.524 | 49.723 / 48.659 | 1.069, 0.271, 0.032, 1.175 | 0.869, 1.496, 1.101, 0.324 |
| 1 | 10 | 52.233 / 50.831 | 53.570 / 48.750 | 0.376, 0.370, 0.172, 0.174, 0.139 | 2.134, 0.481, 0.591, 1.490, 0.859 |
| 2 | 1 | 51.116 / 60.948 | 50.440 / 65.953 | 1.050, 0.034, 0.887, 1.022, 1.130 | 1.182, 1.226, 0.371, 1.418, 0.455 |
| 2 | 2 | 44.126 / 44.673 | 46.136 / 46.091 | 0.370, 0.395, 0.523, 0.401 | 1.109, 1.153, 1.195, 1.238 |
| 2 | 3 | 48.039 / 50.711 | 47.659 / 50.590 | 0.591, 0.575, 0.739, 0.400 | 0.814, 0.966, 1.018, 0.479 |
| 2 | 4 | 45.655 / 45.831 | 49.180 / 49.427 | 0.655, 0.856, 0.856, 0.645 | 1.236, 0.376, 1.425, 0.564 |
| 2 | 5 | 47.506 / 46.423 | 45.815 / 46.515 | 0.380, 0.184, 0.291, 0.273 | 0.684, 1.485, 1.525, 1.364 |
| 2 | 6 | 47.233 / 46.596 | 47.458 / 45.924 | 0.691, 0.637, 0.918, 0.729 | 0.973, 1.031, 1.082, 1.132 |
| 2 | 7 | 53.130 / 48.121 | 45.964 / 45.243 | 0.169, 0.150, 1.494, 0.032, 0.051 | 0.161, 0.752, 1.793, 0.976 |
| 2 | 8 | 51.028 / 48.019 | 50.410 / 60.098 | 0.743, 0.626, 0.669, 0.944, 1.041 | 0.522, 1.566, 0.607, 1.303, 0.424 |
| 2 | 9 | 47.599 / 47.566 | 46.942 / 46.129 | 0.462, 0.450, 0.553, 0.585 | 0.722, 1.771, 1.567, 0.620 |
| 2 | 10 | 43.524 / 42.356 | 43.794 / 42.825 | 0.305, 0.308, 0.321, 0.228 | 0.102, 0.751, 1.359, 1.403 |

</details>
