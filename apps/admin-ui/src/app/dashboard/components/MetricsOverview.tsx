import React from "react";
import { MetricCard } from "./ui/MetricCard";
import { useSystemStats } from "../../../hooks/useDashboardData";
import {
  Users,
  Store,
  ShoppingCart,
  Activity,
  Zap,
  AlertCircle,
  RefreshCw,
} from "lucide-react";
import { Button } from "./ui/Button";

export const MetricsOverview: React.FC = () => {
  const { data: stats, isLoading, error, refetch } = useSystemStats();

  if (error) {
    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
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
      description: "Registered users",
      icon: <Users className="h-5 w-5" />,
    },
    {
      title: "Active Sellers",
      value: stats?.activeSellers || 0,
      description: "Verified sellers",
      icon: <Store className="h-5 w-5" />,
    },
    {
      title: "Orders Today",
      value: stats?.ordersToday || 0,
      description: "Orders processed",
      icon: <ShoppingCart className="h-5 w-5" />,
    },
    {
      title: "Database",
      value:
        stats?.databaseReachable === undefined
          ? "Unknown"
          : stats.databaseReachable
            ? "Reachable"
            : "Unreachable",
      description: "At last check",
      icon: <Activity className="h-5 w-5" />,
    },
    {
      title: "Database Latency",
      value:
        stats?.databaseLatencyMs === undefined ||
        stats.databaseLatencyMs === null
          ? "Unknown"
          : `${stats.databaseLatencyMs}ms`,
      description: "Round trip, at last check",
      icon: <Zap className="h-5 w-5" />,
    },
  ];

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
      {metrics.map((metric, index) => (
        <MetricCard
          key={index}
          title={metric.title}
          value={metric.value}
          description={metric.description}
          icon={metric.icon}
          isLoading={isLoading}
          // Five cards: at sm the fifth spans both columns instead of sitting
          // alone in a third row, and from lg the five sit in one row.
          className={
            index === metrics.length - 1
              ? "sm:col-span-2 lg:col-span-1"
              : undefined
          }
        />
      ))}
    </div>
  );
};
