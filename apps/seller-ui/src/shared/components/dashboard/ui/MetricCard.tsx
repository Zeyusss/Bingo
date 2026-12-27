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
  // Conditional lines under the description, each its own statement: the revenue
  // card uses them for money that is at risk rather than earned (row 840) and for
  // the part of the deduction that came out of the seller's own connected account
  // rather than this wallet. They are a list rather than one string because they are
  // separate facts - joining them into a sentence would read as one claim - and each
  // has to be able to appear alone.
  notes?: string[];
  icon?: React.ReactNode;
  isLoading?: boolean;
  className?: string;
  // The handle on the card itself, for a measurement that needs the box rather than
  // the figure inside it. MetricCard spreads nothing onto its Card, so the handle has
  // to be named here; Card then spreads it onto the div.
  testId?: string;
}

// "1,270,000.00 EGP" splits into a figure that must stay on one line and a unit that may
// wrap. A value with no space ("0%", "N/A") is all figure.
const asText = (value: React.ReactNode): string =>
  typeof value === "number" ? value.toLocaleString() : String(value ?? "");
const splitAtLastSpace = (value: React.ReactNode): [string, string] => {
  const text = asText(value);
  const cut = text.lastIndexOf(" ");
  return cut > 0 ? [text.slice(0, cut), text.slice(cut + 1)] : [text, ""];
};
const figureOf = (value: React.ReactNode): string => splitAtLastSpace(value)[0];
const unitOf = (value: React.ReactNode): string => splitAtLastSpace(value)[1];

export const MetricCard: React.FC<MetricCardProps> = ({
  title,
  value,
  description,
  notes,
  icon,
  isLoading,
  className,
  testId,
}) => {
  if (isLoading) {
    return (
      <Card data-testid={testId} className={cn("bg-white border border-gray-200", className)}>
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
      data-testid={testId}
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
          {/* The box is a container so the figure can size itself against the room it
              actually has. The figure may not break - "1,270,000." over "00 EGP" reads as
              a different number - and it may not overflow either, which is what a wide
              total did at 125% zoom. `min(1.5rem, 13cqi)` leaves the type at 1.5rem while
              the box is wider than 184.6px (24 / 0.13), so the ordinary dashboard is unchanged, and
              shrinks it below that instead of running out of the card. */}
          <div className="[container-type:inline-size]">
            <div
              className="text-2xl font-bold text-gray-900"
              style={{ fontSize: "min(1.5rem, 13cqi)" }}
            >
              <span className="whitespace-nowrap">{figureOf(value)}</span>
              {unitOf(value) ? <>{" "}<span>{unitOf(value)}</span></> : null}
            </div>
          </div>
          {description && (
            <p className="text-xs text-gray-500">{description}</p>
          )}
          {(notes ?? []).filter(Boolean).map((line) => (
            <p key={line} className="text-xs font-medium text-amber-700">
              {line}
            </p>
          ))}
        </div>
      </CardContent>
    </Card>
  );
};
