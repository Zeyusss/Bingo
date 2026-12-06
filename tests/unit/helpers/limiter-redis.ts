const counts = new Map<string, number>();
export const mockRedis = {
  incr: jest.fn(async (key: string) => { const n = (counts.get(key) || 0) + 1; counts.set(key, n); return n; }),
  decr: jest.fn(async (key: string) => { const n = (counts.get(key) || 0) - 1; counts.set(key, n); return n; }),
  pexpire: jest.fn(async () => 1),
  pttl: jest.fn(async () => 59999),
  del: jest.fn(async (key: string) => { counts.delete(key); return 1; }),
};
export const clearCounts = () => { counts.clear(); jest.clearAllMocks(); };
