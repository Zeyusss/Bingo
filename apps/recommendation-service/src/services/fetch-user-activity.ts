import prisma from "@packages/libs/prisma"

// The activity read behind the shelf: the one read that makes a recommendation
// personal.
//
// This used to catch and return [] (row 429). A failure of this read was
// therefore the same value as a buyer who has no activity at all, so the handler
// published it as a success - an empty recommendation list written to the cache,
// `lastTrained` stamped, and nothing anywhere saying the read had failed. The
// buyer was told the feature worked and that there was nothing for them.
//
// A failure is a failure: it goes to the caller, which answers it, and no cache
// write happens on that path. A payload that is simply empty still reads as
// empty - that is the branch the handler falls back from, and it is a different
// fact from this one.
export const getUserActivity = async (userId: string) => {
  const userActivity = await prisma.userAnalytics.findUnique({
    where: { userId },
    select: { actions: true },
  });

  return userActivity?.actions || [];
};
