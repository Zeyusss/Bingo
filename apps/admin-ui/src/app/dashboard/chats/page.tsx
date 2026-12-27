"use client";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { readStateOf, readStateHasAnswer } from "@packages/utils/query-read-state";

import { clampPage } from "@packages/utils/list-page";
import { messageBody, UNSHOWABLE } from "@packages/utils/message-content";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { Button, Input, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "packages/ui";
import { formatMoment } from "@packages/utils/date";
import { LAYER } from "@packages/utils/layers";

type Chat = {
  conversationId: string;
  customer: { id: string; name: string; email: string } | null;
  seller: { id: string; name: string; shopName: string | null } | null;
  messageCount: number;
  // The read returns whatever was stored, which is not always text: rows written
  // before the socket and consumer shape checks existed are still returned.
  lastMessage: { content: unknown; deleted: boolean; senderType: string; createdAt: string } | null;
  updatedAt: string;
};
type Message = {
  id: string;
  senderType: string;
  content: unknown;
  attachments: string[];
  createdAt: string;
  deleted: boolean;
};
// The list preview. An empty body means the message was an attachment, and the
// row says so; a body that is not text is not an attachment, and calling it one
// would be a guess dressed as a fact.
const previewLine = (content: unknown): string =>
  typeof content === "string" ? content || "(attachment)" : UNSHOWABLE;

type Pagination = { total: number; page: number; limit: number; totalPages: number };

const ChatsPage = () => {
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<Chat | null>(null);

  const list = useQuery<{ chats: Chat[]; pagination: Pagination }>({
    queryKey: ["admin-chats", q, page],
    queryFn: async () => {
      const res = await axiosInstance.get(`/admin/api/chats?page=${page}&limit=20&q=${encodeURIComponent(q)}`);
      return res.data;
    },
    staleTime: 1000 * 30,
  });

  // What the read has answered, asked once. `list.isLoading` is `isPending && isFetching`, so a
  // paused read is neither loading nor errored: the empty arm below printed "No chats found" about
  // a list nobody had read, which reads as a fact about the shop's conversations.
  const readState = readStateOf(
    { isPending: list.isPending, isLoading: list.isLoading, isError: list.isError, fetchStatus: list.fetchStatus, data: list.data },
    (payload: any) => !(payload?.chats?.length),
  );

  const thread = useQuery<{ messages: Message[] }>({
    queryKey: ["admin-chat-messages", open?.conversationId],
    enabled: Boolean(open),
    queryFn: async () => {
      const res = await axiosInstance.get(`/admin/api/chats/${open!.conversationId}/messages?limit=200`);
      return res.data;
    },
  });

  const chats = list.data?.chats ?? [];
  const pagination = list.data?.pagination ?? { total: 0, page: 1, limit: 20, totalPages: 1 };
  // A page can sit past the end when the data behind it shrinks; clamp on the
  // fetched total only, so a page change is never cancelled by the empty fallback.
  useEffect(() => {
    clampPage(page, list.data?.pagination?.totalPages, setPage);
  }, [page, list.data?.pagination?.totalPages]);

  return (
    <div className="p-6 space-y-6">
      <div className="bg-white border-b border-gray-200 shadow-sm rounded-md px-6 py-4">
        <h1 className="text-2xl font-bold text-gray-900">Chats</h1>
        <p className="text-sm text-gray-600">
          Every customer and seller conversation. Opening one is recorded in the admin audit trail.
        </p>
      </div>

      <form
        className="flex gap-2 max-w-xl"
        onSubmit={(e) => { e.preventDefault(); setPage(1); setQ(search.trim()); }}
      >
        <Input
          placeholder="Search a customer name, email or shop"
          value={search}
          onChange={(e: any) => setSearch(e.target.value)}
        />
        <Button type="submit">Search</Button>
      </form>

      <div className="bg-white rounded-md shadow-sm border border-gray-200 overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Customer</TableHead>
              <TableHead>Shop</TableHead>
              <TableHead>Last message</TableHead>
              <TableHead className="text-center">Messages</TableHead>
              <TableHead className="text-center">Last activity</TableHead>
              <TableHead className="text-center">Open</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {readState === "reading" ? (
              <TableRow><TableCell colSpan={6} className="text-center py-8">Loading chats...</TableCell></TableRow>
            ) : readState === "paused" ? (
              <TableRow>
                <TableCell colSpan={6} className="text-center py-8 text-gray-500">
                  This list has not been read yet. Nothing has gone wrong with it: the request is
                  waiting for a connection, and the chats will appear on their own when one returns.
                </TableCell>
              </TableRow>
            ) : readState === "failed" ? (
              <TableRow>
                <TableCell colSpan={6} className="text-center py-8 text-red-600" role="alert">
                  Could not load chats.{" "}
                  <button type="button" className="underline" onClick={() => list.refetch()}>Try again</button>
                </TableCell>
              </TableRow>
            ) : readStateHasAnswer(readState) && chats.length === 0 ? (
              <TableRow><TableCell colSpan={6} className="text-center py-8 text-gray-500">No chats found</TableCell></TableRow>
            ) : (
              chats.map((chat) => (
                <TableRow key={chat.conversationId}>
                  <TableCell>
                    <div className="text-sm text-gray-900">{chat.customer?.name ?? "Unknown customer"}</div>
                    <div className="text-xs text-gray-500">{chat.customer?.email}</div>
                  </TableCell>
                  <TableCell className="text-sm text-gray-900">{chat.seller?.shopName ?? chat.seller?.name ?? "Unknown shop"}</TableCell>
                  <TableCell className={`text-sm max-w-xs truncate ${chat.lastMessage && !chat.lastMessage.deleted && previewLine(chat.lastMessage.content) === UNSHOWABLE ? "italic text-gray-500" : "text-gray-700"}`}>
                    {chat.lastMessage ? (chat.lastMessage.deleted ? "(message taken back)" : previewLine(chat.lastMessage.content)) : "No messages"}
                  </TableCell>
                  <TableCell className="text-center">{chat.messageCount}</TableCell>
                  <TableCell className="text-center text-sm text-gray-700">{formatMoment(chat.updatedAt)}</TableCell>
                  <TableCell className="text-center">
                    <Button variant="outline" size="sm" onClick={() => setOpen(chat)}>View</Button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <div className="flex justify-center items-center gap-2">
        <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</Button>
        <span className="text-sm">Page {pagination.page} of {pagination.totalPages} ({pagination.total} chats)</span>
        <Button variant="outline" size="sm" disabled={page >= pagination.totalPages} onClick={() => setPage((p) => p + 1)}>Next</Button>
      </div>

      {open && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center" style={{ zIndex: LAYER.modal }} role="dialog" aria-label="Conversation">
          <div className="bg-white rounded-xl max-w-2xl w-full mx-4 max-h-[85vh] flex flex-col shadow-2xl">
            <div className="flex justify-between items-center px-5 py-3 border-b">
              <div>
                <div className="font-semibold text-gray-900">
                  {open.customer?.name ?? "Customer"} and {open.seller?.shopName ?? open.seller?.name ?? "shop"}
                </div>
                <div className="text-xs text-gray-500">{open.messageCount} messages</div>
              </div>
              <Button variant="outline" size="sm" onClick={() => setOpen(null)}>Close</Button>
            </div>
            <div className="p-4 overflow-y-auto space-y-2" data-testid="thread">
              {thread.isLoading && <p className="text-sm text-gray-500">Loading messages...</p>}
              {(thread.data?.messages ?? []).map((m) => (
                <div key={m.id} className={`flex ${m.senderType === "seller" ? "justify-end" : "justify-start"}`}>
                  <div className={`max-w-[75%] rounded-lg px-3 py-2 text-sm ${m.senderType === "seller" ? "bg-blue-50" : "bg-gray-100"}`}>
                    <div className="text-xs text-gray-500 mb-1">
                      {m.senderType === "seller" ? "Seller" : "Customer"} · {formatMoment(m.createdAt)}
                    </div>
                    {m.deleted ? (
                      <span className="italic text-red-600">
                        Taken back by the sender
                        {typeof m.content === "string" && m.content ? `: ${m.content}` : ""}
                      </span>
                    ) : (
                      // A body that is null or not text is a message that exists
                      // and cannot be read. An empty bubble would say the buyer
                      // sent nothing, which is a claim about the message the
                      // admin cannot verify from this screen.
                      <span className={messageBody(m.content) === UNSHOWABLE ? "italic text-gray-500" : ""}>
                        {messageBody(m.content)}
                      </span>
                    )}
                    {m.attachments?.length > 0 && <div className="text-xs text-gray-500 mt-1">{m.attachments.length} attachment(s)</div>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ChatsPage;
