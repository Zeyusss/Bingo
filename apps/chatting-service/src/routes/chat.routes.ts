import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import { requireCsrf } from "@packages/middleware/csrf";
import express from "express";
import { deleteMessage,
    fetchMessages,
    fetchSellerMessages,
    getSellerConversations,
    getUserConversations,
    newConversation
 } from "../controllers/chatting";
 import { hasUserAccount, isSeller } from "@packages/middleware/authorizeRoles";

 const router = express.Router();

// Row 485: the repo's double-submit check, scoped to the role each route already
// guards (packages/middleware/csrf.ts, the same wrappers admin-service,
// blog-service and seller-service build). The names are the ones
// scripts/check-route-guards.js reads, so a write added without one fails there
// instead of shipping the gap.
const userCsrf = requireCsrf(["user"]);
// Taking a message back is the one write both sides make: the handler picks the
// identity from the role the request acts as and refuses anything else, so the
// token has to be the one for whichever session the browser presented. It is
// named to two roles rather than left to default to all three, so an admin's
// token is not accepted on a buyer's or a seller's request.
const anyCsrf = requireCsrf(["user", "seller"]);

// Row 125: this route creates a conversation and its participant rows, so an
// authenticated loop here writes two collections per request. Thirty a minute per
// account, keyed on the account after the guards rather than on the address, so a
// shared carrier IP is not one bucket and a signed-in account cannot get a fresh
// one by changing network. Written inline at the registration, like row 299's
// limiter, because static analysis only counts one it can see built there.
 router.post(
   "/create-user-conversationGroup",
   isAuthenticated,
   hasUserAccount,
   userCsrf,
   rateLimit({
     windowMs: 60 * 1000,
     max: 30,
     store: new RedisRateLimitStore("conversation-create"),
     standardHeaders: true,
     legacyHeaders: false,
     keyGenerator: (req: any) =>
       `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
     message: {
       success: false,
       message: "Too many conversations started. Please wait a minute and try again.",
       retryAfter: 60,
     },
   }),
   newConversation,
 );
 router.get("/get-user-conversations",isAuthenticated,getUserConversations);
 router.get("/get-seller-conversations",isAuthenticated,isSeller,getSellerConversations);
 router.get("/get-messages/:conversationId",isAuthenticated,fetchMessages);
 router.get("/get-seller-messages/:conversationId",isAuthenticated,isSeller,fetchSellerMessages);
 router.delete("/message/:messageId",isAuthenticated,anyCsrf,deleteMessage);

 export default router;