'use client';
import React, { useState, useEffect, useId, useRef } from "react";
import { Bell, X, Trash2, Check, Settings, CheckCheck } from "lucide-react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "../../../utils/axiosInstance";
import { formatDistanceToNow } from "date-fns";
import { useRouter } from "next/navigation";
import { NotificationMessage } from "./NotificationMessage";

interface Notification {
  id: string;
  title: string;
  message: string;
  status: 'Read' | 'Unread';
  redirect_link?: string;
  createdAt: string;
  creatorId?: string;
}

// What a count is worth saying in words, in one place: "1 unread notification", "3 unread
// notifications", "More than 99 unread notifications". A badge that is a sentence to a screen reader
// has to be a sentence.
const unreadLabelFor = (count: number | null): string | null =>
  count === null || count <= 0
    ? null
    : count > 99
      ? "More than 99 unread notifications"
      : `${count} unread notification${count === 1 ? "" : "s"}`;

const NotificationDropdown = () => {
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const router = useRouter();


  // A background read, and it says so. The buyer did not ask for this poll - it runs every thirty
  // seconds whether or not anything is open - so a failed one is not a failure of anything the
  // buyer did, and the badge already holds the last count that answered. Without the flag the
  // interceptor printed the gateway's sentence as a toast, once per retry, over a page that had
  // rendered every product it was asked for. The recent list below is deliberately not quiet: the
  // buyer opened the bell, so a read that fails while they are looking at it is theirs to hear.
  const { data: unreadData } = useQuery({
    queryKey: ["unread-notifications"],
    queryFn: async () => {
      const res = await axiosInstance.get("/admin/api/get-user-notifications?status=Unread&limit=1", {
        quiet: true,
      });
      return res.data;
    },
    refetchInterval: 30000, 
  });

  // The badge is a claim about the buyer's inbox, so it is printed only when a read actually
  // answered with a number. A 200 whose body carries no meta is not an answer, and `|| 0` made
  // it one: a poll that succeeded and said nothing printed zero, which is the same picture as
  // an empty inbox in the one place a buyer looks.
  //
  // The last answered count is held, because a poll that answers nothing must not erase a
  // number an earlier poll gave. A failed refetch already keeps its data through React Query;
  // this covers the case that one does not - a response that arrives without a count.
  //
  // A real zero is an answer and clears the badge. Only an absent or non-numeric count falls
  // back, which is why the test is `typeof` rather than truthiness: `0` is a fact about the
  // inbox, and a truthiness check would resurrect the previous number over it.
  const answered = unreadData?.meta?.unreadCount;
  const answeredCount =
    typeof answered === "number" && Number.isFinite(answered) ? answered : null;
  const lastAnsweredRef = useRef<number | null>(null);
  useEffect(() => {
    if (answeredCount !== null) lastAnsweredRef.current = answeredCount;
  }, [answeredCount]);
  const unreadCount = answeredCount ?? lastAnsweredRef.current;

  
  const { data: notificationData, isLoading } = useQuery({
    queryKey: ["recent-notifications"],
    queryFn: async () => {
      const res = await axiosInstance.get(`/admin/api/get-user-notifications?limit=8&page=1`);
      return res.data;
    },
    enabled: isOpen, 
  });

  const notifications: Notification[] = notificationData?.data || [];

  
  const markAsReadMutation = useMutation({
    mutationFn: async (notificationId: string) => {
      await axiosInstance.patch(`/admin/api/user-notifications/${notificationId}/read`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recent-notifications'] });
      queryClient.invalidateQueries({ queryKey: ['unread-notifications'] });
      queryClient.invalidateQueries({ queryKey: ['user-notifications'] });
    },
  });

 
  const markAllAsReadMutation = useMutation({
    mutationFn: async () => {
      const res = await axiosInstance.patch('/admin/api/user-notifications/mark-all-read');
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recent-notifications'] });
      queryClient.invalidateQueries({ queryKey: ['unread-notifications'] });
      queryClient.invalidateQueries({ queryKey: ['user-notifications'] });
    },
  });

 
  const deleteNotificationMutation = useMutation({
    mutationFn: async (notificationId: string) => {
      const res = await axiosInstance.delete(`/admin/api/user-notifications/${notificationId}`);
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['recent-notifications'] });
      queryClient.invalidateQueries({ queryKey: ['unread-notifications'] });
      queryClient.invalidateQueries({ queryKey: ['user-notifications'] });
    },
  });



  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleNotificationClick = (notification: Notification) => {
    if (notification.status === "Unread") {
      markAsReadMutation.mutate(notification.id);
    }
    
    if (notification.redirect_link) {
      router.push(notification.redirect_link);
    }
    setIsOpen(false);
  };

  const handleDeleteNotification = (e: React.MouseEvent, notificationId: string) => {
    e.stopPropagation();
    deleteNotificationMutation.mutate(notificationId);
  };

  const unreadLabel = unreadLabelFor(unreadCount);

  // The count is said twice, to two different readers, and neither is the other's echo.
  //
  // The description is what a reader hears when they reach the bell - "Notifications, 3 unread
  // notifications, button" - so it carries the count whenever there is one, and it is a plain span
  // rather than a live region: a described element that is also live speaks on mount.
  //
  // The announcement is the change. It is a live region that stays mounted and empty, and it fills
  // only when the count differs from the one it last carried - skipping the first fill, because the
  // first fill is the page already showing what it shows, and a region that speaks it talks over
  // every navigation. A cleared inbox is a change and is announced as one.
  const descriptionId = useId();
  const [announcement, setAnnouncement] = useState("");
  const lastAnnounced = useRef<number | null>(null);
  useEffect(() => {
    if (unreadCount === null) return;
    if (lastAnnounced.current === null) {
      lastAnnounced.current = unreadCount;
      return;
    }
    if (lastAnnounced.current === unreadCount) return;
    lastAnnounced.current = unreadCount;
    setAnnouncement(unreadLabelFor(unreadCount) ?? "No unread notifications");
  }, [unreadCount]);

  return (
    <div className="relative" ref={dropdownRef}>
      {/* Bell Button with Badge */}
      <button
        onClick={() => setIsOpen(!isOpen)}
        aria-label="Notifications"
        aria-expanded={isOpen}
        aria-describedby={unreadLabel ? descriptionId : undefined}
        className="relative w-10 h-10 bg-gray-100 rounded-full flex items-center justify-center hover:bg-gray-200 transition-all duration-200 group"
      >
        <Bell className={`w-5 h-5 transition-colors ${isOpen ? 'text-blue-600' : 'text-gray-700 group-hover:text-gray-900'}`} />
        {!isOpen && unreadLabel && (
          <div
            data-testid="unread-badge"
            aria-hidden="true"
            className="absolute -top-1 -right-1 bg-red-500 text-white text-[10px] h-5 min-w-5 px-0.5 rounded-full flex items-center justify-center border-2 border-white font-semibold animate-pulse"
          >
            {unreadCount !== null && unreadCount > 99 ? "99+" : unreadCount}
          </div>
        )}
      </button>
      {/* The count as a reader hears it. A live region outside the button, because inside it the
          region's text became the button's name - "3 unread notifications, button" - and the
          announcement read the content rather than the label. The badge above is the same fact for
          the eye and is hidden from the reader so it is not counted twice. */}
      {unreadLabel && (
        <span id={descriptionId} data-testid="unread-description" className="sr-only">
          {unreadLabel}
        </span>
      )}
      <span role="status" className="sr-only">
        {announcement}
      </span>

      {/* Modern Dropdown */}
      {isOpen && (
        <div className="absolute right-0 mt-3 w-96 bg-white rounded-xl shadow-2xl border border-gray-100 z-50 overflow-hidden">
          {/* Caret Arrow */}
          <div className="absolute -top-2 right-4 w-4 h-4 bg-white border-l border-t border-gray-100 transform rotate-45"></div>
          {/* Header */}
          <div className="px-6 py-4 bg-gradient-to-r from-blue-50 to-indigo-50 border-b border-gray-100">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-semibold text-gray-900">Notifications</h3>
                {notifications.length > 0 && (
                  <p className="text-sm text-gray-600 mt-0.5">
                    {notifications.filter(n => n.status === "Unread").length} new notifications
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    router.push('/profile?tab=Notifications');
                    setIsOpen(false);
                  }}
                  className="p-2 text-gray-500 hover:text-gray-700 hover:bg-white rounded-lg transition-colors"
                  title="View all notifications"
                >
                  <Settings className="w-4 h-4" />
                </button>
                <button
                  onClick={() => setIsOpen(false)}
                  className="p-2 text-gray-500 hover:text-gray-700 hover:bg-white rounded-lg transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>

          {/* Notifications List */}
          <div className="max-h-80 overflow-y-auto">
            {isLoading ? (
              <div className="p-8 text-center">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto"></div>
                <p className="text-sm text-gray-500 mt-2">Loading notifications...</p>
              </div>
            ) : notifications.length === 0 ? (
              <div className="p-8 text-center">
                <div className="w-16 h-16 bg-gray-100 rounded-full flex items-center justify-center mx-auto mb-4">
                  <Bell className="w-8 h-8 text-gray-400" />
                </div>
                <h4 className="text-lg font-medium text-gray-900 mb-2">No notifications</h4>
                <p className="text-sm text-gray-500">You're all caught up! Check back later for updates.</p>
              </div>
            ) : (
              <div className="divide-y divide-gray-50">
                {notifications.map((notification) => (
                  <div
                    key={notification.id}
                    onClick={() => handleNotificationClick(notification)}
                    className={`p-4 cursor-pointer hover:bg-gray-50 transition-all duration-200 group ${
                      notification.status === "Unread" ? "bg-blue-50/50 border-l-4 border-l-blue-500" : ""
                    }`}
                  >
                    <div className="flex items-start justify-between">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1">
                          {notification.status === "Unread" && (
                            <div className="w-2 h-2 bg-blue-500 rounded-full flex-shrink-0" />
                          )}
                          <h4 className={`text-sm font-medium truncate ${
                            notification.status === "Unread" ? "text-gray-900" : "text-gray-700"
                          }`}>
                            {notification.title}
                          </h4>
                        </div>
                        <NotificationMessage
                          message={notification.message}
                          className="text-sm text-gray-600 line-clamp-2 mb-2 leading-relaxed"
                        />
                        <p className="text-xs text-gray-500">
                          {formatDistanceToNow(new Date(notification.createdAt), { addSuffix: true })}
                        </p>
                      </div>
                      <div className="flex items-center gap-1 ml-3 opacity-0 group-hover:opacity-100 transition-opacity">
                        {notification.status === "Unread" && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              markAsReadMutation.mutate(notification.id);
                            }}
                            className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-100 rounded-md transition-colors"
                            title="Mark as read"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          onClick={(e) => handleDeleteNotification(e, notification.id)}
                          className="p-1.5 text-gray-400 hover:text-red-600 hover:bg-red-100 rounded-md transition-colors"
                          title="Delete notification"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Footer Actions */}
          {notifications.length > 0 && (
            <div className="px-6 py-3 bg-gray-50 border-t border-gray-100">
              <div className="flex items-center justify-between">
                <button
                  onClick={() => {
                    markAllAsReadMutation.mutate();
                  }}
                  disabled={markAllAsReadMutation.isPending}
                  className="flex items-center gap-2 text-sm text-blue-600 hover:text-blue-800 font-medium disabled:opacity-50 transition-colors"
                >
                  <CheckCheck className="w-4 h-4" />
                  {markAllAsReadMutation.isPending ? "Marking..." : "Mark all read"}
                </button>
                <button
                  onClick={() => {
                    router.push('/profile?tab=Notifications');
                    setIsOpen(false);
                  }}
                  className="text-sm text-gray-600 hover:text-gray-800 font-medium transition-colors"
                >
                  View all →
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default NotificationDropdown;
