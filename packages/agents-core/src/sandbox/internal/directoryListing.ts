import type { ListDirectoryArgs } from '../session';

// Automatic memory snapshots must bound native provider output. Keep the
// policy internal so ordinary listDir callers continue to receive all entries.
const limits = Symbol('directoryListingLimits');
type LimitedDirectory = ListDirectoryArgs & {
  [limits]?: { maxEntries: number; names?: string[] };
};

export function boundedListing(
  args: ListDirectoryArgs,
  maxEntries: number,
  names?: string[],
): ListDirectoryArgs {
  const request: LimitedDirectory = {
    ...args,
    [limits]: { maxEntries, names },
  };
  return request;
}

export function listingLimits(args: ListDirectoryArgs) {
  return (args as LimitedDirectory)[limits];
}
