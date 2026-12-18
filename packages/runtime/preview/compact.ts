// Match the publication configuration of the one-projector hosted hour.
// Recovery drills retain their own namespace rosters, grants and expiry.
export const compactServing=Object.freeze({
  projectors:1,intake:'checkpoint',transport:'journal',shards:1,parallelReads:4,overlap:true
} as const)
