"use client";

import React, { useState, useEffect } from "react";
import { pageToClamp } from "@packages/utils/list-page";
import { formatMoment, formatTime } from "@packages/utils/date";

import { Clock,  AlertCircle, AlertTriangle, CheckCircle, Eye, FileQuestion, Search, ChevronLeft, ChevronRight, Activity, Database, Mail, Users } from "lucide-react";
import { toast } from "react-hot-toast";
import HelpModal, { HelpSection } from "../../shared/components/HelpModal";
import HelpButton from "../../shared/components/HelpButton";
import { LAYER } from "@packages/utils/layers";

interface CronJob {
  id: string;
  name: string;
  description: string;
  schedule: string;
  frequency: string;
  // True when `frequency` is the expression rather than a sentence: the describer refused this
  // schedule, so the cell prints it in the schedule's own font.
  frequencyIsExpression?: boolean;
  service: string;
  category: string;
  isActive: boolean;
  // False when the id has run before but no running service publishes it any
  // more: the job is shown, not hidden, so a deleted job and a broken one do not
  // look the same (row 392).
  registered: boolean;
  // Overdue is the word for a job that has run and has stopped: its last
  // recorded run is older than its own interval plus slack (row 1387). Pending is
  // the word for one that has never run, and the two used to share it. Unreadable
  // is not a health word: it says the last run could not be read, which is a fact
  // about the read rather than about the job, and it exists so an outage never
  // renders as Pending with "Never" beside it (row 2104).
  status: 'Success' | 'Failed' | 'Pending' | 'Running' | 'Overdue' | 'Unreadable' | 'Missing';
  lastStatus: 'Success' | 'Failed' | 'Pending' | 'Running' | 'Unreadable' | 'Missing';
  // Why the last run could not be read, when it could not be.
  readError?: string;
  lastRun: string | null;
  lastDuration: number | null;
  overdue: boolean;
  overdueByMs: number | null;
  intervalMs: number | null;
  runningSince: string | null;
  errorMessage?: string;
  // What the last run said about its own work. A run that finished but could not
  // read everything it asked records Success, and Success is true; the number that
  // says so lives here (register 1687).
  lastDetails?: Record<string, unknown> | null;
}

interface PaginationData {
  currentPage: number;
  totalPages: number;
  totalItems: number;
  itemsPerPage: number;
  hasNext: boolean;
  hasPrev: boolean;
}

// A run that could not be written to Redis leaves no last-run row, so the job
// reads exactly like one that never ran. The server reads those back from the
// store they fell back to (row 402).
interface JobRecordFailure {
  jobId: string | null;
  at: string;
  status: string | null;
  droppedKeys: string[];
}

interface JobRecordFailures {
  rows: JobRecordFailure[];
  // A read that failed says so: an empty list and a broken query look the same
  // in an empty table, and only one of them is good news.
  readError: string | null;
}

// The counter each job-running service keeps in its own process: how many
// records that process failed to write since it booted. Process-local on
// purpose, so it is read from the service's own /health.
interface JobRecordHealth {
  writeFailures: number;
  // No error string: /health is readable without auth, so the service sends the
  // count and the job, and the failure message stays in the audit row.
  lastWriteFailure: { at: string; jobId: string } | null;
}

interface ServiceRecordHealth {
  service: string;
  health?: JobRecordHealth;
  error?: string;
}

const RECORD_HEALTH_SERVICES = [
  { service: 'order-service', url: '/order/health' },
  { service: 'product-service', url: '/product/health' },
  { service: 'seller-service', url: '/seller/health' },
];

interface CronJobStats {
  total: number;
  active: number;
  successful: number;
  failed: number;
  running: number;
  pending: number;
  overdue: number;
  // Rows whose last run could not be read. Counted apart from Pending because a
  // card that added them together would put the outage back into the reassuring
  // number it was taken out of (row 2104).
  unreadable?: number;
  categories: Record<string, number>;
  // Why the counts may be short: the list they are counted from could not be read in full. Null
  // means the fleet was read, which is the only state in which 0 means no jobs (row 01MB1VT9X3).
  readError?: string | null;
}

