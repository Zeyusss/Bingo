import express, { Router } from 'express';
import {
  addUserAddress,
  createShop,
  createStripeConnectLink,
  deleteUserAddress,
  editUserAddress,
  getSeller,
  getStripeConnectStatus,
  getUser,
  getUserAddresses,
  loginSeller,
  refreshToken,
  registerSeller,
  sellerForgetPassword,
  sellerResetPassword,
  setDefaultUserAddress,
  updateUserPassword,
  updateSellerPassword,
  userForgetPassword,
  userLogin,
  userRegistration,
  userResetPassword,
  verifySeller,
  verifySellerForgetPasswordOtp,
  verifyUserForgetPasswordOtp,
  verifyUserRegistrationOtp,
  loginAdmin,
  getLoggedInAdmin,
  logoutUser,
  logoutSeller,
  uploadUserImage,
  getProfilePictureEligibility,
  updateUserProfilePicture,
  updateUserProfilePhone,
  updateUserProfile,
  followShop,
  unfollowShop,
  getUserFollowedShops,
} from '../controllers/auth';
import { issueCsrfCookie, requireCsrf } from '@packages/middleware/csrf';
import isAuthenticated from '@packages/middleware/isAuthenticated';
import isAuthenticatedFresh from '@packages/middleware/isAuthenticatedFresh';
import { hasUserAccount, isSeller } from '@packages/middleware/authorizeRoles';
import { changePasswordLimiter, loginRateLimiter, logoutLimiter, otpRateLimiter, refreshRateLimiter, sensitiveRouteLimiter } from '../middleware/loginRateLimiter';
import { accountAttemptGate } from '../middleware/accountAttemptLimiter';


const router: Router = express.Router();

// Row 297: the 17 cookie-reading routes carry a double-submit CSRF token (see
// packages/middleware/csrf.ts). userCsrf / sellerCsrf accept only a session of
// that role; the three session-plumbing routes (refresh, both logouts) accept any
// of the browser's sessions, because one UI logs out through the other role's
// route and a refresh serves whichever session the cookie holds.
//
// On the guarded routes the check sits after the guard, so a request with no
// session at all still gets the guard's 401 - the answer the clients already know
// how to act on - and only a request that got past the guard is asked for a
// token.
const userCsrf = requireCsrf(["user"]);
const sellerCsrf = requireCsrf(["seller"]);
const anyCsrf = requireCsrf(undefined, { skipWhenNoSession: true });


router.post("/user-registration", sensitiveRouteLimiter, userRegistration);
router.post("/verify-user", sensitiveRouteLimiter, verifyUserRegistrationOtp);
router.post("/login-user", loginRateLimiter, accountAttemptGate, userLogin);
// Needs a valid signed token. The gateway limits it per address, and this route
// carries its own bucket as well - the gateway is one hop away from being the
// only control, and the route is reachable without it.
router.post("/refresh-token", refreshRateLimiter, anyCsrf, refreshToken);
router.get("/logged-in-user",issueCsrfCookie(["user"]),isAuthenticated,hasUserAccount,getUser);
router.post("/forget-password-user", otpRateLimiter, userForgetPassword);
router.post("/reset-password-user", sensitiveRouteLimiter, userResetPassword);
router.post("/verify-password-user", otpRateLimiter, verifyUserForgetPasswordOtp);
router.post("/seller-registration", sensitiveRouteLimiter, registerSeller);
router.post("/verify-seller", sensitiveRouteLimiter, verifySeller);
router.post("/create-shop", isAuthenticated, sellerCsrf, isSeller, createShop);
router.post("/create-stripe-link", isAuthenticated, sellerCsrf, isSeller, createStripeConnectLink);
router.get("/stripe-connect-status", isAuthenticated, isSeller, getStripeConnectStatus);
router.post("/login-seller", loginRateLimiter, accountAttemptGate, loginSeller);
router.get("/logged-in-seller",issueCsrfCookie(["seller"]),isAuthenticated,isSeller,getSeller)
router.post("/forget-password-seller", otpRateLimiter, sellerForgetPassword);
router.post("/verify-password-seller", otpRateLimiter, verifySellerForgetPasswordOtp);
router.post("/reset-password-seller", sensitiveRouteLimiter, sellerResetPassword);
router.get("/shipping-addresses",isAuthenticated,hasUserAccount,getUserAddresses)
router.post("/add-address",isAuthenticatedFresh,userCsrf,hasUserAccount,addUserAddress)
router.delete("/delete-address/:addressId",isAuthenticatedFresh,userCsrf,hasUserAccount,deleteUserAddress)
router.put("/set-default-address/:addressId",isAuthenticatedFresh,userCsrf,hasUserAccount,setDefaultUserAddress)
router.put("/edit-address/:addressId",isAuthenticatedFresh,userCsrf,hasUserAccount,editUserAddress)
router.post("/change-password",isAuthenticatedFresh,changePasswordLimiter,userCsrf,hasUserAccount,updateUserPassword)
router.post("/change-password-seller",isAuthenticatedFresh,changePasswordLimiter,sellerCsrf,isSeller,updateSellerPassword)
router.post("/login-admin", loginRateLimiter, accountAttemptGate, loginAdmin);
router.get("/logged-in-admin", issueCsrfCookie(["admin"]), isAuthenticated, getLoggedInAdmin);
router.post("/logout-user", logoutLimiter, anyCsrf, logoutUser);
router.post("/logout-seller", logoutLimiter, anyCsrf, logoutSeller);
router.post("/upload-user-image", isAuthenticated, userCsrf, hasUserAccount, uploadUserImage);
router.get("/profile-picture-eligibility", isAuthenticated, hasUserAccount, getProfilePictureEligibility);
router.put("/update-profile-picture", isAuthenticatedFresh, userCsrf, hasUserAccount, updateUserProfilePicture);
router.put("/update-profile-phone", isAuthenticatedFresh, userCsrf, hasUserAccount, updateUserProfilePhone);
router.put("/update-user-profile", isAuthenticatedFresh, userCsrf, hasUserAccount, updateUserProfile);
router.post("/follow-shop", isAuthenticated, userCsrf, hasUserAccount, followShop);
router.post("/unfollow-shop", isAuthenticated, userCsrf, hasUserAccount, unfollowShop);
router.get("/user-followed-shops", isAuthenticated, hasUserAccount, getUserFollowedShops);
export default router;