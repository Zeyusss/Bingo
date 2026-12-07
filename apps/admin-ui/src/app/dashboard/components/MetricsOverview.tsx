import React from "react";
import { MetricCard } from "./ui/MetricCard";
import { useSystemStats } from "../../../hooks/useDashboardData";
import {
  Users,
  Store,
  ShoppingCart,
  Activity,
  AlertCircle,
  RefreshCw,
} from "lucide-react";
import { Button } from "./ui/Button";

// One ping answers both questions this strip used to split across two cards: is
// the database answering, and how long did that round trip take. "Not answering"
// rather than "Unreachable", because a null from pingDatabase is a throw or the
// 3s timeout, not proof that the database is down.
export const databaseValue = (
  stats?: {
    databaseReachable?: boolean;
    databaseLatencyMs?: number | null;
  } | null
): string => {
  if (!stats || stats.databaseReachable === undefined) return "Unknown";
  if (
    !stats.databaseReachable ||
    stats.databaseLatencyMs === null ||
    stats.databaseLatencyMs === undefined
  ) {
    return "Not answering";
  }
  return `Up, ${stats.databaseLatencyMs}ms`;
};

// The card looks like it answers "is it up right now", so it says when the
// answer was taken. The absolute time cannot go stale: a relative age is
// computed at render and nothing re-renders between the two-minute refetches, so
// a tab that sat hidden would read "Checked just now" over an hour-old answer -
// the same "looks fresher than it is" claim this card was rewritten to stop.
export const databaseCheckedLabel = (checkedAt?: string | null): string => {
  if (!checkedAt) return "Check time not reported";
  const at = new Date(checkedAt);
  if (Number.isNaN(at.getTime())) return "Check time not reported";
  return `Checked ${new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(at)}`;
};

export const MetricsOverview: React.FC = () => {
  const { data: stats, isLoading, error, refetch } = useSystemStats();

  if (error) {
    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="col-span-full">
          <div className="bg-white border border-red-200 rounded-lg p-6 text-center">
            <div className="flex items-center justify-center gap-3 mb-4">
              <AlertCircle className="h-8 w-8 text-red-500" />
              <div>
                <h3 className="text-lg font-semibold text-gray-900">
                  Failed to load metrics
                </h3>
                <p className="text-sm text-gray-600">
                  Unable to fetch system statistics
                </p>
              </div>
            </div>
            <Button
              onClick={() => refetch()}
              variant="outline"
              size="sm"
              className="flex items-center gap-2 mx-auto"
            >
              <RefreshCw className="h-4 w-4" />
              Retry
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const metrics = [
    {
      title: "Total Users",
      value: stats?.totalUsers || 0,
      description: "Registered users, deleted accounts excluded",
      icon: <Users className="h-5 w-5" />,
    },
    {
      title: "Active Sellers",
      value: stats?.activeSellers || 0,
      description: "Verified sellers with a live shop",
      icon: <Store className="h-5 w-5" />,
    },
    {
      // Cairo's day, named on the card: the count used to run over the server's
      // local day, which is two hours behind Egypt, so an order paid at 00:30 in
      // Cairo fell on the previous day's figure (row 418).
      title: "Orders placed today",
      value: stats?.ordersToday || 0,
      description: "Placed today, Cairo midnight to midnight, and paid",
      icon: <ShoppingCart className="h-5 w-5" />,
    },
    {
      title: "Database",
      value: databaseValue(stats),
      description: databaseCheckedLabel(stats?.checkedAt),
      icon: <Activity className="h-5 w-5" />,
    },
  ];

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      {metrics.map((metric, index) => (
        <MetricCard
          key={index}
          title={metric.title}
          value={metric.value}
          description={metric.description}
          icon={metric.icon}
          isLoading={isLoading}
        />
      ))}
    </div>
  );
};
