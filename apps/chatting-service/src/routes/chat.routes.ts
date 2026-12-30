import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { accountRateLimitKey } from "@packages/middleware/accountRateLimitKey";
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
// The last write in this file with no limiter on it. The register row for it asks for a limiter on
// the message delete, keyed per account rather than per address; the number is not repeated here
// because the register is not in this tree and a reader cannot resolve it. Deleting a message
// writes the message row and the conversation's index, and an authenticated loop here
// is the same cost as the loop the create route above is limited for - so it carries
// the same shape rather than a name a reader has to go and find: thirty a minute per
// account, keyed on the account after the guards, and built inline at the registration
// because static analysis only counts a limiter it can see built there.
 router.delete(
   "/message/:messageId",
   isAuthenticated,
   anyCsrf,
   rateLimit({
     windowMs: 60 * 1000,
     max: 30,
     store: new RedisRateLimitStore("message-delete"),
     standardHeaders: true,
     legacyHeaders: false,
     // The account the guards put on the request, seller or buyer. `req.user` alone is unset for a
     // seller by construction (`isAuthenticated` writes `req.seller` for that role), so this key fell
     // to the address for every seller and shared one 30-a-minute bucket between every seller behind
     // one NAT. `accountRateLimitKey` reads whichever account the guard populated.
     keyGenerator: (req: any) => accountRateLimitKey(req),
     message: {
       success: false,
       message: "Too many messages withdrawn. Please wait a minute and try again.",
       retryAfter: 60,
     },
   }),
   deleteMessage,
 );

 export default router;