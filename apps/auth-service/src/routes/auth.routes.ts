import express, { Router } from 'express';
import {
  addUserAddress,
  createShop,
  createStripeConnectLink,
  deleteUserAddress,
  editUserAddress,
  getSeller,
  getUser,
  getUserAddresses,
  loginSeller,
  refreshToken,
  registerSeller,
  sellerForgetPassword,
  sellerResetPassword,
  setDefaultUserAddress,
  updateUserPassword,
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
import { isSeller } from '@packages/middleware/authorizeRoles';
import { loginRateLimiter, sensitiveRouteLimiter } from '../middleware/loginRateLimiter';


const router: Router = express.Router();

router.post("/user-registration", sensitiveRouteLimiter, userRegistration);
router.post("/verify-user", sensitiveRouteLimiter, verifyUserRegistrationOtp);
router.post("/login-user", loginRateLimiter, userLogin);
// Needs a valid signed token, the gateway already limits it per address.
router.post("/refresh-token", refreshToken);
router.get("/logged-in-user",isAuthenticated,getUser);
router.post("/forget-password-user", loginRateLimiter, userForgetPassword);
router.post("/reset-password-user", sensitiveRouteLimiter, userResetPassword);
router.post("/verify-password-user", loginRateLimiter, verifyUserForgetPasswordOtp);
router.post("/seller-registration", sensitiveRouteLimiter, registerSeller);
router.post("/verify-seller", sensitiveRouteLimiter, verifySeller);
router.post("/create-shop", isAuthenticated, isSeller, createShop);
router.post("/create-stripe-link", isAuthenticated, isSeller, createStripeConnectLink);
router.post("/login-seller", loginRateLimiter, loginSeller);
router.get("/logged-in-seller",isAuthenticated,isSeller,getSeller)
router.post("/forget-password-seller", loginRateLimiter, sellerForgetPassword);
router.post("/verify-password-seller", loginRateLimiter, verifySellerForgetPasswordOtp);
router.post("/reset-password-seller", sensitiveRouteLimiter, sellerResetPassword);
router.get("/shipping-addresses",isAuthenticated,getUserAddresses)
router.post("/add-address",isAuthenticated,addUserAddress)
router.delete("/delete-address/:addressId",isAuthenticated,deleteUserAddress)
router.put("/set-default-address/:addressId",isAuthenticated,setDefaultUserAddress)
router.put("/edit-address/:addressId",isAuthenticated,editUserAddress)
router.post("/change-password",isAuthenticated,updateUserPassword)
router.post("/login-admin", loginRateLimiter, loginAdmin);
router.get("/logged-in-admin", isAuthenticated, getLoggedInAdmin);
router.get("/logout-user", logoutUser);
router.get("/logout-seller", logoutSeller);
router.post("/upload-user-image", isAuthenticated, uploadUserImage);
router.get("/profile-picture-eligibility", isAuthenticated, getProfilePictureEligibility);
router.put("/update-profile-picture", isAuthenticated, updateUserProfilePicture);
router.put("/update-profile-phone", isAuthenticated, updateUserProfilePhone);
router.put("/update-user-profile", isAuthenticated, updateUserProfile);
router.post("/follow-shop", isAuthenticated, followShop);
router.post("/unfollow-shop", isAuthenticated, unfollowShop);
router.get("/user-followed-shops", isAuthenticated, getUserFollowedShops);
export default router;