export default function CronJobsPage() {
  const [cronJobs, setCronJobs] = useState<CronJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedJob, setSelectedJob] = useState<CronJob | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [showHelpModal, setShowHelpModal] = useState(false);
  const [showJobDetails, setShowJobDetails] = useState(false);
  const [categories, setCategories] = useState<string[]>([]);
  const [recordFailures, setRecordFailures] = useState<JobRecordFailures | null>(null);
  // Why the list itself may be incomplete: the registry or the recorded-run index
  // could not be read. Null means both were read, which is the only state in which
  // an empty table means an empty fleet (row 2104).
  const [readError, setReadError] = useState<string | null>(null);
  // Services whose registry entry did not parse: the list was read and their jobs are not in it.
  // This is not a read error, and it is not nothing either - the API names it, so the screen a
  // person reads has to say it too (row 01MB1VT9X3, second half).
  const [unparsed, setUnparsed] = useState<string[]>([]);
  const [recordHealth, setRecordHealth] = useState<ServiceRecordHealth[]>([]);
  // Which failure rows have their dropped-field list opened. A title attribute is
  // hover-only: no tap, no keyboard, nothing for a screen reader.
  const [openFailureRows, setOpenFailureRows] = useState<Record<string, boolean>>({});
  
  
  const [pagination, setPagination] = useState<PaginationData>({
    currentPage: 1,
    totalPages: 1,
    totalItems: 0,
    itemsPerPage: 10,
    hasNext: false,
    hasPrev: false
  });

  const [stats, setStats] = useState<CronJobStats>({
    total: 0,
    active: 0,
    successful: 0,
    failed: 0,
    running: 0,
    pending: 0,
    overdue: 0,
    categories: {}
  });

  // The cards are counts of a list, so a list that could not be read in full cannot produce them.
  // A zero here reads as "no jobs", which is the strongest false all-clear on this page.
  // Two different reasons the cards cannot count, and two different sentences. A read that failed
  // means the list could not be read; a dropped registry entry means the list was read and one
  // service's jobs are not in it. The cards go Unknown for both; only the first says "could not be
  // read", because saying that about a list the page is holding would be false.
  const listReadFailed = Boolean(readError || stats.readError);
  const countsUnreadable = Boolean(listReadFailed || unparsed.length > 0);

  useEffect(() => {
    fetchCronJobs();
    fetchCategories();
  }, [pagination.currentPage, searchTerm, statusFilter, categoryFilter]);

  // Once, not per page: this is a number about each process, not about the rows.
  useEffect(() => {
    fetchRecordHealth();
  }, []);

  const fetchCronJobs = async () => {
    try {
      setLoading(true);
      
      const params = new URLSearchParams({
        page: pagination.currentPage.toString(),
        limit: pagination.itemsPerPage.toString(),
        sortBy: 'name',
        sortOrder: 'asc'
      });

      if (searchTerm) params.append('search', searchTerm);
      if (statusFilter !== 'all') params.append('status', statusFilter);
      if (categoryFilter !== 'all') params.append('category', categoryFilter);

      const [jobsResponse, statsResponse] = await Promise.all([
        fetch(`/admin/api/cron-jobs/all?${params.toString()}`),
        // The cards are the whole fleet, not the filtered list, and that is
        // deliberate: a filtered "Total Jobs" is a number about the filter rather
        // than about the system. The table below is what the filters narrow.
        fetch('/admin/api/cron-jobs/stats')
      ]);

      if (jobsResponse.ok && statsResponse.ok) {
        const jobsData = await jobsResponse.json();
        const statsData = await statsResponse.json();
        
        setCronJobs(jobsData.data.jobs);
        // The server answers page 3 of 1 when a filter leaves one page - the
        // empty table then reads "Page 3 of 1" and there is no way back but the
        // pager. Adopt the server's page, clamped to the pages that exist.
        setPagination((prev: any) => {
          const next = jobsData.data.pagination;
          return {
            ...next,
            currentPage: pageToClamp(next.currentPage, next.totalPages) ?? next.currentPage,
          };
        });
        setStats(statsData.data);
        setRecordFailures(jobsData.data.recordFailures ?? null);
        setReadError(jobsData.data.readError ?? null);
        setUnparsed(Array.isArray(jobsData.data.unparsed) ? jobsData.data.unparsed : []);
      } else {
        toast.error('Failed to fetch cron jobs data');
      }
    } catch (error) {
      console.error('Error fetching cron jobs:', error);
      toast.error('Error loading cron jobs');
    } finally {
      setLoading(false);
    }
  };

  const fetchRecordHealth = async () => {
    const rows = await Promise.all(
      RECORD_HEALTH_SERVICES.map(async ({ service, url }): Promise<ServiceRecordHealth> => {
        try {
          const response = await fetch(url);
          if (!response.ok) {
            return { service, error: `health answered ${response.status}` };
          }
          const data = await response.json();
          const health = data?.jobRecordHealth;
          if (!health || typeof health.writeFailures !== 'number') {
            return { service, error: 'health carried no counter' };
          }
          return { service, health };
        } catch (error) {
          return { service, error: 'health could not be read' };
        }
      })
    );
    setRecordHealth(rows);
  };

  const fetchCategories = async () => {
    try {
      const response = await fetch('/admin/api/cron-jobs/categories');
      if (response.ok) {
        const data = await response.json();
        setCategories(data.data);
      }
    } catch (error) {
      console.error('Error fetching categories:', error);
    }
  };

  const viewJobDetails = async (job: CronJob) => {
    try {
      const response = await fetch(`/admin/api/cron-jobs/details/${job.id}`);
      if (response.ok) {
        const data = await response.json();
        // The count belongs to the last run, and both reads answer with the same row:
        // the details endpoint builds its job with the builder the list uses, so its
        // lastDetails is the same value. Nothing here reads a second place for it -
        // an executionHistory entry carries the same run's details under a different
        // key, and taking the count from there would make the panel and the row two
        // sources for one number.
        setSelectedJob({
          ...job,
          ...data.data.job,
          lastDetails: data.data.job?.lastDetails ?? job.lastDetails ?? null,
        });
        setShowJobDetails(true);
      } else {
        toast.error('Failed to fetch job details');
      }
    } catch (error) {
      console.error('Error fetching job details:', error);
      toast.error('Error loading job details');
    }
  };

  /**
   * How much of its own work the last run could not read, when the run says.
   *
   * The details are the only place the number exists: a sweep that asked 25 payments
   * and could not read one records Success, which is true - the run finished - and
   * then looks on this page exactly like a run that read all 25. The count is what
   * tells them apart, and it sits beside the word rather than replacing it, because
   * "finished" and "finished cleanly" are two facts and only one of them has a word.
   *
   * Null for every job whose details do not carry the pair: most jobs report counts
   * that are not about readability, and a row that grows a number it cannot explain
   * is worse than one that shows the word alone.
   */
  const unreadableOf = (details?: Record<string, unknown> | null) => {
    const asked = details?.asked;
    const failed = details?.failed;
    if (typeof asked !== "number" || typeof failed !== "number") return null;
    if (!Number.isInteger(asked) || !Number.isInteger(failed)) return null;
    if (asked <= 0 || failed < 0 || failed > asked) return null;
    return { asked, failed };
  };

  /**
   * The same two facts for a run that reports them as lists instead of a pair.
   *
   * The case sweep names each document it could not read under `unreadable` and each
   * step that did not finish under `failed` - a claim, a release or a freeze that threw
   * or refused, which is wider than a failed write - so neither count is a number and
   * the badge above says nothing about it: a red "Failed" from one unreadable document
   * and a red "Failed" from a step that needs another attempt read as the same word,
   * and they are not the same problem. The count is shown without a denominator, because
   * the sweep reads a limited page rather than a population - "1 unreadable" is what
   * the run knows, and "1 of 25" would be a total it never measured.
   *
   * Null when the run reports neither list, which is every other job.
   */
  const sweepFailuresOf = (details?: Record<string, unknown> | null) => {
    const unreadable = details?.unreadable;
    if (!Array.isArray(unreadable)) return null;
    const failedSteps = Array.isArray(details?.failed) ? details.failed.length : 0;
    if (unreadable.length === 0 && failedSteps === 0) return null;
    return { unreadable: unreadable.length, failedSteps };
  };

  // Where the badge is drawn decides how much it says. The row is read at a glance,
  // so its badge carries the count only when the run succeeded and something inside
  // it did not: a clean run stays the plain word, and "Failed" already says failed.
  // The details panel is where someone has gone to look, so there the number is
  // shown for a failed run too - failing with 25 of 25 unreadable is not the same
  // failure as failing after reading everything.
  const getStatusBadge = (
    status: string,
    details?: Record<string, unknown> | null,
    where: "row" | "panel" = "row"
  ) => {
    // Four states have to be told apart at a glance, so the palette is picked as a
    // set and measured rather than by name: green means it worked, red means it
    // failed, amber means it stopped, and Pending - "never ran", which is not a
    // warning - sits on neutral slate instead of the yellow it used to share with
    // the amber this needs. Amber is amber-200 and not amber-100 because
    // amber-100 and yellow-100 are four units apart on the blue channel and read
    // as the same pill; the icon differs too, because a 12px triangle and circle
    // are the same shape at that size.
    const statusConfig = {
      Success: { color: 'bg-green-100 text-green-800', icon: CheckCircle },
      Failed: { color: 'bg-red-100 text-red-800', icon: AlertCircle },
      Running: { color: 'bg-blue-100 text-blue-800', icon: Activity },
      Pending: { color: 'bg-slate-100 text-slate-700', icon: Clock },
      Overdue: { color: 'bg-amber-200 text-amber-900', icon: AlertTriangle },
      // Violet, outside the health palette on purpose: green, red and amber say
      // what the job did, slate says it has not run, and none of those is true of a
      // read that failed. The eye is the word "cannot see" rather than a warning
      // about the job.
      Unreadable: { color: 'bg-violet-100 text-violet-800', icon: Eye },
      // Stone, and a question mark: the job ran and the record of that run is gone, which is
      // neither a health verdict (green, red, amber) nor "has not run" (slate) nor "cannot see"
      // (violet). The word has to carry it, because an operator reads the badge and nothing else.
      Missing: { color: 'bg-stone-200 text-stone-800', icon: FileQuestion }
    };
    
    const config = statusConfig[status as keyof typeof statusConfig];
    const Icon = config?.icon || Clock;

    // Only where the word is the last run's own word. Running, Overdue and Pending
    // describe the job now, not the run whose details these are, so a count beside
    // them would be a fact about a different run.
    const unreadable = unreadableOf(details);
    const besideTheWord =
      unreadable !== null &&
      unreadable.failed > 0 &&
      (status === "Success" || (where === "panel" && status === "Failed"));

    // The list shape is drawn on the row for a failed run too, which is the one place
    // the rule above does not hold. "Failed" already says failed, but it cannot say
    // which of the two failures this is, and telling an unreadable document from a
    // write that needs retrying is the whole reason the sweep records them apart.
    const sweep = sweepFailuresOf(details);
    const sweepBesideTheWord =
      sweep !== null &&
      (status === "Success" || status === "Failed");
    const sweepText = (() => {
      if (sweep === null) return "";
      const parts: string[] = [];
      if (sweep.unreadable > 0) parts.push(`${sweep.unreadable} unreadable`);
      if (sweep.failedSteps > 0) {
        parts.push(`${sweep.failedSteps} processing failure${sweep.failedSteps === 1 ? "" : "s"}`);
      }
      return parts.join(", ");
    })();

    return (
      <span className={`inline-flex items-center whitespace-nowrap px-2.5 py-0.5 rounded-full text-xs font-medium ${config?.color || 'bg-gray-100 text-gray-800'}`}>
        <Icon className="w-3 h-3 mr-1" />
        {besideTheWord
          ? `${status} - ${unreadable.failed} of ${unreadable.asked} unreadable`
          : sweepBesideTheWord
            ? `${status} - ${sweepText}`
            : status}
      </span>
    );
  };

  const getCategoryIcon = (category: string) => {
    const icons = {
      'Email Marketing': Mail,
      'Database Maintenance': Database,
      'Account Management': Users
    };
    return icons[category as keyof typeof icons] || Activity;
  };

  const formatDuration = (ms: number | null) => {
    if (!ms) return 'N/A';
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  };

  // How late a stopped job is, in the unit that reads at that size: an operator
  // reading "late by 41m" knows more than "overdue".
  const formatGap = (ms: number) => {
    // Never "0m": a job that is seconds past its gap is late, and a zero next to
    // the word late reads as a broken figure rather than a small one.
    if (ms < 60000) return "under 1m";
    const minutes = Math.round(ms / 60000);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ${minutes % 60}m`;
    const days = Math.floor(hours / 24);
    return `${days}d ${hours % 24}h`;
  };

  // The day and the clock every other admin surface prints (packages/utils/date), in the
  // marketplace's zone. This built `${day}/${month}/${year} ${hh}:${mm}:${ss}` from the
  // reader's own clock: a row read 11/12/2026 could be read as 12 November by anyone used to
  // month-first, and a run just after local midnight printed the previous day. "Never" stays,
  // because a job that has never run is not a date this page failed to format.
  const formatDate = (dateString: string | null) =>
    dateString ? formatMoment(dateString) : 'Never';

  const helpSections: HelpSection[] = [
    {
      title: "Overview",
      content: "The Cron Jobs Management page provides comprehensive monitoring and management of all scheduled tasks across the platform. Monitor job execution, view logs, and track performance metrics.",
      subsections: [
        {
          title: "Job Categories",
          content: "Email Marketing: Automated email campaigns and notifications. Database Maintenance: Cleanup and optimization tasks. Account Management: User and seller account processing."
        },
        {
          title: "Job Status",
          content: "Success: Job completed successfully. Failed: Job encountered errors. Running: a run is in flight right now. Pending: Job scheduled but not yet started. Overdue: the job has run before and its last recorded run is older than its own schedule plus slack, so it is not keeping to its schedule. Missing: this job has run before, and the record of its last run is gone - it did start, so it is not Pending, and nothing failed to be read. Unreadable: the last run could not be read, so the row says nothing about whether the job is healthy."
        }
      ]
    },
    {
      title: "Features",
      content: "Search and filter jobs by name, status, or category. View detailed execution logs and performance metrics. Monitor job schedules and next run times.",
      subsections: [
        {
          title: "Job Details",
          content: "Click 'View Details' to see execution history, recent logs, performance metrics, and configuration details for any job."
        },
        {
          title: "Filtering",
          content: "Use the search bar to find specific jobs. Filter by status (Success, Failed, Running, Pending, Overdue, Missing) or category to focus on specific job types. A filter matches the word the row shows, so a job reading Overdue is found under Overdue and its last run's outcome is written under the badge. Missing and Unreadable are not verdicts on the job: they mean the platform lost the data it would need to judge one, which is why a filtered table can read empty while the counts above it still have their numbers."
        }
      ]
    }
  ];

  return (
    <div className="min-h-screen">
      <div >
        {/* Header */}
        <div className="bg-white border-b border-gray-200 mb-6 shadow-sm rounded-md">
        <div className="px-6 py-4">
        <div className="flex justify-between items-center">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">Cron Jobs Management</h1>
            <p className="text-gray-600 mt-2">Monitor and manage scheduled tasks across all services</p>
          </div>
          <HelpButton onClick={() => setShowHelpModal(true)} />
        </div>
        </div>
        </div>


        
        {/* The cards count the whole fleet, so they say so where the operator
            reads them: with a filter applied the table shows three rows while
            Total Jobs still reads seven, and a person should not have to work
            out why. A comment in this file is not a label on the screen. */}
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Across all jobs</p>
          <p className="text-xs text-gray-500">The filters below narrow the table, not these counts.</p>
          {unparsed.length > 0 ? (
            <p className="text-xs font-medium text-amber-800" data-testid="cron-registry-unparsed">
              The registry entry for {unparsed.join(", ")} could not be parsed, so its jobs are not
              in this list.
            </p>
          ) : null}
          {listReadFailed ? (
            <p className="text-xs font-medium text-amber-800" data-testid="cron-stats-unreadable">
              The list could not be read in full, so the counts are left as Unknown rather than
              counted from the rows that happened to be readable.
            </p>
          ) : null}
        </div>
        {/* Five cards, but the row only holds five once the viewport does: at
            1024 a five-column grid pushed the Overdue card off the right edge,
            which is the card the row exists to add. */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-6 mb-8">
          <div className="bg-white rounded-lg shadow p-6">
            <div className="flex items-center">
              <div className="p-2 bg-blue-100 rounded-lg">
                <Activity className="h-6 w-6 text-blue-600" />
              </div>
              <div className="ml-4">
                <p data-stat="Total" className="text-sm font-medium text-gray-600">Total</p>
                <p className="text-2xl font-bold text-gray-900">{countsUnreadable ? "Unknown" : stats.total}</p>
              </div>
            </div>
          </div>

          <div className="bg-white rounded-lg shadow p-6">
            <div className="flex items-center">
              <div className="p-2 bg-green-100 rounded-lg">
                <CheckCircle className="h-6 w-6 text-green-600" />
              </div>
              <div className="ml-4">
                <p data-stat="Successful" className="text-sm font-medium text-gray-600">Successful</p>
                <p className="text-2xl font-bold text-gray-900">{countsUnreadable ? "Unknown" : stats.successful}</p>
              </div>
            </div>
          </div>

          <div className="bg-white rounded-lg shadow p-6">
            <div className="flex items-center">
              <div className="p-2 bg-red-100 rounded-lg">
                <AlertCircle className="h-6 w-6 text-red-600" />
              </div>
              <div className="ml-4">
                <p data-stat="Failed" className="text-sm font-medium text-gray-600">Failed</p>
                <p className="text-2xl font-bold text-gray-900">{countsUnreadable ? "Unknown" : stats.failed}</p>
              </div>
            </div>
          </div>

          <div className="bg-white rounded-lg shadow p-6">
            <div className="flex items-center">
              <div className="p-2 bg-blue-100 rounded-lg">
                <Clock className="h-6 w-6 text-blue-600" />
              </div>
              <div className="ml-4">
                <p data-stat="Running" className="text-sm font-medium text-gray-600">Running</p>
                <p className="text-2xl font-bold text-gray-900">{countsUnreadable ? "Unknown" : stats.running}</p>
              </div>
            </div>
          </div>

          <div className="bg-white rounded-lg shadow p-6">
            <div className="flex items-center">
              <div className="p-2 bg-amber-200 rounded-lg">
                <AlertTriangle className="h-6 w-6 text-amber-900" />
              </div>
              <div className="ml-4">
                <p data-stat="Overdue" className="text-sm font-medium text-gray-600">Overdue</p>
                <p className="text-2xl font-bold text-gray-900">{countsUnreadable ? "Unknown" : stats.overdue}</p>
              </div>
            </div>
          </div>
        </div>

        
        <div className="bg-white rounded-lg shadow mb-6 p-6">
          <div className="flex flex-col lg:flex-row gap-4">
            <div className="flex-1">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 h-5 w-5" />
                <input
                  type="text"
                  placeholder="Search cron jobs..."
                  value={searchTerm}
                  onChange={(e) => {
                    setSearchTerm(e.target.value);
                    // A new filter is a new result set: staying on page 3 of a
                    // one-page answer showed an empty table reading "Page 3 of 1".
                    setPagination(prev => ({ ...prev, currentPage: 1 }));
                  }}
                  className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                />
              </div>
            </div>
            
            <div className="flex gap-4">
              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setPagination(prev => ({ ...prev, currentPage: 1 }));
                }}
                className="px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              >
                <option value="all">All Status</option>
                <option value="success">Success</option>
                <option value="failed">Failed</option>
                <option value="running">Running</option>
                <option value="pending">Pending</option>
                <option value="overdue">Overdue</option>
                <option value="missing">Missing</option>
              </select>

              <select
                value={categoryFilter}
                onChange={(e) => {
                  setCategoryFilter(e.target.value);
                  setPagination(prev => ({ ...prev, currentPage: 1 }));
                }}
                className="px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              >
                <option value="all">All Categories</option>
                {categories.map(category => (
                  <option key={category} value={category}>{category}</option>
                ))}
              </select>
            </div>
          </div>
        </div>

       
        <div className="bg-white rounded-lg shadow">
          {/* A partial read: one list was readable and the rows below are real, but
              the fleet they describe is not the whole fleet. Said here rather than
              left to the empty state, which never fires while rows exist (row 2104). */}
          {readError && cronJobs.length > 0 ? (
            <div className="px-6 py-3 bg-violet-50 text-sm text-violet-900" data-testid="cron-jobs-partial-read">
              <span className="font-medium">Some jobs could not be listed.</span>{' '}
              {readError}. The rows below are the ones that could be read, not the whole fleet.
            </div>
          ) : null}
          {/* A read that failed and returned nothing is said here, outside the table, and the table
              is not drawn at all. Inside it this was a `colSpan={7}` cell, and a spanning cell is as
              wide as the table: `text-center` then starts the sentence at (tableWidth - textWidth)/2,
              a positive offset inside a region a phone cannot show at once - which is how the old
              copy reached a reader as "No cron jobs fo". Out here it wraps at the card width and
              nothing has to be short. */}
          {readError && cronJobs.length === 0 && !loading ? (
            <div className="px-6 py-8 text-sm text-violet-900" data-testid="cron-jobs-empty">
              {/* The colon is load-bearing: the reasons are sentences of their own, and without it
                  the headline runs into them as one line - "could not be read the job registry could
                  not be read (Command timed out)" - which reads as a stutter rather than a cause
                  (row 2104). */}
              <div className="font-medium">The cron job list could not be read:</div>
              <div className="mt-1">{readError}</div>
              <div className="mt-1 text-gray-600">This is a failed read, not an empty list.</div>
            </div>
          ) : (
          <div className="overflow-x-auto">
            <table className="w-full divide-y divide-gray-200">
              <thead className="bg-gray-50">
                <tr>
                  <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-1/4">
                    Job Name
                  </th>
                  <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-20">
                    Status
                  </th>
                  <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-32">
                    Last Run
                  </th>
                  <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-32">
                    Schedule
                  </th>
                  <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-24">
                    Frequency
                  </th>
                  <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-20">
                    Duration
                  </th>
                  <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider w-28">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="bg-white divide-y divide-gray-200">
                {loading ? (
                  <tr>
                    <td colSpan={7} className="px-6 py-12 text-center">
                      <div className="flex justify-center">
                        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
                      </div>
                    </td>
                  </tr>
                ) : cronJobs.length === 0 ? (
                  // The read succeeded and the fleet is empty. The failed read never reaches this
                  // cell: it is said above the table, where it can wrap (row 2104).
                  <tr>
                    <td colSpan={7} className="px-6 py-12 text-center text-gray-500" data-testid="cron-jobs-empty">
                      No cron jobs found
                    </td>
                  </tr>
                ) : (
                  cronJobs.map((job) => {
                    const CategoryIcon = getCategoryIcon(job.category);
                    return (
                      <tr key={job.id} className="hover:bg-gray-50" data-testid="cron-job-row">
                        <td className="px-4 py-4">
                          <div className="flex items-center">
                            <div className="p-2 bg-gray-100 rounded-lg mr-3 flex-shrink-0">
                              <CategoryIcon className="h-4 w-4 text-gray-600" />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="text-sm font-medium text-gray-900 truncate">{job.name}</div>
                              <div className="text-xs text-gray-500 truncate">{job.service}</div>
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-4">
                          {getStatusBadge(job.status, job.lastDetails)}
                          {job.status === "Overdue" && job.lastStatus ? (
                            <div className="mt-1 text-xs text-gray-600">
                              {`last run ${job.lastStatus.toLowerCase()}`}
                            </div>
                          ) : null}
                          {job.status === "Running" && job.runningSince ? (
                            <div className="mt-1 whitespace-nowrap text-xs text-gray-600">
                              {`since ${formatTime(job.runningSince)}`}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-3 py-4 text-xs text-gray-900">
                          {/* Never is true of one state and one only: no key and no
                              record of a run. On an unreadable row it is a claim the
                              page cannot make, so the cell says Unknown and names
                              the read that failed (row 2104). On a Missing row the
                              record is gone rather than unread, and Never would say
                              the job has not run when the index says it has (row
                              01MB1TRNRV5). */}
                          {job.status === 'Unreadable' ? (
                            <div className="break-words text-violet-800" title={job.readError ?? undefined}>
                              Unknown
                            </div>
                          ) : job.status === 'Missing' ? (
                            <div className="break-words text-stone-700">Record lost</div>
                          ) : (
                            <div className="break-words">{formatDate(job.lastRun)}</div>
                          )}
                          {/* Not beside Running: when the in-flight mark is what
                              set the status, the row says since when it has been
                              going and the two words must not disagree about the
                              same job. A run that has actually stopped still
                              carries its lateness, and the Overdue card counts it. */}
                          {!job.runningSince && job.overdue && job.overdueByMs !== null ? (
                            <div className="whitespace-nowrap text-amber-800">
                              {`${formatGap(job.overdueByMs)} late`}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-3 py-4 text-xs text-gray-900">
                          <div className="break-words font-mono">{job.schedule || "unknown"}</div>
                        </td>
                        <td className="px-3 py-4 text-xs text-gray-900">
                          {/* No plain-language reading of this schedule, so the cell carries the
                              expression - the true thing, twice, rather than nothing once - in the
                              schedule's own font. Mono is what keeps the repeat from reading as a
                              label that failed: the two cells are visibly the same kind of token. */}
                          <div className="break-words" data-testid="cron-frequency">
                            {job.frequencyIsExpression ? (
                              <span className="font-mono">{job.frequency}</span>
                            ) : (
                              job.frequency
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-4 text-xs text-gray-900">
                          {formatDuration(job.lastDuration)}
                        </td>
                        <td className="px-3 py-4">
                          <button
                            onClick={() => viewJobDetails(job)}
                            className="inline-flex items-center px-2 py-1 border border-transparent text-xs leading-4 font-medium rounded text-blue-700 bg-blue-100 hover:bg-blue-200 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500"
                          >
                            <Eye className="h-3 w-3 mr-1" />
                            View
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          )}

          
          {/* Only show pagination if there are more items than itemsPerPage */}
          {pagination.totalItems > pagination.itemsPerPage && (
            <div className="bg-white px-4 py-3 flex items-center justify-between border-t border-gray-200 sm:px-6">
              <div className="flex-1 flex justify-between sm:hidden">
                <button
                  onClick={() => {
                    if (pagination.hasPrev) {
                      setPagination(prev => ({ ...prev, currentPage: prev.currentPage - 1 }));
                    }
                  }}
                  disabled={!pagination.hasPrev}
                  className="relative inline-flex items-center px-4 py-2 border border-gray-300 text-sm font-medium rounded-md text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Previous
                </button>
                <button
                  onClick={() => {
                    if (pagination.hasNext) {
                      setPagination(prev => ({ ...prev, currentPage: prev.currentPage + 1 }));
                    }
                  }}
                  disabled={!pagination.hasNext}
                  className="ml-3 relative inline-flex items-center px-4 py-2 border border-gray-300 text-sm font-medium rounded-md text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Next
                </button>
              </div>
              <div className="hidden sm:flex-1 sm:flex sm:items-center sm:justify-between">
                <div>
                  <p className="text-sm text-gray-700">
                    Showing <span className="font-medium">{((pagination.currentPage - 1) * pagination.itemsPerPage) + 1}</span> to{' '}
                    <span className="font-medium">
                      {Math.min(pagination.currentPage * pagination.itemsPerPage, pagination.totalItems)}
                    </span> of{' '}
                    <span className="font-medium">{pagination.totalItems}</span> results
                  </p>
                </div>
                <div>
                  <nav className="relative z-0 inline-flex rounded-md shadow-sm -space-x-px" aria-label="Pagination">
                    <button
                      onClick={() => {
                        if (pagination.hasPrev) {
                          setPagination(prev => ({ ...prev, currentPage: prev.currentPage - 1 }));
                        }
                      }}
                      disabled={!pagination.hasPrev}
                      className="relative inline-flex items-center px-2 py-2 rounded-l-md border border-gray-300 bg-white text-sm font-medium text-gray-500 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <ChevronLeft className="h-5 w-5" />
                    </button>
                    <span className="relative inline-flex items-center px-4 py-2 border border-gray-300 bg-white text-sm font-medium text-gray-700">
                      Page {pagination.currentPage} of {pagination.totalPages}
                    </span>
                    <button
                      onClick={() => {
                        if (pagination.hasNext) {
                          setPagination(prev => ({ ...prev, currentPage: prev.currentPage + 1 }));
                        }
                      }}
                      disabled={!pagination.hasNext}
                      className="relative inline-flex items-center px-2 py-2 rounded-r-md border border-gray-300 bg-white text-sm font-medium text-gray-500 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <ChevronRight className="h-5 w-5" />
                    </button>
                  </nav>
                </div>
              </div>
            </div>
          )}
        </div>
        {/* Runs that could not be recorded. A job whose record was not written
            keeps the last run that was written, so the table above can read
            Overdue while the job is running fine - which is why the ones that
            fell back to Mongo are listed here rather than being inferred from a
            missing or old last run.

            Below the table on purpose: above it, the search box and the two
            filters sat directly on this panel and read as its controls while the
            table they filter was a card away. */}
        {recordFailures && (
          <div className="bg-white rounded-lg shadow mt-6" data-testid="record-failures">
            <div className="px-6 py-4 border-b border-gray-200">
              <h2 className="text-lg font-semibold text-gray-900">Runs that could not be recorded</h2>
              <p className="text-xs text-gray-500 mt-1">
                A job whose record could not be written keeps the last run that was written, so it can read Overdue above while it is running.
                These are the runs that fell back to the database, most recent first.
              </p>
              <p className="text-xs text-gray-500 mt-1">
                This panel is absent when the job list itself could not be loaded. No panel then does not mean nothing failed.
              </p>
            </div>

            {recordFailures.readError ? (
              <div className="px-6 py-4 bg-red-50 text-sm text-red-800" data-testid="record-failures-read-error">
                <span className="font-medium">The failure log could not be read.</span>{' '}
                {recordFailures.readError}. This is a failed read, not an empty list: no failures and a broken query
                would otherwise look the same here.
              </div>
            ) : recordFailures.rows.length === 0 ? (
              <div className="px-6 py-4 text-sm text-gray-500" data-testid="record-failures-empty">
                No runs have failed to record.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full divide-y divide-gray-200">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Job</th>
                      <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">When</th>
                      <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Status</th>
                      <th className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Dropped fields</th>
                    </tr>
                  </thead>
                  <tbody className="bg-white divide-y divide-gray-200">
                    {recordFailures.rows.map((failure, index) => (
                      <tr key={`${failure.jobId ?? 'unknown'}-${failure.at}-${index}`} className="hover:bg-gray-50">
                        <td className="px-6 py-3 text-sm font-medium text-gray-900">
                          {/* A row that lost its id is not a job called "unknown job". */}
                          {failure.jobId ? (
                            failure.jobId
                          ) : (
                            <span className="italic font-normal text-gray-500">job id not recorded</span>
                          )}
                        </td>
                        <td className="px-3 py-3 text-xs text-gray-900">{formatDate(failure.at)}</td>
                        <td className="px-3 py-3 text-xs text-gray-900">{failure.status || 'unknown'}</td>
                        <td className="px-3 py-3 text-xs text-gray-900">
                          {/* What the sanitiser refused to store. A row that says a field was dropped is
                              still a row that says the record was lost. */}
                          {failure.droppedKeys.length > 0 ? (
                            // Capped at three: six keys were one line at 1440 and
                            // four at 900. The rest opens in place, by tap or by
                            // keyboard, rather than living in a title attribute.
                            <span className="font-mono break-words">
                              {(openFailureRows[`${failure.jobId ?? 'none'}-${failure.at}-${index}`]
                                ? failure.droppedKeys
                                : failure.droppedKeys.slice(0, 3)
                              ).join(', ')}
                              {failure.droppedKeys.length > 3 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setOpenFailureRows((open) => ({
                                      ...open,
                                      [`${failure.jobId ?? 'none'}-${failure.at}-${index}`]:
                                        !open[`${failure.jobId ?? 'none'}-${failure.at}-${index}`],
                                    }))
                                  }
                                  aria-expanded={
                                    Boolean(openFailureRows[`${failure.jobId ?? 'none'}-${failure.at}-${index}`])
                                  }
                                  className="ml-2 rounded px-1 text-xs font-medium text-blue-700 underline hover:bg-blue-50 focus:outline-none focus:ring-2 focus:ring-blue-500"
                                >
                                  {openFailureRows[`${failure.jobId ?? 'none'}-${failure.at}-${index}`]
                                    ? 'show fewer'
                                    : `and ${failure.droppedKeys.length - 3} more`}
                                </button>
                              )}
                            </span>
                          ) : (
                            <span className="text-gray-500">none</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {recordHealth.length > 0 && (
              <div className="px-6 py-3 border-t border-gray-100 text-xs text-gray-600" data-testid="record-health">
                <span className="font-medium">Records each service failed to write since it started: </span>
                {recordHealth.map((row, index) => (
                  <React.Fragment key={row.service}>
                    {/* Braces: as JSX children the escape is printed literally. */}
                    {index > 0 && <span className="text-gray-400">{' \u00b7 '}</span>}
                    {row.error ? (
                      // Not a number: a service that did not answer is set apart,
                      // because "unavailable" at the same size and colour as the
                      // counts beside it reads as one of them.
                      <span className="font-semibold text-red-700">
                        {row.service} unavailable ({row.error})
                      </span>
                    ) : (
                      <span>
                        {row.service} {row.health?.writeFailures ?? 0}
                        {row.health?.lastWriteFailure ? `, last ${row.health.lastWriteFailure.jobId}` : ''}
                      </span>
                    )}
                  </React.Fragment>
                ))}
                <p className="text-gray-500 mt-1">
                  Counted in each service&apos;s own process: other replicas, and anything lost before it started, are not in
                  these numbers. The table above is the durable record.
                </p>
              </div>
            )}
          </div>
        )}

      </div>

     
      <HelpModal
        isOpen={showHelpModal}
        onClose={() => setShowHelpModal(false)}
        title="Cron Jobs Management Help"
        description="Learn how to monitor and manage scheduled tasks across the platform"
        sections={helpSections}
      />

      
      {showJobDetails && selectedJob && (
        <div className="fixed inset-0 bg-gray-600 bg-opacity-50 overflow-y-auto h-full w-full" style={{ zIndex: LAYER.modal }}>
          <div className="relative top-20 mx-auto p-5 border w-11/12 max-w-4xl shadow-lg rounded-md bg-white">
            <div className="flex justify-between items-center mb-4">
              <h3 className="text-lg font-bold text-gray-900">Job Details: {selectedJob.name}</h3>
              <button
                onClick={() => setShowJobDetails(false)}
                className="text-gray-400 hover:text-gray-600"
              >
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12"></path>
                </svg>
              </button>
            </div>
            
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div>
                <h4 className="font-semibold text-gray-900 mb-2">Configuration</h4>
                <div className="space-y-2 text-sm">
                  <p><span className="font-medium">Service:</span> {selectedJob.service}</p>
                  <p><span className="font-medium">Category:</span> {selectedJob.category}</p>
                  <p><span className="font-medium">Schedule:</span> {selectedJob.schedule}</p>
                  <p>
                    <span className="font-medium">Frequency:</span>{" "}
                    {selectedJob.frequencyIsExpression ? (
                      <span className="font-mono">{selectedJob.frequency}</span>
                    ) : (
                      selectedJob.frequency
                    )}
                  </p>
                  <p>
                    <span className="font-medium">Status:</span>{" "}
                    {getStatusBadge(selectedJob.status, selectedJob.lastDetails, "panel")}
                  </p>
                </div>
              </div>
              
              <div>
                <h4 className="font-semibold text-gray-900 mb-2">Execution Info</h4>
                <div className="space-y-2 text-sm">
                  <p><span className="font-medium">Last Run:</span> {formatDate(selectedJob.lastRun)}</p>
                  <p>
                    <span className="font-medium">Registered:</span>{" "}
                    {selectedJob.registered
                      ? "yes, published by its service"
                      : "no - no running service publishes this job"}
                  </p>
                  <p><span className="font-medium">Duration:</span> {formatDuration(selectedJob.lastDuration)}</p>
                  {selectedJob.errorMessage && (
                    <p><span className="font-medium text-red-600">Error:</span> {selectedJob.errorMessage}</p>
                  )}
                </div>
              </div>
            </div>
            
            <div className="mt-6">
              <h4 className="font-semibold text-gray-900 mb-2">Description</h4>
              <p className="text-sm text-gray-600">{selectedJob.description}</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
