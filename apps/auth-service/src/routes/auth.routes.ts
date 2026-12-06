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
import isAuthenticated from '@packages/middleware/isAuthenticated';
import isAuthenticatedFresh from '@packages/middleware/isAuthenticatedFresh';
import { hasUserAccount, isSeller } from '@packages/middleware/authorizeRoles';
import { changePasswordLimiter, loginRateLimiter, logoutLimiter, otpRateLimiter, refreshRateLimiter, sensitiveRouteLimiter } from '../middleware/loginRateLimiter';
import { accountAttemptGate } from '../middleware/accountAttemptLimiter';


const router: Router = express.Router();

router.post("/user-registration", sensitiveRouteLimiter, userRegistration);
router.post("/verify-user", sensitiveRouteLimiter, verifyUserRegistrationOtp);
router.post("/login-user", loginRateLimiter, accountAttemptGate, userLogin);
// Needs a valid signed token. The gateway limits it per address, and this route
// carries its own bucket as well - the gateway is one hop away from being the
// only control, and the route is reachable without it.
router.post("/refresh-token", refreshRateLimiter, refreshToken);
router.get("/logged-in-user",isAuthenticated,hasUserAccount,getUser);
router.post("/forget-password-user", otpRateLimiter, userForgetPassword);
router.post("/reset-password-user", sensitiveRouteLimiter, userResetPassword);
router.post("/verify-password-user", otpRateLimiter, verifyUserForgetPasswordOtp);
router.post("/seller-registration", sensitiveRouteLimiter, registerSeller);
router.post("/verify-seller", sensitiveRouteLimiter, verifySeller);
router.post("/create-shop", isAuthenticated, isSeller, createShop);
router.post("/create-stripe-link", isAuthenticated, isSeller, createStripeConnectLink);
router.get("/stripe-connect-status", isAuthenticated, isSeller, getStripeConnectStatus);
router.post("/login-seller", loginRateLimiter, accountAttemptGate, loginSeller);
router.get("/logged-in-seller",isAuthenticated,isSeller,getSeller)
router.post("/forget-password-seller", otpRateLimiter, sellerForgetPassword);
router.post("/verify-password-seller", otpRateLimiter, verifySellerForgetPasswordOtp);
router.post("/reset-password-seller", sensitiveRouteLimiter, sellerResetPassword);
router.get("/shipping-addresses",isAuthenticated,hasUserAccount,getUserAddresses)
router.post("/add-address",isAuthenticatedFresh,hasUserAccount,addUserAddress)
router.delete("/delete-address/:addressId",isAuthenticatedFresh,hasUserAccount,deleteUserAddress)
router.put("/set-default-address/:addressId",isAuthenticatedFresh,hasUserAccount,setDefaultUserAddress)
router.put("/edit-address/:addressId",isAuthenticatedFresh,hasUserAccount,editUserAddress)
router.post("/change-password",isAuthenticatedFresh,changePasswordLimiter,hasUserAccount,updateUserPassword)
router.post("/change-password-seller",isAuthenticatedFresh,changePasswordLimiter,isSeller,updateSellerPassword)
router.post("/login-admin", loginRateLimiter, accountAttemptGate, loginAdmin);
router.get("/logged-in-admin", isAuthenticated, getLoggedInAdmin);
router.post("/logout-user", logoutLimiter, logoutUser);
router.post("/logout-seller", logoutLimiter, logoutSeller);
router.post("/upload-user-image", isAuthenticated, hasUserAccount, uploadUserImage);
router.get("/profile-picture-eligibility", isAuthenticated, hasUserAccount, getProfilePictureEligibility);
router.put("/update-profile-picture", isAuthenticatedFresh, hasUserAccount, updateUserProfilePicture);
router.put("/update-profile-phone", isAuthenticatedFresh, hasUserAccount, updateUserProfilePhone);
router.put("/update-user-profile", isAuthenticatedFresh, hasUserAccount, updateUserProfile);
router.post("/follow-shop", isAuthenticated, hasUserAccount, followShop);
router.post("/unfollow-shop", isAuthenticated, hasUserAccount, unfollowShop);
router.get("/user-followed-shops", isAuthenticated, hasUserAccount, getUserFollowedShops);
export default router;