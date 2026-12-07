import React from "react";
import { Card, CardContent, CardHeader, CardTitle } from "./Card";
import { Skeleton } from "./Skeleton";
import { cn } from "packages/utils/cn";

// No trend badge: there is no measured delta behind one. The dashboard used to
// pass invented percentages ("vs last month", 12.5%) into this prop, so the
// prop goes with them. A real comparison comes back when the server sends one.
interface MetricCardProps {
  title: string;
  value: string | number;
  description?: string;
  // A second, conditional line under the description: the revenue card uses it
  // for money that is at risk rather than earned, which must not read as part of
  // the description's sentence (row 840).
  note?: string;
  icon?: React.ReactNode;
  isLoading?: boolean;
  className?: string;
}

export const MetricCard: React.FC<MetricCardProps> = ({
  title,
  value,
  description,
  note,
  icon,
  isLoading,
  className,
}) => {
  if (isLoading) {
    return (
      <Card className={cn("bg-white border border-gray-200", className)}>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-5 w-5 rounded" />
          </div>
        </CardHeader>
        <CardContent>
          <Skeleton className="h-8 w-20 mb-2" />
          <Skeleton className="h-3 w-32" />
        </CardContent>
      </Card>
    );
  }

  return (
    <Card
      className={cn(
        "bg-white border border-gray-200 hover:shadow-md transition-all duration-200",
        className
      )}
    >
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <CardTitle className="text-sm font-medium text-gray-600">
            {title}
          </CardTitle>
          {icon && <div className="text-gray-500">{icon}</div>}
        </div>
      </CardHeader>
      <CardContent>
        <div className="space-y-3">
          <div className="text-2xl font-bold text-gray-900">
            {typeof value === "number" ? value.toLocaleString() : value}
          </div>
          {description && (
            <p className="text-xs text-gray-500">{description}</p>
          )}
          {note && (
            <p className="text-xs font-medium text-amber-700">{note}</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
};
