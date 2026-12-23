import * as React from "react"
import { cn } from "../utils/cn"

const Table = React.forwardRef<
  HTMLTableElement,
  React.HTMLAttributes<HTMLTableElement> & { containerClassName?: string }
>(({ className, containerClassName, ...props }, ref) => (
  // The shadows say a table scrolls sideways: they are drawn at the content
  // edges (background-attachment: local) and covered by the container edges
  // (scroll), so a shadow appears only on a side that actually has more table
  // past it.
  //
  // The shadow was the whole signal, and at 1280 on the admin orders table it was
  // there and unreadable (row 3829): the first run of tests/ui/orders-actions-column.mjs
  // screenshotted the scrolled edge and the gradient was drawn, a ten-percent wash
  // fading over 40px, which reads as a slightly grey edge rather than as "there is
  // more table past this line". A scrollbar cannot carry the signal instead - the
  // same run showed headless Chromium drawing overlay scrollbars that take no space
  // and appear only while scrolling, which is the platform behaviour that produced
  // the row - so the shadow is made loud enough to be the affordance on its own.
  // The alphas below are the fix: the edge now reads as a shadow, not as a tint.
  <div
    className={cn(
      "relative w-full overflow-auto",
      "[scrollbar-width:thin] [scrollbar-color:#9ca3af_#f3f4f6]",
      "[&::-webkit-scrollbar]:h-2.5 [&::-webkit-scrollbar]:w-2.5",
      "[&::-webkit-scrollbar-track]:bg-gray-100",
      "[&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-gray-400",
      containerClassName
    )}
    style={{
      backgroundImage: [
        "linear-gradient(to right, rgba(0,0,0,0.32), rgba(0,0,0,0))",
        "linear-gradient(to left, rgba(0,0,0,0.32), rgba(0,0,0,0))",
        "radial-gradient(farthest-side at 0 50%, rgba(0,0,0,0.45), rgba(0,0,0,0))",
        "radial-gradient(farthest-side at 100% 50%, rgba(0,0,0,0.45), rgba(0,0,0,0))",
      ].join(", "),
      backgroundPosition: "0 0, 100% 0, 0 0, 100% 0",
      backgroundRepeat: "no-repeat",
      backgroundSize: "40px 100%, 40px 100%, 14px 100%, 14px 100%",
      backgroundAttachment: "local, local, scroll, scroll",
    }}
  >
    <table
      ref={ref}
      className={cn("w-full caption-bottom text-sm", className)}
      {...props}
    />
  </div>
))
Table.displayName = "Table"

const TableHeader = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <thead ref={ref} className={cn("[&_tr]:border-b", className)} {...props} />
))
TableHeader.displayName = "TableHeader"

const TableBody = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <tbody
    ref={ref}
    className={cn("[&_tr:last-child]:border-0", className)}
    {...props}
  />
))
TableBody.displayName = "TableBody"

const TableFooter = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(({ className, ...props }, ref) => (
  <tfoot
    ref={ref}
    className={cn("border-t bg-gray-50 font-medium [&>tr]:last:border-b-0", className)}
    {...props}
  />
))
TableFooter.displayName = "TableFooter"

const TableRow = React.forwardRef<
  HTMLTableRowElement,
  React.HTMLAttributes<HTMLTableRowElement>
>(({ className, ...props }, ref) => (
  <tr
    ref={ref}
    className={cn(
      "border-b transition-colors hover:bg-gray-50 data-[state=selected]:bg-gray-50",
      className
    )}
    {...props}
  />
))
TableRow.displayName = "TableRow"

const TableHead = React.forwardRef<
  HTMLTableCellElement,
  React.ThHTMLAttributes<HTMLTableCellElement>
>(({ className, ...props }, ref) => (
  <th
    ref={ref}
    className={cn(
      "h-12 px-4 text-left align-middle font-medium text-gray-500 [&:has([role=checkbox])]:pr-0",
      className
    )}
    {...props}
  />
))
TableHead.displayName = "TableHead"

const TableCell = React.forwardRef<
  HTMLTableCellElement,
  React.TdHTMLAttributes<HTMLTableCellElement>
>(({ className, ...props }, ref) => (
  <td
    ref={ref}
    className={cn("p-4 align-middle [&:has([role=checkbox])]:pr-0", className)}
    {...props}
  />
))
TableCell.displayName = "TableCell"

const TableCaption = React.forwardRef<
  HTMLTableCaptionElement,
  React.HTMLAttributes<HTMLTableCaptionElement>
>(({ className, ...props }, ref) => (
  <caption
    ref={ref}
    className={cn("mt-4 text-sm text-gray-500", className)}
    {...props}
  />
))
TableCaption.displayName = "TableCaption"

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
}
