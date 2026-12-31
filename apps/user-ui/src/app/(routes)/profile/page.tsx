'use client';

import { unreadCountOf } from "@packages/utils/notification-count";
import { LAYER } from "@packages/utils/layers";
import { readRowsAsk } from "apps/user-ui/src/utils/notification-delete-ask";
import { orderReferenceOf } from "@packages/utils/order-number";
import { formatMoment } from "@packages/utils/date";
import { useQuery, useQueryClient } from '@tanstack/react-query';
import  useRequireAuth from 'apps/user-ui/src/hooks/useRequiredAuth';
import  QuickActionCard  from 'apps/user-ui/src/shared/components/cards/quick-action.card';
import  ChangePassword  from 'apps/user-ui/src/shared/components/change-password';
import  ShippingAddressSection  from 'apps/user-ui/src/shared/components/shippingAddress';
import  OrdersTable  from  'apps/user-ui/src/shared/components/tables/orders-table';
import { NotificationMessage } from 'apps/user-ui/src/shared/components/notifications/NotificationMessage';
import useUserOrders from 'apps/user-ui/src/hooks/useUserOrders';
import { useStore } from 'apps/user-ui/src/store';

import  ProfilePictureUpload  from 'apps/user-ui/src/shared/components/profile/ProfilePictureUpload';
import { 
  Award, 
  BadgeCheck, 
  Bell, 
  Camera, 
  CheckCircle, 
  Clock, 
  Edit3, 
  Gift, 
  Heart, 
  Inbox, 
  Lock, 
  LogOut, 
  MapPin, 
  PhoneCall, 
  Settings, 
  ShoppingBag, 
  User, 
  Users,
  Star,
  X,
  XCircle,
  Search,
  Filter
} from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useState, useEffect, useCallback, useRef, Suspense } from 'react';
import { useForm } from 'react-hook-form';
import { useMutation } from '@tanstack/react-query';
import axiosInstance from 'apps/user-ui/src/utils/axiosInstance';
import FollowingSection from 'apps/user-ui/src/shared/components/profile/FollowingSection';
import { readableEgp } from "@packages/utils/readable-amount";
import {
  deliveryClassOf,
  deliveryLabelOf,
} from "@packages/utils/delivery-status";
import { refundWordsFor } from 'apps/user-ui/src/shared/refund-status';
import { formatDay } from "@packages/utils/date";

const Page = () => {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-gradient-to-br from-gray-50 via-blue-50 to-indigo-100 flex items-center justify-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600"></div>
        </div>
      }
    >
      <ProfileContent />
    </Suspense>
  );
};

