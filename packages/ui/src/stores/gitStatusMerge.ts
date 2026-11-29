import type { GitStatus } from '@/lib/api/types';

export const mergeGitStatus = (previous: GitStatus | null, next: GitStatus): GitStatus => {
  const merged: GitStatus = {
    ...next,
    diffStats: next.diffStats ?? previous?.diffStats,
    upstreamComparison: next.upstreamComparison === undefined ? previous?.upstreamComparison : next.upstreamComparison,
  };
  const lightReadOfSameBranchWithoutUpstream = previous !== null
    && next.diffStats === undefined
    && !next.tracking
    && !previous.tracking
    && previous.current === next.current
    && next.current !== 'HEAD';
  if (lightReadOfSameBranchWithoutUpstream) {
    merged.ahead = previous.ahead;
    merged.aheadBase = previous.aheadBase;
  }
  return merged;
};