function ProfileContent() {
  const { user, isLoading } = useRequireAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState('Profile');
  const [isProfilePictureModalOpen, setIsProfilePictureModalOpen] = useState(false);
  const [isEditProfileModalOpen, setIsEditProfileModalOpen] = useState(false);


  const { data: notificationsData } = useQuery({
    queryKey: ['userNotifications'],
    queryFn: async () => {
      const response = await axiosInstance.get('/admin/api/get-user-notifications');
      return response.data;
    },
    enabled: !!user,
    refetchInterval: 30000,
  });

  // A count only when a read answered with one, held across a poll that answers nothing - the
  // rule the bell's badge has used since #1437. `|| 0` made a failed poll look like an empty
  // inbox, and the nav's badge then drew nothing, which is the same picture.
  const answeredCount = unreadCountOf(notificationsData);
  const lastAnsweredRef = useRef<number | null>(null);
  useEffect(() => {
    if (answeredCount !== null) lastAnsweredRef.current = answeredCount;
  }, [answeredCount]);
  const unreadCount = answeredCount ?? lastAnsweredRef.current;


  const {
    register,
    handleSubmit,
    reset,
    setValue,
    formState: { errors },
  } = useForm({
    defaultValues: {
      name: '',
      phone: '',
    },
  });


  const { mutate: updateProfile, isPending: isUpdating } = useMutation({
    mutationFn: async (data: { name: string; phone: string }) => {
      const response = await axiosInstance.put('/api/update-user-profile', data);
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['user'] });
      setIsEditProfileModalOpen(false);
      reset();
    },
    onError: (error) => {
      console.error('Failed to update profile:', error);
    },
  });


  const handleOpenEditModal = () => {
    if (user) {
      setValue('name', user.name || '');
      setValue('phone', user.phone || '');
    }
    setIsEditProfileModalOpen(true);
  };

  const onSubmitProfileEdit = (data: { name: string; phone: string }) => {
    updateProfile(data);
  };


  // The cards and the table read one list through one reader: two keys for one
  // list meant two requests per page load, and the page's own went out on bare
  // axios, which cannot refresh a session the way the app's instance does.
  const { orders } = useUserOrders(!!user);
  const totalOrders = orders.length || 0;
  // The strip counts the order's life, from the stage the list's own fold produces: in
  // progress, completed (delivered) and cancelled, which together are the order count.
  // It used to count the deliveryStatus column - "in progress" was everything not Delivered
  // and not Cancelled, "completed" was Delivered - so a delivered order that a case later
  // refunded counted as completed, a cancelled order counted as neither, and the two numbers
  // did not add up to the orders on the page. That is the column answering while the list
  // under it answered from the fold (row 893 kept the word honest; this keeps the count so).
  const inProgressOrders = orders.filter((order: any) => order.orderStage === "in_progress").length;
  const completedOrders = orders.filter((order: any) => order.orderStage === "completed").length;
  const cancelledOrders = orders.filter((order: any) => order.orderStage === "cancelled").length;
  const recentOrders = orders.slice(0, 3) || [];

  useEffect(() => {
    const tab = searchParams.get('tab');
    if (tab) {
      setActiveTab(tab);
    }
  }, [searchParams]);

  const logOutHandler = useCallback(async () => {
    await axiosInstance.post("/api/logout-user").then(() => {
      queryClient.invalidateQueries({ queryKey: ["user"] });
      const { clearSessionData } = useStore.getState();
      clearSessionData();
      router.push("/login");
    });
  }, [queryClient, router]);


  const NavItem = ({ icon: Icon, label, isActive, onClick, danger = false, badge }: any) => (
    <button
      onClick={onClick}
      className={`w-full flex items-center gap-3 px-4 py-3 rounded-lg text-left transition-all duration-200 ${
        isActive
          ? 'bg-blue-50 text-blue-700 border-l-4 border-blue-700'
          : danger
          ? 'text-red-600 hover:bg-red-50'
          : 'text-gray-700 hover:bg-gray-50'
      }`}
    >
      <Icon className={`w-5 h-5 ${isActive ? 'text-blue-700' : danger ? 'text-red-600' : 'text-gray-500'}`} />
      <span className="font-medium">{label}</span>
      {badge && badge > 0 && (
        <span
          // No role="status" here: the root layout mounts the bell on every page, and its announcer
          // is a live region that fills on a count change. Two regions carrying the same sentence
          // and changing on the same refetch is a sentence a reader may hear twice. The label stays,
          // so the count is still words rather than a bare number.
          data-testid="profile-nav-badge"
          aria-label={`${badge > 99 ? "More than 99" : badge} unread notification${badge === 1 ? "" : "s"}`}
          className="ml-auto bg-red-500 text-white text-xs font-bold px-2 py-1 rounded-full min-w-[20px] text-center"
        >
          {badge > 99 ? '99+' : badge}
        </span>
      )}
    </button>
  );

  // `testId` because the strip is a measured surface now: its three buckets have to add up to
  // the order count, and a title-only lookup finds the same word on the rows below the strip.
  const StatCard = ({ icon: Icon, title, value, color, trend, testId }: any) => (
    <div data-testid={testId} className="bg-white rounded-xl shadow-sm border border-gray-200 p-6 hover:shadow-md transition-shadow">
      <div className="flex items-center gap-4 mb-4">
        <div className={`p-3 rounded-lg ${
          color === 'blue' ? 'bg-blue-100' : 
          color === 'green' ? 'bg-green-100' : 
          color === 'orange' ? 'bg-orange-100' : 'bg-gray-100'
        }`}>
          <Icon className={`w-6 h-6 ${
            color === 'blue' ? 'text-blue-600' : 
            color === 'green' ? 'text-green-600' : 
            color === 'orange' ? 'text-orange-600' : 'text-gray-600'
          }`} />
        </div>
        <div className="flex-1">
          <h3 className="text-2xl font-bold text-gray-900 mb-1">{value}</h3>
          <p className="text-gray-600 text-sm">{title}</p>
        </div>
        {trend && (
          <span className={`text-sm font-medium ${trend.isPositive ? 'text-green-600' : 'text-red-600'}`}>
            {trend.value}
          </span>
        )}
      </div>
    </div>
  );

  const Section = ({ title, children, action }: any) => (
    <div className="bg-white rounded-xl shadow-sm border border-gray-200">
      <div className="flex items-center justify-between p-6 border-b border-gray-100">
        <h2 className="text-xl font-semibold text-gray-900">{title}</h2>
        {action}
      </div>
      <div className="p-6">{children}</div>
    </div>
  );

  const Info = ({ label, value, icon: Icon }: any) => (
    <div className="flex items-center justify-between py-3 border-b border-gray-100 last:border-b-0">
      <div className="flex items-center gap-3">
        <Icon className="w-4 h-4 text-gray-500" />
        <span className="text-gray-600">{label}</span>
      </div>
      <span className="font-medium text-gray-900">{value || 'Not provided'}</span>
    </div>
  );

  
  const NotificationsSection = () => {
    const [searchQuery, setSearchQuery] = useState("");
    const [statusFilter, setStatusFilter] = useState("all");
    const [currentPage, setCurrentPage] = useState(1);

   
    const markAllAsReadMutation = useMutation({
      mutationFn: async () => {
        await axiosInstance.patch('/admin/api/user-notifications/mark-all-read');
      },
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: ['user-notifications'] });
        queryClient.invalidateQueries({ queryKey: ['unread-notifications'] });
        queryClient.invalidateQueries({ queryKey: ['recent-notifications'] });
      },
    });

    
    const deleteNotificationMutation = useMutation({
      mutationFn: async (notificationId: string) => {
        await axiosInstance.delete(`/admin/api/user-notifications/${notificationId}`);
      },
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: ['user-notifications'] });
        queryClient.invalidateQueries({ queryKey: ['unread-notifications'] });
        queryClient.invalidateQueries({ queryKey: ['recent-notifications'] });
      },
    });

    
    const deleteAllReadMutation = useMutation({
      mutationFn: async () => {
        await axiosInstance.delete('/admin/api/user-notifications/delete-all-read');
      },
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: ['user-notifications'] });
        queryClient.invalidateQueries({ queryKey: ['unread-notifications'] });
        queryClient.invalidateQueries({ queryKey: ['recent-notifications'] });
      },
    });

    
    const markAsReadMutation = useMutation({
      mutationFn: async (notificationId: string) => {
        const res = await axiosInstance.patch(`/admin/api/user-notifications/${notificationId}/read`);
        return res.data;
      },
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: ['user-notifications'] });
        queryClient.invalidateQueries({ queryKey: ['unread-notifications'] });
      },
    });

    
    const { data: notificationData, isLoading, error } = useQuery({
      queryKey: ["user-notifications", currentPage, statusFilter],
      queryFn: async () => {
        const params = new URLSearchParams({
          page: currentPage.toString(),
          limit: "10",
        });
        
        if (statusFilter !== "all") {
          params.append("status", statusFilter);
        }
        
        const res = await axiosInstance.get(`/admin/api/get-user-notifications?${params}`);
        return res.data;
      },
    });

    const notifications = notificationData?.data || [];
    const meta = notificationData?.meta || { 
      totalNotifications: 0, 
      currentPage: 1, 
      totalPages: 0, 
      unreadCount: 0,
      readCount: 0
    };
    // One number, read from the server, for the sentence and the button's guard. It is the server's
    // count of this buyer's rows whose status is exactly "Read" - the predicate the delete uses,
    // counted outside the list's filters - so the sentence cannot promise a number the delete does
    // not take, and the guard cannot be about a different set from the one the click removes. The
    // guard used to be `totalNotifications - unreadCount`, which is the filtered page's arithmetic:
    // with a status filter on it described a set the delete never touches.
    const readCount = meta.readCount ?? 0;

    // The delete has no undo - the route is a deleteMany, not a soft delete - and it takes every
    // read row on the account, so it is asked before it runs, and it says how many it will take and
    // whose they are. The sentence and the button's disabled state come from one function, so they
    // cannot drift apart; declining returns before the mutation, so no request is made at all -
    // not a narrower one.
    const ask = readRowsAsk(readCount);
    const canDeleteAllRead = ask !== null;
    const deleteAllRead = () => {
      if (!ask) return;
      if (!window.confirm(ask)) return;
      deleteAllReadMutation.mutate();
    };


    const filteredNotifications = notifications.filter((notification: any) => {
      const matchesSearch = searchQuery === "" || 
        notification.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
        notification.message.toLowerCase().includes(searchQuery.toLowerCase());
      
      const matchesStatus = statusFilter === "all" || notification.status === statusFilter;
      
      return matchesSearch && matchesStatus;
    });

    // The same moment rule as the seller's notification list, from the same formatter: a
    // notification happened at an instant, so it is read in the reader's own clock at the
    // product's 24-hour format. The private helper here pinned "en-US" and left the zone to the
    // machine, so two buyers saw two different times for one row.
    const formatDate = (dateString: string) => formatMoment(dateString);

    return (
      <Section 
        title="Notifications"
        action={
          <div className="flex gap-2">
            <button
              onClick={() => markAllAsReadMutation.mutate()}
              disabled={markAllAsReadMutation.isPending || meta.unreadCount === 0}
              className="px-3 py-1 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {markAllAsReadMutation.isPending ? 'Marking...' : 'Mark All Read'}
            </button>
            <button
              onClick={deleteAllRead}
              disabled={deleteAllReadMutation.isPending || !canDeleteAllRead}
              className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
            >
              {deleteAllReadMutation.isPending ? "Deleting..." : "Delete All Read"}
            </button>
          </div>
        }
      >
        {/* Stats */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
          <div className="bg-blue-50 rounded-lg p-4">
            <div className="flex items-center">
              <Bell className="h-8 w-8 text-blue-600" />
              <div className="ml-3">
                <p className="text-sm font-medium text-blue-900">Total</p>
                <p className="text-2xl font-bold text-blue-900">{meta.totalNotifications}</p>
              </div>
            </div>
          </div>
          <div className="bg-orange-50 rounded-lg p-4">
            <div className="flex items-center">
              <div className="h-8 w-8 bg-orange-100 rounded-full flex items-center justify-center">
                <div className="h-3 w-3 bg-orange-600 rounded-full"></div>
              </div>
              <div className="ml-3">
                <p className="text-sm font-medium text-orange-900">Unread</p>
                <p className="text-2xl font-bold text-orange-900">{meta.unreadCount}</p>
              </div>
            </div>
          </div>
        </div>

        {/* Filters */}
        <div className="bg-gray-50 rounded-lg p-4 mb-6">
          <div className="flex flex-col sm:flex-row gap-4 items-start sm:items-center">
            {/* Search */}
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 h-4 w-4" />
              <input
                type="text"
                placeholder="Search notifications..."
                className="pl-10 pr-4 py-2 w-full border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>

            {/* Status Filter */}
            <div className="flex items-center gap-2">
              <Filter className="h-4 w-4 text-gray-400" />
              <select
                className="border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="all">All Status</option>
                <option value="Unread">Unread</option>
                <option value="Read">Read</option>
              </select>
            </div>
          </div>
        </div>

        {/* Notifications List */}
        <div className="bg-white rounded-lg border border-gray-200">
          {isLoading ? (
            <div className="p-8 text-center">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto"></div>
              <p className="text-gray-600 mt-2">Loading notifications...</p>
            </div>
          ) : error ? (
            <div className="p-8 text-center">
              <p className="text-red-600">Error loading notifications. Please try again.</p>
            </div>
          ) : filteredNotifications.length === 0 ? (
            <div className="p-8 text-center">
              <Bell className="h-12 w-12 text-gray-300 mx-auto mb-4" />
              <p className="text-gray-600 text-lg font-medium">No notifications found</p>
              <p className="text-gray-500 mt-1">
                {searchQuery ? "Try adjusting your search terms" : "You're all caught up!"}
              </p>
            </div>
          ) : (
            <div className="divide-y divide-gray-200">
              {filteredNotifications.map((notification: any) => (
                <div
                  key={notification.id}
                  className={`p-4 hover:bg-gray-50 transition-colors cursor-pointer ${
                    notification.status === "Unread" ? "bg-blue-50" : ""
                  }`}
                  onClick={() => {
                    if (notification.status === "Unread") {
                      markAsReadMutation.mutate(notification.id);
                    }
                    if (notification.redirect_link) {
                      router.push(notification.redirect_link);
                    }
                  }}
                >
                  <div className="flex items-start justify-between">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-2">
                        {notification.status === "Unread" && (
                          <div className="h-2 w-2 bg-blue-600 rounded-full"></div>
                        )}
                        <h3 className="text-sm font-medium text-gray-900 truncate">
                          {notification.title}
                        </h3>
                      </div>
                      <NotificationMessage
                        message={notification.message}
                        className="text-sm text-gray-600 mb-2"
                      />
                      <div className="flex items-center justify-between text-xs text-gray-500">
                        <span>{formatDate(notification.createdAt)}</span>
                        <span className={`px-2 py-1 rounded-full ${
                          notification.status === "Unread" 
                            ? "bg-orange-100 text-orange-800" 
                            : "bg-green-100 text-green-800"
                        }`}>
                          {notification.status}
                        </span>
                      </div>
                    </div>
                    <div className="flex flex-col gap-1 ml-4">
                      {notification.status === "Unread" && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            markAsReadMutation.mutate(notification.id);
                          }}
                          disabled={markAsReadMutation.isPending}
                          className="p-1 text-blue-600 hover:bg-blue-50 rounded transition-colors"
                          title="Mark as read"
                        >
                          <CheckCircle className="w-4 h-4" />
                        </button>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteNotificationMutation.mutate(notification.id);
                        }}
                        disabled={deleteNotificationMutation.isPending}
                        className="p-1 text-red-600 hover:bg-red-50 rounded transition-colors"
                        title="Delete notification"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
          {meta.totalPages > 1 && (
            <div className="px-4 py-3 border-t border-gray-200 flex items-center justify-between">
              <div className="text-sm text-gray-700">
                Showing page {meta.currentPage} of {meta.totalPages}
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => setCurrentPage(Math.max(1, currentPage - 1))}
                  disabled={currentPage === 1}
                  className="px-3 py-1 border border-gray-300 rounded text-sm hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Previous
                </button>
                <button
                  onClick={() => setCurrentPage(Math.min(meta.totalPages, currentPage + 1))}
                  disabled={currentPage === meta.totalPages}
                  className="px-3 py-1 border border-gray-300 rounded text-sm hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      </Section>
    );
  };

  const OrderCard = ({ order }: any) => {
    // The status word is the order's own headline, from the same field of the same payload
    // the orders table below prints. This card led with the delivery chip and put the refund
    // word under it, so one order read "Ordered" here and "Payment disputed" in the table
    // beside it - the contradiction #1634 removed, still standing three inches away. The
    // headline's label is the whole answer now, and the derived refund word is dropped where
    // it exists: printing both would be the same word twice.
    const deliveryWord = deliveryLabelOf(order.deliveryStatus);
    const headline = order?.orderHeadline ?? null;
    const statusWord = headline?.label ?? deliveryWord;
    // The chip keeps its delivery colour only while it is still saying a delivery word. A
    // money or problem word in a green "Delivered" chip would be the same mistake in colour.
    const chipClass = statusWord === deliveryWord
      ? deliveryClassOf(order.deliveryStatus)
      : 'bg-gray-100 text-gray-700 border-gray-200';
    const refundWords = headline ? null : refundWordsFor(order);
    // A label the reader took from the row's own record rather than from a live state reads as
    // progress it cannot show: "Ordered" on a row with no history is the step the record states,
    // not the first step of a story. The card keeps the chip and prints the reader's sentence
    // under it - for that arm only, so an ordinary row keeps the layout it has (row 2873).
    //
    // The arm is named by the payload's own field and by nothing else. There is no fallback on the
    // sentence's words: a comparison across the deployment boundary would go quiet the first time
    // the service changed one of them while a browser held an older bundle, and it would go quiet
    // without an error, which is the state this row was filed about.
    //
    // The cost, named here so it is a decision and not a surprise: a bundle older than the field
    // prints nothing on this card until it is redeployed, for one deploy after the field ships.
    const recordStepSentence = headline?.recordStep === true ? headline.sentence : null;
    return (
    <div className="flex items-center justify-between p-4 bg-gray-50 rounded-lg hover:bg-gray-100 transition-colors">
      <div className="flex items-center gap-4">
        <div className="w-12 h-12 bg-blue-100 rounded-lg flex items-center justify-center">
          <ShoppingBag className="w-6 h-6 text-blue-600" />
        </div>
        <div>
          {/* The short number, or the old fragment for a row written before the numbers
              existed. This card printed eight hex characters while the table beside it
              printed ORD-1042, which is two names for one order on one screen - and the
              hex is the thing this change exists to stop putting in front of a buyer. */}
          <p className="font-semibold text-gray-900">Order {orderReferenceOf(order)}</p>
          <p className="text-gray-600 text-sm">{formatDay(order.createdAt)}</p>
        </div>
      </div>
      <div className="text-right">
        <p className="font-semibold text-gray-900 mb-1">{readableEgp(order.total)}</p>
        {/* One word for the order, the headline's. The delivery colour still comes from the
            shared map, so a Packed order says Packed in its own colour and a row with no
            status says Ordered rather than a state the server never set (row 893). */}
        <span
          data-testid="recent-order-status"
          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border ${chipClass}`}
        >
          {statusWord}
        </span>
        {refundWords && (
          <p className="text-xs text-gray-600 mt-1">{refundWords}</p>
        )}
        {recordStepSentence && (
          <p data-testid="recent-order-record-step" className="text-xs text-gray-600 mt-1">
            {recordStepSentence}
          </p>
        )}
      </div>
    </div>
    );
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-gray-50 via-blue-50 to-indigo-100 flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto mb-4"></div>
          <p className="text-gray-600">Loading your profile...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white">
      <div className="mx-auto px-4 py-8">
        <div className="flex flex-col lg:flex-row gap-8">
          <div className="lg:w-1/4">
            <div className="bg-white rounded-2xl shadow-lg p-6 sticky top-8">
              <div className="text-center mb-6">
                <div className="relative inline-block group">
                  <img
                    src={user?.avatar?.url || "https://ik.imagekit.io/w7lwh7wre/profile.webp?updatedAt=1754240423756"}
                    alt="Profile"
                    className="w-24 h-24 rounded-full object-cover border-4 border-white shadow-lg group-hover:shadow-xl transition-shadow"
                  />
                  <button 
                    onClick={() => setIsProfilePictureModalOpen(true)}
                    className="absolute bottom-0 right-0 bg-blue-600 text-white p-2 rounded-full shadow-lg hover:bg-blue-700 transition-all duration-200 hover:scale-110"
                  >
                    <Camera className="w-4 h-4" />
                  </button>
                </div>
                <h2 className="text-xl font-bold text-gray-900 mt-4">{user?.name}</h2>
                <p className="text-gray-600">{user?.email}</p>
                <div className="flex items-center justify-center gap-2 mt-2">
                  <BadgeCheck className="w-4 h-4 text-blue-600" />
                  <span className="text-sm text-blue-600 font-medium">Verified Account</span>
                </div>
              </div>
              <nav className="space-y-2">
                <NavItem
                  icon={User}
                  label="Profile"
                  isActive={activeTab === "Profile"}
                  onClick={() => setActiveTab("Profile")}
                />
                <NavItem
                  icon={ShoppingBag}
                  label="My Orders"
                  isActive={activeTab === "My Orders"}
                  onClick={() => setActiveTab("My Orders")}
                />
                <NavItem
                  icon={Heart}
                  label="Wishlist"
                  isActive={activeTab === "Wishlist"}
                  onClick={() => router.push('/wishlist')}
                />
                <NavItem
                  icon={Inbox}
                  label="Inbox"
                  isActive={activeTab === "Inbox"}
                  onClick={() => router.push('/inbox')}
                />
                <NavItem
                  icon={Bell}
                  label="Notifications"
                  isActive={activeTab === "Notifications"}
                  onClick={() => setActiveTab("Notifications")}
                  badge={unreadCount}
                />
                <NavItem
                  icon={Users}
                  label="Following"
                  isActive={activeTab === "Following"}
                  onClick={() => setActiveTab("Following")}
                />
                <NavItem
                  icon={MapPin}
                  label="Shipping Address"
                  isActive={activeTab === "Shipping Address"}
                  onClick={() => setActiveTab("Shipping Address")}
                />
                <NavItem
                  icon={Lock}
                  label="Change Password"
                  isActive={activeTab === "Change Password"}
                  onClick={() => setActiveTab("Change Password")}
                />
                <div className="border-t pt-4 mt-4">
                  <NavItem
                    icon={LogOut}
                    label="Logout"
                    isActive={false}
                    onClick={()=> logOutHandler()}
                    danger={true}
                  />
                </div>
              </nav>
            </div>
          </div>
          <div className="lg:w-1/2">
            {activeTab === "Profile" && (
              <div className="space-y-6">
                {/* Four tiles rather than three: the three buckets add up to the total, and
                    a strip that folded cancelled orders into one of the others to keep the
                    layout would be the same defect in a quieter form. Two across at sm and
                    up, one column on a phone, so no tile is ever squeezed off the card. */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                  <StatCard
                    icon={ShoppingBag}
                    title="Total Orders"
                    testId="tile-total"
                    value={totalOrders}
                    color="blue"
                  />
                  <StatCard
                    icon={Clock}
                    title="In progress"
                    testId="tile-in-progress"
                    value={inProgressOrders}
                    color="orange"
                  />
                  <StatCard
                    icon={CheckCircle}
                    title="Completed"
                    testId="tile-completed"
                    value={completedOrders}
                    color="green"
                  />
                  <StatCard
                    icon={XCircle}
                    title="Cancelled"
                    testId="tile-cancelled"
                    value={cancelledOrders}
                    color="gray"
                  />
                </div>
                <Section 
                  title="Account Information"
                  action={
                    <button 
                      onClick={handleOpenEditModal}
                      className="flex items-center gap-2 text-blue-600 hover:text-blue-700 transition-colors"
                    >
                      <Edit3 className="w-4 h-4" />
                      <span className="text-sm font-medium">Edit</span>
                    </button>
                  }
                >
                  <div className="space-y-1">
                    <Info label="Full Name" value={user?.name} icon={User} />
                    <Info label="Email Address" value={user?.email} icon={Inbox} />
                    <Info label="Phone Number" value={user?.phone} icon={PhoneCall} />
                    <Info label="Member Since" value={user?.createdAt ? formatDay(user.createdAt) : 'N/A'} icon={BadgeCheck} />
                  </div>
                </Section>
                <Section title="Recent Orders">
                  {recentOrders.length > 0 ? (
                    <div className="space-y-4">
                      {recentOrders.map((order: any) => (
                        <OrderCard key={order.id} order={order} />
                      ))}
                      <div className="text-center pt-4">
                        <button 
                          onClick={() => setActiveTab("My Orders")}
                          className="text-blue-600 hover:text-blue-700 font-medium text-sm transition-colors"
                        >
                          View All Orders →
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="text-center py-8">
                      <ShoppingBag className="w-12 h-12 text-gray-300 mx-auto mb-4" />
                      <p className="text-gray-500">No orders yet</p>
                      <button 
                        onClick={() => router.push('/')}
                        className="mt-2 text-blue-600 hover:text-blue-700 font-medium text-sm transition-colors"
                      >
                        Start Shopping
                      </button>
                    </div>
                  )}
                </Section>
              </div>
            )}

            {activeTab === "My Orders" && (
              <Section title="My Orders">
                <OrdersTable enabled={!!user} />
              </Section>
            )}

            {activeTab === "Notifications" && (
              <NotificationsSection />
            )}

            {activeTab === "Following" && (
              <FollowingSection />
            )}

            {activeTab === "Shipping Address" && (
              <Section title="Shipping Address">
                <ShippingAddressSection />
              </Section>
            )}

            {activeTab === "Change Password" && (
              <Section title="Change Password">
                <ChangePassword />
              </Section>
            )}
          </div>
          <div className="lg:w-1/4">
            <div className="bg-white rounded-2xl shadow-lg p-6 sticky top-8">
              <h3 className="text-lg font-semibold text-gray-900 mb-6 flex items-center gap-2">
                <Star className="w-5 h-5 text-yellow-500" />
                Quick Actions
              </h3>
              <div className="space-y-4">
                <QuickActionCard
                  Icon={Heart}
                  title="Wishlist"
                  description="View your saved items and favorites"
                  color="red"
                />
                <QuickActionCard
                  Icon={Gift}
                  title="Rewards"
                  description="Check your loyalty points and rewards"
                  color="purple"
                />
                <QuickActionCard
                  Icon={Settings}
                  title="Account Settings"
                  description="Manage your preferences and privacy"
                  color="gray"
                />
                <QuickActionCard
                  Icon={Award}
                  title="Achievements"
                  description="View your shopping milestones"
                  color="yellow"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
      <ProfilePictureUpload
        isOpen={isProfilePictureModalOpen}
        onClose={() => setIsProfilePictureModalOpen(false)}
        currentAvatar={user?.avatar?.url}
        onUploadSuccess={() => {
          queryClient.invalidateQueries({ queryKey: ['user'] });
          setIsProfilePictureModalOpen(false);
        }}
      />
      {isEditProfileModalOpen && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 flex justify-center items-center p-4"
          style={{ zIndex: LAYER.modal }}
        >
          <div className="bg-white w-full max-w-md rounded-xl shadow-2xl relative">
            <button
              onClick={() => setIsEditProfileModalOpen(false)}
              className="absolute top-4 right-4 text-gray-400 hover:text-gray-600 transition-colors"
            >
              <X className="h-6 w-6" />
            </button>
            <div className="p-6 border-b border-gray-200">
              <h3 className="text-xl font-semibold text-gray-800">
                Edit Profile
              </h3>
              <p className="text-sm text-gray-500 mt-1">
                Update your name and phone number
              </p>
            </div>
            <form onSubmit={handleSubmit(onSubmitProfileEdit)} className="p-6 space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Full Name *
                </label>
                <input
                  type="text"
                  placeholder="Enter your full name"
                  {...register("name", { 
                    required: "Name is required",
                    minLength: {
                      value: 2,
                      message: "Name must be at least 2 characters"
                    }
                  })}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors"
                />
                {errors.name && (
                  <p className="text-red-500 text-xs mt-1">
                    {errors.name.message}
                  </p>
                )}
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Phone Number *
                </label>
                <input
                  type="tel"
                  placeholder="+1 (555) 123-4567"
                  {...register("phone", {
                    required: "Phone number is required",
                    pattern: {
                      value: /^(\+?[1-9]\d{6,14}|0?1[0125]\d{8})$/,
                      message: "Invalid phone number format",
                    },
                  })}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors"
                />
                {errors.phone && (
                  <p className="text-red-500 text-xs mt-1">
                    {errors.phone.message}
                  </p>
                )}
              </div>
              <div className="flex gap-3 pt-4">
                <button
                  type="button"
                  onClick={() => setIsEditProfileModalOpen(false)}
                  className="flex-1 border border-gray-300 text-gray-700 py-2 px-4 rounded-lg hover:bg-gray-50 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isUpdating}
                  className="flex-1 text-white bg-blue-600 py-2 px-4 rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isUpdating ? "Saving..." : "Save Changes"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default Page;
